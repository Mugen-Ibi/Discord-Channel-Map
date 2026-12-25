# 復旧・バックアップ運用ランブック

実装済みCLIとWorkerの操作手順です。実環境での復元演習・通知到達試験の完了を示すものではありません。初回はstagingで実施してください。旧版の案内を取り込むadopt-legacyの手順は[導入手順](setup.md)を参照します。

## 操作前の確認

- リポジトリで依存関係を導入し、Wranglerで対象Cloudflareアカウントを確認します。
- 操作者には対象環境のD1操作権限が必要です。保守設定の変更・配布にはWorkerの管理権限も必要です。管理CLIは公開HTTP APIを使いません。
- 対象環境のD1マイグレーション、毎分の管理処理Cron、DO、Queue/DLQが配備済みであることを確認します。
- 対象guildがALLOWED_GUILD_IDSに含まれ、Botが照合対象チャンネルを閲覧し、メッセージ履歴を読めることを確認します。再開後の投稿にはSend Messagesも必要です。
- 以下の例はstagingです。productionを操作するときは全コマンドの環境名を置き換えます。`<guild-id>`等は実値へ置き換え、山括弧ごと入力しません。

## CLIの受付と完了確認

```sh
npm run ops -- --env staging review --guild <guild-id>
npm run ops -- --env staging status --id <表示されたジョブUUID>
```

status以外はD1のoperator_jobsへ要求を登録し、毎分のCronが1件ずつ処理します。CLI終了は処理完了を意味しません。表示されたUUIDを控え、statusを数十秒から1分おきに実行し、stateとresultを確認してください。

| state   | 対応                                                         |
| ------- | ------------------------------------------------------------ |
| queued  | Cronの次回実行を待つ。滞留時は管理処理CronとD1を確認         |
| running | 完了を待つ。重ねて同じ変更を投入しない                       |
| done    | resultを読み、実際の状態をreviewまたはDiscordで確認          |
| failed  | result.errorに従って原因を修復。状態照合後に新しい要求を投入 |

queuedは15分経過で期限切れ、runningは開始から16分経過で中断扱いになります。中断ジョブは自動再実行しません。`interrupted_check_state`では変更が一部完了した可能性があるため、review/listで照合してから判断します。完了ジョブは7日後に削除されます。

`--dry-run`はWranglerを呼ばず、送信予定payloadをローカル表示します。復旧の事前照合を代行する機能ではありません。`--apply`とは併用できません。`--env local`はローカルD1にのみ登録し、ローカル環境では管理処理のscheduledイベントを別途実行する必要があります。

## 未確定投稿を解決する

reviewのresultにはgeneration、state、pending、operations、pagesが表示されます。通知中のサーバー参照番号はreviewのreferenceと照合できます。操作内容・IDは非公開の運用記録として扱います。

1. reviewがdoneになるまで待ち、対象操作のchannelIdとmarkerを控えます。
2. 更新中なら完了を待ちます。復旧はstateがerrorまたはdisabled、pendingが0のときに行います。必要に応じてDiscordの`/map disable`で対象の更新を止め、再度reviewします。
3. Discordで対象チャンネルの投稿を確認します。Bot自身の投稿で、末尾に完全一致する`[channel-map:UUID]`があるものを探します。
4. 投稿が見つかった場合はIDを採用します。

```sh
npm run ops -- --env staging adopt --guild <guild-id> --generation <現在の世代> --marker "[channel-map:<UUID>]" --message <message-id>
npm run ops -- --env staging adopt --guild <guild-id> --generation <現在の世代> --marker "[channel-map:<UUID>]" --message <message-id> --apply
```

applyなしはreviewを要求するだけです。apply時はguild、投稿先、Bot作者、メッセージID、markerを照合します。他のBotやWebhookの投稿は採用しません。

投稿が存在しないと運用者が確認した場合だけ、未確定操作を解除します。

```sh
npm run ops -- --env staging absent --guild <guild-id> --generation <現在の世代> --marker "[channel-map:<UUID>]" --apply
```

**自動照合は直近100件です。** それより古い投稿はDiscord上で人手確認してください。「直近100件にない」は「投稿されていない」の証明になりません。投稿の存在を確定できない場合はabsentを実行せず、停止状態を維持します。誤って解除すると再開後に同じページが追加投稿される可能性があります。

adopt/absent成功後はdisabledとなり世代が1増えます。複数操作を解決するときは、毎回statusとreviewで新しい世代を取得します。全operationsが解消したことを確認してから、`/map setup channel:<投稿先>`で再開します。

## バックアップ保存先と鍵

WorkerにはBACKUPSのR2 bindingと、32バイトのランダムな鍵をBase64にしたBACKUP_KEY Secretが必要です。鍵は組織の秘密情報管理手順で生成・保管し、値をコマンド引数・Git・運用ログに残しません。鍵を紛失すると既存バックアップを復元できません。鍵変更前は旧バックアップを読める復旧手段を別途確保してください。

バックアップはAES-GCMで暗号化され、オブジェクト名にも結び付けられています。R2オブジェクトの改名・別環境へのコピーによる復元は行いません。環境名とDiscordアプリIDの一致を検査します。

毎時17分のCronがUTCの当日分を作成し、当日の有効なバックアップがあれば再作成しません。日次・手動は別系列で、保存データを読み戻して検証した後にそれぞれ最新7件を保持します。日次バックアップは保守停止中には作成されません。手動作成は保守中でも利用できます。

```sh
npm run ops -- --env staging backup
npm run ops -- --env staging list
npm run ops -- --env staging inspect --key "<listで返されたR2キー>"
npm run ops -- --env staging inspect --guild <guild-id> --key "<R2キー>"
```

各コマンドのジョブがdoneになるまでstatusで確認してください。backupはapplyなしでも保存します。inspectは復号・形式検証後の作成時刻、guild、投稿先、世代、ページ数、未確定操作数を表示します。Discord上の現状との照合はrestore実行時です。

保存内容は許可guildの設定・ページID・未確定操作とD1登録台帳です。Botトークン、Interactionトークン、コマンド受付履歴は含みません。R2暗号化データと鍵はアクセス権を分けて管理します。

## バックアップから復元する

1. 対象環境のEMERGENCY_STOPを文字列`"true"`へ変更し、その環境へ配布します。例: `npx wrangler deploy --env staging`。同名Secretで管理する場合はvarsとの二重定義を避けてください。
2. 保守反映と処理停止を確認します。既にDiscordへ送信された操作は取り消せません。Cronだけの停止では不十分です。保守中も管理処理CronとDiscordの読み取りは必要なので止めません。
3. 可能ならbackupで現在の状態も保存し、対象guildのreviewを実行します。generationは「復元先の現在値」であり、バックアップ側の値ではありません。未設定の復元先では0です。
4. list/inspectで対象環境・アプリ・guild・作成時刻・ページ数を確認します。

```sh
npm run ops -- --env staging restore --guild <guild-id> --key "<R2キー>" --generation <復元先の現在世代>
npm run ops -- --env staging restore --guild <guild-id> --key "<R2キー>" --generation <復元先の現在世代> --apply
```

applyなしはinspectです。apply時は保守停止を必須とし、Discord上のチャンネル所属・Bot所有投稿・markerを照合します。バックアップ後の新しい投稿や未確定操作の証拠を破棄する復元は拒否します。過去100件より前の新しい案内がないかも人手で確認してください。

復元はguild単位です。D1台帳全体を上書きせず、そのguildのDO状態から監視用投影を更新します。複数guildを復元する場合は各guildについて繰り返します。

5. statusでdoneを確認します。結果はdisabled、新しいgeneration、pages、unresolved、projectionです。projectionがpendingならDOへの反映は完了しています。再度restoreを実行せず、D1障害を修復しAlarmによる投影の再試行を確認します。
6. reviewで残ったoperationsを確認し、前節のadopt/absentで解決します。復元しただけでは投稿は再開しません。
7. EMERGENCY_STOPを`"false"`へ戻し対象環境へ配布します。全体の停止解除により、復元対象以外の待機処理も再開します。
8. 復元したguildで`/map setup channel:<投稿先>`を実行し、`/map status`、実投稿、次の定期更新まで確認します。

| エラー                                         | 対応                                                                                         |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------- |
| maintenance_required                           | 停止設定の対象環境と配布反映を確認                                                           |
| generation_conflict                            | reviewを取り直す。別操作による状態変更を確認                                                 |
| newer_recovery_evidence                        | 古いバックアップが現在の投稿参照を失わせるため停止。新しいバックアップや現在の操作台帳を調査 |
| work_in_progress                               | 既存処理の完了を待ちreview。重複投入しない                                                   |
| backup_unavailable                             | R2キー、BACKUP_KEY、環境・アプリ一致、オブジェクトの存在を確認                               |
| ambiguous_marker / message_verification_failed | Discord上の重複・作者・markerを人手確認                                                      |
| recovery_precondition_failed                   | state、pending、世代、対象操作をreviewで再確認                                               |

## 配送失敗の再投入

```sh
npm run ops -- --env staging failures
npm run ops -- --env staging retry --job "<guild-id>:<scheduled-at>" --apply
```

failuresはDLQ consumerがD1へ保存した配送失敗を最大100件表示します。権限・Queue/DO・通信障害を修復してから、返されたjob IDをそのまま指定します。保守停止中のretryは拒否されます。

再投入成功は更新完了を意味しません。DOが既に受け付けた要求は重複排除されることがあります。Discordのstatusと実投稿まで確認してください。DO内の更新エラー・未確定投稿は配送DLQとは別で、reviewによる復旧または原因修復後のrefreshが必要です。

## 通知の確認

ALERT_WEBHOOK_URLを対象環境のSecretとして設定します。現在対応するURL形式は`https://discord.com/api/webhooks/<id>/<token>`です。URL自体が秘密情報なので、Issueやログへ貼り付けません。

```sh
npm run ops -- --env staging test-alert --apply
```

statusがdoneでsent=trueとなり、通知先に「通知テスト」が届くことを確認します。失敗時はSecret、URL形式、Webhookの存続、通信状態を確認します。実運用では新規障害と監視条件の解消を通知し、同じ状態の通知を抑制します。

通知テストは監視全体の動作保証ではありません。CronやD1自体が停止した場合は同じWorkerの通知も動けないため、Cloudflare側のエラー監視・外部監視も併用します。復旧後は最終成功時刻と処理結果を確認し、通知だけで更新完了と判断しないでください。
