# デプロイ・本番運用・公開手順

初期実装の導入手順です。ローカルの自動検証と実サーバーでの受け入れ試験を区別します。本番配布、72時間のstaging運用、通知先の設定、バックアップ/復元演習は未実施です。

## ローカル検証

Node.js 24（CIと同じバージョン）とnpm、Gitを用意します。

```sh
npm ci
npm run db:migrate:local
npm run check
npm run secrets:scan -- --history
npm run commands:register -- --dry-run
```

`.dev.vars.example`を`.dev.vars`へコピーし、ローカル試験の値を設定して`npm run dev`で起動します。テストやdry-runに実トークンは不要です。秘密情報検査は既知のトークン・秘密鍵形式と直接代入のパターン検出であり、あらゆる漏えいを保証して検出するものではありません。公開前には専用のsecret scanningと人手での設定・履歴レビューも行います。

## stagingの作成と配布

以下はCloudflareにリソースを作成する操作です。対象アカウントを確認し、検証環境で実行してください。

```sh
npx wrangler login
npx wrangler whoami
npx wrangler d1 create channel-map-staging
npx wrangler queues create channel-map-staging
npx wrangler queues create channel-map-staging-dlq
npx wrangler r2 bucket create channel-map-staging-backups
```

`wrangler.jsonc`の`env.staging.d1_databases[0].database_id`を返されたIDへ置き換えます。R2バケットは非公開にし、公開ドメインを接続しません。以下の手順ではアプリID、公開鍵、許可サーバーもWorkers Secretsとして扱うため、同名の3項目を`env.staging.vars`から削除します。環境別の変更は手元か保護された配布環境だけで管理します。

```sh
npx wrangler secret put DISCORD_BOT_TOKEN --env staging
npx wrangler secret put DISCORD_APPLICATION_ID --env staging
npx wrangler secret put DISCORD_PUBLIC_KEY --env staging
npx wrangler secret put ALLOWED_GUILD_IDS --env staging
npx wrangler secret put BACKUP_KEY --env staging
npx wrangler secret put ALERT_WEBHOOK_URL --env staging
npx wrangler d1 migrations apply REGISTRY_DB --remote --env staging
npx wrangler deploy --dry-run --env staging
npx wrangler deploy --env staging
```

`ALLOWED_GUILD_IDS`はカンマ区切りで上限10件です。`BACKUP_KEY`は暗号学的乱数32バイトを標準Base64にした値です。環境ごとに生成して別の安全な保管先にも控えます。通知先は運用者だけが見られるDiscordチャンネルのWebhook URLです。値を引数やログに残さず、入力プロンプトから登録します。Webhookを省略すると外部通知は送られません。バックアップ鍵を省略すると日次保存が失敗します。

表示されたHTTPS URLの`/interactions`をDiscord Developer PortalのInteractions Endpoint URLに登録します。Bot招待後、プロセス環境にDISCORD_BOT_TOKEN、DISCORD_APPLICATION_ID、DISCORD_TEST_GUILD_IDを安全に設定し、`npm run commands:register`でテストサーバーへ登録します。登録スクリプトは.dev.varsを読み込みません。グローバル登録には明示的な`--global`が必要です。

productionでは同じ手順で`channel-map-production`、`channel-map-production-dlq`、`channel-map-production-backups`を新規作成し、`env.production`へ専用の値を設定します。stagingのDB・Queue・バケット・暗号鍵・Webhook・Botトークンを再利用しません。Durable Object namespaceは環境別Workerとマイグレーションから作成されます。実デプロイ前に[実装計画](implementation-plan.md)の未完了条件を確認します。

## 環境

local / staging / productionを区別します。stagingとproductionはDiscordアプリ、Botトークン、Worker名、D1、Queue/DLQ、DO namespace、許可guildを分離します。ローカルとforkのテストは合成データを使い、本番APIを呼びません。

設定:

| 設定                                        | 管理場所                                                                 |
| ------------------------------------------- | ------------------------------------------------------------------------ |
| DISCORD_BOT_TOKEN                           | 環境別Workers Secret                                                     |
| DISCORD_APPLICATION_ID / DISCORD_PUBLIC_KEY | 環境別設定                                                               |
| ALLOWED_GUILD_IDS                           | 非公開の環境別設定。初期10サーバーまで                                   |
| BACKUPS / BACKUP_KEY                        | 非公開R2 bindingと暗号化用Workers Secret                                 |
| ALERT_WEBHOOK_URL                           | 環境別の通知用Workers Secret                                             |
| EMERGENCY_STOP                              | 対象環境のvars。通常は文字列`"false"`                                    |
| REGISTRY_DB                                 | D1 binding                                                               |
| MAP_UPDATES / dead_letter_queue             | producer bindingとconsumer設定（DLQはconsumerのdead_letter_queueで指定） |
| GUILD_MAPS / DISCORD_REST                   | Durable Object bindings                                                  |
| 更新間隔・件数上限・保持期間                | 検証済みの設定値                                                         |
| CLOUDFLARE_API_TOKEN / ACCOUNT_ID           | 配布用CI環境。Bot実行環境には不要                                        |

## 導入順序

1. Discordアプリを環境別に作成し、Botとコマンドを設定。
2. 招待scopeはbotとapplications.commands。BotにはView Channel、Send Messages、Read Message Historyを付与し、対象チャンネルで検証。AdministratorやManage Channelsは要求しない。自分の投稿だけを編集・削除する。
3. Gateway接続と特権Intentは使用しない。構成・権限取得のREST APIが実サーバーで利用できることを検証。
4. D1、Queues/DLQ、非公開R2、SQLite-backed DOを準備。DB・DOのマイグレーションを適用。
5. Secretを登録し、stagingをデプロイ。Interaction URLを設定し、署名付きPINGが通ることを確認。
6. コマンドは専用登録スクリプトで登録。毎リクエスト・毎起動に登録しない。stagingではguild限定、公開配布時にglobal登録を検証。
7. 既存IDを引き継ぐ場合は[移行手順](setup.md)を先に実施。setupで投稿先を登録し、statusと実投稿を確認。Cron・Queue・Alarmの経路を通す。
8. 72時間以上の試験、停止・復旧演習、費用計測後にproductionへ同じリリースを配布。

## CI/CDと公開リポジトリ

- CIは型検査、書式、テスト、ビルド、秘密情報検出、依存脆弱性の監査を実施。ライセンス確認は別途行う。
- fork PRや未信頼コードにCloudflare/Discordのsecretを渡さない。pull_request_targetでPRコードをsecret付き実行しない。
- GitHub Actions等の外部actionは監査済みcommit SHAで固定。CI権限は既定read-only。
- 本番配布は保護されたブランチ/タグとproduction環境に限定。APIトークンを対象アカウントと必要権限に絞る。
- stagingから同一ソースリビジョンを昇格。本リポジトリのCIは配布しない。
- compatibility_date、依存関係、スキーマバージョンを記録。
- secretを含むログ、DBダンプ、実サーバーのスクリーンショットを公開しない。

## 監視と初期目標

公開healthzは稼働の最小情報だけを返します。サーバーID、設定、エラー本文、Secretsは返しません。正常なHTTP応答だけでは更新成功と判定しません。

5分ごとにD1の状態を確認します。対象は初回を含む15分以上の更新停滞、認証・権限エラー、未確定投稿、再試行上限、配送失敗、受信時点で15分以上遅れたQueue、DLQから保存した未処理ジョブ、受付期限超過（内部タイマー2.4秒）、バックアップ失敗です。一時的な429・通信エラーは停滞または最終失敗まで通知を抑制します。

通知は同じ事象の継続中は重複を抑え、状態変化と監視条件の解消を送信します。サーバーはreviewのreferenceで照合します。配送・遅延・受付期限の一時イベントは15分で失効し、再発記録がないことだけを通知します。DLQはD1の未処理分がなくなるまで、バックアップ失敗は次の日次処理成功まで継続します。送信は1回の監視で最大5件です。失敗時は最大60分まで再試行間隔を延ばします。Webhookの誤設定や配信失敗はWorkersのログで `alert_endpoint_invalid`、`alert_delivery_failed` を確認します。

[通知テスト](recovery.md)で到達を確認してください。WorkerやD1の停止中はこの通知経路も止まります。監視Cron間隔が15分を超えた場合は再開後に検出します。外部からの死活監視、実際の応答時間、Queue残量、D1・DO・R2容量、CPU、予算の監視は別途設定します。

費用の概算は `稼働サーバー数 × 1日288回 × 1照合あたりAPI数` を基礎に、ページ確認数、変更時投稿、Queue、DO、D1、ログを加えます。無料枠で収まることは保証しません。全Bot共通の予算とAPI制限に合わせて同時実行・上限を調整します。

## 障害対応

| 状態                 | 対応                                                                              |
| -------------------- | --------------------------------------------------------------------------------- |
| トークン漏えい/401   | Discord側で失効・再発行、送信停止、Secret更新、staging確認後に再開                |
| 403/投稿先削除       | 対象を隔離し、権限/投稿先を修復。status確認後にrefresh                            |
| 429増加              | global/route待機を確認。無差別再投入せず頻度・対象数を調整                        |
| Queue DLQ            | 原因修復後に既存job IDのまま再投入。重複排除を維持                                |
| DO要確認             | [復旧手順](recovery.md)でreview。投稿を照合し、adoptまたはabsentの後にsetupで再開 |
| Cron/D1障害          | pending/outbox/due索引を再照合し、未処理対象を回収                                |
| 非公開化後の古い案内 | refresh。緊急時は管理者が案内を直接削除/非表示にし、投稿先設定も修復              |

`/map disable`は指定サーバーの更新を停止し、案内は残します。環境全体を止める場合は`EMERGENCY_STOP`を文字列`"true"`にして再デプロイします。新たな変更要求、定期配送、Botの書き込み、日次保存を止めます。反映前の送信は取り消せません。保守中も状態確認、復旧用のDiscord読み取り、管理ジョブ、監視・通知は動きます。長い停止では待機ジョブがDLQに移ることがあります。

## バックアップと復元

日次処理は毎時17分（UTC）に当日分の有無を確認します。D1の登録台帳と許可したサーバーのGuild DOから設定・投稿ID・未確定操作を取得し、暗号化してR2に保存します。既存の日次データは復号・検査し、日次と手動をそれぞれ最新7件保持します。異なるサーバーにまたがる同時点のスナップショットは保証しません。

復元は更新停止中に1サーバーずつ実施します。現世代・保存形式・実投稿を照合し、停止状態で復元後、DOから対応するD1レコードを再構築します。未確定操作を解決した後に明示的に再開します。管理ジョブ、DLQ、通知状態、Secretsは復元対象外です。[管理CLIの使い方と復元演習](recovery.md)を参照してください。

初期目標はRPO 24時間、RTO 4時間です。stagingの実測と演習を本番リリース条件とします。

## リリースとロールバック

DB変更は追加→互換期間→削除の順で行い、旧コードと新スキーマの互換性をテストします。コードのrollbackだけでD1/DOのデータが戻るとは扱いません。破壊的変更は更新停止・バックアップ・復元手順を準備して実施します。

公開リポジトリでは全Git履歴のsecret検出、MIT著作権表示、依存ライセンス、ダミー設定、SECURITY.mdの連絡経路を確認します。漏れた鍵は履歴削除だけでは安全にならないため失効します。公開Botの開放は別途、利用規約・プライバシー説明・サポート体制・登録上限を整えて判断します。
