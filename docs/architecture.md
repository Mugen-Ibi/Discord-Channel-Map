# アーキテクチャ設計

状態: 初期実装・ローカル検証段階 / 更新日: 2026-10-22

## 1. 設計判断

TypeScriptとWorkersの標準fetch/Web Crypto APIを使用します。Gatewayを起動するdiscord.js Client、Node.js常駐サーバー、ローカルファイルDBは採用しません。必要なDiscord APIレスポンスの型はプロジェクト内に定義しています。

DiscordのHTTP Interactionsはコマンド受付に利用できますが、チャンネル変更イベントをそのまま受け取る代替ではありません。本設計はCronからREST APIを照合する方式です。短時間に追加・削除され照合前に消えた構成は記録しません。

Durable ObjectsからGatewayへ接続する案も可能性はありますが、送信側WebSocketはHibernationの対象外です。接続維持、Heartbeat、Resume、再接続、費用を伴うため初期設計では採用しません。将来、即時性が必須になった場合は別ADRとして評価します。

## 2. 構成

```mermaid
flowchart TD
  U[Discord管理コマンド] --> W[HTTP Worker: 署名検証・認可]
  C[Cron: 更新対象をページ取得] --> D[(D1: 一覧・監視用投影)]
  W --> G[Guild Durable Object]
  W --> D
  C --> Q[更新Queue]
  Q --> G
  G --> S[(DO SQLite: 設定・更新要求・投稿状態)]
  G --> A[Alarm: 更新処理と再試行]
  A --> R[Bot共通RESTブローカー DO]
  R --> API[Discord REST API]
  G --> D
  Q --> DLQ[配送失敗のDLQ]
  DLQ --> D
  O[Wrangler管理CLI] --> D
  C --> M[管理ジョブ・監視・バックアップ]
  M --> D
  M --> G
  M --> B[(非公開R2)]
  M --> N[Discord通知専用Webhook]
```

- HTTP Worker: 生の本文で署名検証、認可、入力検証、要求の永続受付。公開入口は `POST /interactions` と最小限の `GET /healthz`。
- Cronは5分ごとの定期配送・監視、毎分の管理ジョブ処理、毎時17分の当日分バックアップ作成・検証に使用。
- Queue: 定期照合要求の配送。重複配信・順序逆転を許容し、業務状態の正本にはしない。
- Guild DO: `environment + guild_id` で分離。設定と更新要求・ページ状態の唯一の正本。
- Alarm: DOに保存した仕事を再開。永続next_attempt_atを読み、長いsleepを使わず再実行を予約。
- D1: サーバーの登録台帳、due索引、最終成功などの投影。マップ設定・ページIDの正本を重複保持しない。
- RESTブローカーDOはBotトークンを使うDiscord API要求を共通化。通知は専用のWebhookに分離。ルート・major parameter・bucket・global cooldownを調整。外部公開しない。

初期版は1環境1Discordアプリ、複数サーバー対応。一般公開Botの無制限な登録受付は初期スコープ外です。現実装は許可サーバー上限10件をSQLの対象条件に含めて取得するため、全件走査の継続カーソルは不要です。上限拡大時にページングを追加します。

## 3. コマンド受付と認可

1. HTTPメソッド、本文サイズ上限、Content-Type、署名ヘッダーを検査。
2. Ed25519でtimestampと未加工本文を検証。不正署名は401。timestampの許容差は初期値5分とし、過去・未来とも検査。
3. 正しい署名のPINGに応答。その他はapplication_id、guild内実行、許可リスト、実行者のMANAGE_GUILDまたはADMINISTRATORを検証。権限値はBigIntで扱う。
4. 入力形式と、利用できる署名付きresolved情報の所属・型を検証。RESTを伴う最新のguild所属・投稿先型・Bot権限の検証は受付応答後、実処理前に行う。不適合なら更新せずstatusへ設定エラーを記録。
5. Interaction IDを冪等キーとしてDOに要求を保存。重複は同じ受付結果を返す。保持期間は24時間を初期値とする。現実装では状態変更コマンドをサーバーごとに1日128件に制限し、statusは履歴保存の対象外とする。
6. Discordの3秒期限より前にephemeralな受付応答を返す。重いAPI照合は後で行う。永続受付に失敗した場合は成功を返さない。受付処理自体に短いタイムアウトを設ける。

通常コマンドは「更新要求を受け付けた」と応答し、成功完了とは表示しません。進行状態はstatusで確認します。InteractionトークンはDB・Queueに保存せず、ログにも含めません。受付後の処理をwaitUntilだけに依存させません。

setupはD1 pending登録、DO設定保存、D1 active化の順で実施します。CronがpendingをDOと照合して完了または期限切れ処理します。DO側も投影更新のoutboxを保存し、D1障害で定期対象から永久に消えないようにします。

## 4. 掲載範囲と描画

- @everyoneの基本権限にチャンネルの@everyone上書きを適用し、VIEW_CHANNELを評価。
- 追加ロール・メンバー上書きでVIEW_CHANNELが明示拒否されるチャンネルは、初期版では保守的に除外。全員に同じ案内を配るため、個人別アクセスは保証しない。
- Bot自身の有効権限も評価し、閲覧できない対象は除外。権限情報が不明なら掲載しない。
- カテゴリは子の表示がある場合だけ見出しとして掲載。カテゴリ除外は子にも適用。案内先自身も既定で除外。
- カテゴリ・チャンネルのposition、種別ごとの表示順、IDによる安定タイブレークを定義し、Discordクライアントで確認。
- 名前のMarkdown・メンションをエスケープし、送信時はallowed_mentionsのparseを空にする。トピックは掲載しない。復旧時には直近の投稿を一時的に読み、Botの投稿と識別子を照合する。一般投稿の本文は保存しない。
- 2,000文字以内で、カテゴリ見出し・ページ識別子分も確保して分割。リンクやサロゲートペアの途中で切らない。
- 内容ハッシュには時刻を含めない。内容が同じでも既存ページの存在確認を行い、削除を発見する。
- ページ数上限を初期値20とする。超過は設定エラーとして管理者に報告し、黙って切り捨てない。

権限情報を取得できず安全な再生成ができない場合、既存マップを可能な範囲で「一時的に利用できません」に置換します。通信断などで編集もできなければ古い内容が残るため、状態をエラーにして通知します。ポーリング間隔内の権限変更と表示のずれは残ります。

## 5. 永続状態と並行処理

Guild DOはSQLite-backed Durable ObjectのトランザクショナルKVに状態を保存します。以下は論理的な構成要素であり、現実装では独立したSQLテーブルではありません。

| テーブル   | 内容                                                        |
| ---------- | ----------------------------------------------------------- |
| config     | guild_id、投稿先、除外ID、enabled、設定世代、schema_version |
| requests   | request_id、理由、予定時刻、状態、試行数、next_attempt_at   |
| pages      | 投稿先、page番号、message_id、content_hash、世代            |
| operations | 結果未確定の新規投稿の識別子、対象ページ、投稿先、開始時刻  |
| outbox     | D1投影の未反映変更、再試行時刻                              |
| status     | 最終試行・成功、エラー分類、更新中・要確認の状態            |

D1 registryにはguild_id、pending/active/disabled/removing状態、設定世代、next_due_at、最終成功・エラー分類を持たせます。next_due_atには索引を付けます。無関係なサーバーの情報をコマンドで取得できないようにします。

DOでも外部APIのawait中には処理が交差し得ます。受信ハンドラーは永続要求を追加するだけとし、明示的に単一の更新ループで処理します。再起動時はoperationsを読み直します。設定世代を送信前・結果確定前に確認し、古い世代の完了を現在の成功として記録しません。変更中に送信済みだったものは次の照合で修復します。

Queueは `guild_id + scheduled_at` をジョブキーにします。DOに要求と復旧Alarmを永続化してからackします。DOへの配送失敗は再試行し、上限超過でDLQへ送ります。DO内の処理失敗はDOの状態・Alarmで管理し、配送DLQと混同しません。

## 6. 投稿の復旧と削除

- 初回POST前に操作ID・ページ識別子・投稿先・pending状態を保存。
- 投稿成功後にmessage_idを保存。編集は既存IDに対して実行。
- POSTの結果不明時はBot作者IDと永続化したページ識別子を使い、案内先の履歴を上限付きで照合。
- 照合で一意に見つかれば採用。見つからない・複数ある場合は要確認状態にし、無条件に再投稿しない。DiscordとDBを跨ぐ完全な一回実行は保証しない。
- 既存IDの明確なUnknown Messageは再作成できる。チャンネル消失とメッセージ消失を区別する。
- ページ数増減は必要な作成・編集後に余剰ページを削除。複数メッセージ更新は原子的ではなく、一時的な新旧混在を許容して最終的に整合させる。
- 投稿先変更では旧・新のページ集合を移行状態として保持。旧ページの掃除に失敗したらstatusで知らせる。
- disable/removeは設定世代を進め、未実行要求を無効化。removeの確認は確認者ID・guild・設定世代・有効期限に紐付け、確認時にも管理権限を再検査。確認後にBot所有ページを削除し、最後に設定を削除。再配信対策のtombstoneを7日保持。
- Botがサーバーから除去された場合はアクセス失敗で隔離し、運用者が確認して30日以内に削除。単発の403だけでデータを消さない。

## 7. レート制限と障害

RESTブローカーは全API経路で共有し、Discordのヘッダーとretry_afterを尊重します。待機情報は永続化し、再起動後は保守的に再開。ブローカーは任意URLプロキシにせず、固定のDiscordホストと許可された操作のみ扱います。

| 失敗                 | 扱い                                                      |
| -------------------- | --------------------------------------------------------- |
| 429                  | bucket/globalの再開時刻を保存。Alarmで再試行              |
| 5xx・通信失敗        | ジッター付き指数バックオフ。初期値8回または24時間で要対応 |
| POST結果不明         | 投稿照合へ進み、通常のPOST再試行と分離                    |
| 401                  | Bot全体の送信停止・運用通知。トークン修復後に再開         |
| 403                  | 該当サーバー/投稿先を隔離。権限修復まで投稿の反復を止める |
| 404                  | リソース種別とDiscordエラーコードで再作成/設定修正を判定  |
| 不正データ・上限超過 | 設定エラー。自動再試行しない                              |

ジョブ件数、ページ数、HTTP本文、実行時間、再試行回数、登録サーバー数に上限を設定します。初期検証は最大10サーバーを許可し、負荷試験後に拡張します。

## 8. データ・秘密情報

マップの構成、投稿の参照情報と処理状態を保存します。削除確認には一時的に実行者IDを使います。メンバー名簿や一般投稿の本文を保存しません。コマンドの重複排除記録は24時間、完了ジョブの記録は最大7日、未確定操作と未反映の変更は解決まで保持します。ログ保持期間は配布先で設定します。

管理CLIはWranglerを使い、対象環境のD1に操作要求を登録します。D1書き込み権限は運用管理権限として扱います。Workerが要求を確保し、環境・許可リスト・必要な確認フラグ・世代を検査します。中断した操作は再実行せず、運用者が結果を確認します。DLQから受け取った失敗ジョブはD1に保存し、再投入成功後に対象行を消します。

バックアップはAES-256-GCMで暗号化し、環境名とDiscordアプリIDを含むオブジェクト名を追加認証データに使用します。R2に日次・手動を各7世代保持します。復元時は保守停止、復元先の世代、投稿先、Bot権限、投稿者と識別子を照合し、停止状態に戻します。対象サーバーのD1台帳はDOから再構築します。既存の投稿参照を失う復元は拒否します。

通知の送信済み状態と再試行時刻はD1に保存します。通知先には環境名、サーバーIDから計算した短い参照番号と定型の対応案内を送ります。Webhook送信とD1更新の間に停止すると重複通知の可能性があります。[監視条件](operations.md)と[手動復旧手順](recovery.md)を参照してください。

Botトークン、バックアップ鍵、Webhook URLはWorkers Secretsに保管。公開鍵は公開可能ですが環境ごとに設定します。Cloudflareの配布用APIトークンはCI側のみで使用し、Workerへ渡しません。開発・検証・本番のリソース、アプリ、許可リストを分離します。

## 9. 公式資料

仕様確認日: 2026-10-22。料金・制限は導入時にも確認します。

- [Discord Interactionsと署名・応答期限](https://github.com/discord/discord-api-docs/blob/main/developers/interactions/receiving-and-responding.mdx)
- [Discord Webhook Events](https://github.com/discord/discord-api-docs/blob/main/developers/events/webhook-events.mdx)
- [Discord permissions](https://github.com/discord/discord-api-docs/blob/main/developers/topics/permissions.mdx)
- [Discord rate limits](https://docs.discord.com/developers/topics/rate-limits)
- [Workers Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/)
- [DO WebSocket Hibernationの制約](https://developers.cloudflare.com/durable-objects/examples/websocket-hibernation-server/)
- [DO Alarms](https://developers.cloudflare.com/durable-objects/api/alarms/)
- [Queues delivery guarantees](https://developers.cloudflare.com/queues/reference/delivery-guarantees/)
- [Discordの履歴取得と必要権限](https://docs.discord.com/developers/resources/message#get-channel-messages)
- [Discord Webhookの実行・送信確認](https://docs.discord.com/developers/resources/webhook#execute-webhook)
- [QueuesのDLQ](https://developers.cloudflare.com/queues/configuration/dead-letter-queues/)
- [R2 Workers API](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/)
- [Workers Secrets](https://developers.cloudflare.com/workers/configuration/secrets/)
