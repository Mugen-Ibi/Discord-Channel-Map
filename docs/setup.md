# Discordの導入と旧版からの移行

## 新規導入

1. [Discord Developer Portal](https://discord.com/developers/applications)で検証用アプリを用意し、Application ID、Public Key、Botトークンを確認します。本番と検証でアプリを分けます。
2. サーバーへのインストールで `bot` と `applications.commands` のスコープを選びます。掲載対象の閲覧と、案内先でのチャンネル閲覧・メッセージ送信・メッセージ履歴閲覧を許可します。管理者権限、チャンネル管理、Gatewayの特権Intentは不要です。
3. [配布手順](operations.md)に沿ってD1、Queues、非公開R2、Secretsを用意し、Workerを配布します。Interactions Endpoint URLを `https://<Workerのホスト>/interactions` に設定し、署名付きPINGが成功することを確認します。
4. 登録用プロセスで `DISCORD_APPLICATION_ID`、`DISCORD_BOT_TOKEN`、`DISCORD_TEST_GUILD_ID` を安全に渡し、`npm run commands:register` を実行します。登録用スクリプトは `.dev.vars` を自動では読みません。
5. サーバー管理権限を持つ担当者が `/map setup channel:<案内先>` を実行します。テキストまたはアナウンスチャンネルを指定します。既存の案内を引き継ぐ場合は、この操作の前に次節を実施します。
6. `/map status`、実投稿、次回の定期更新を確認します。公開範囲を確認し、必要な除外は `/map exclude add` で設定します。検証環境で[通知テストと復元演習](recovery.md)も行います。

## 旧常駐版から投稿IDを引き継ぐ

同じDiscordアプリのBotが投稿した、旧版の案内または準備中メッセージ1件を取り込めます。先に旧プロセスと自動再起動を停止し、設定と現在の投稿IDを非公開の場所に控えます。同じBotを両方で動かさないでください。

| 旧設定           | 移行先                                                                       |
| ---------------- | ---------------------------------------------------------------------------- |
| `DISCORD_TOKEN`  | `DISCORD_BOT_TOKEN` のWorkers Secret。漏えいの疑いがあれば同じアプリで再発行 |
| `GUILD_ID`       | `ALLOWED_GUILD_IDS` に含め、下記の `--guild` に指定                          |
| `MAP_CHANNEL_ID` | `--channel` と再開時の案内先                                                 |
| `MAP_MESSAGE_ID` | `--message` に指定。Discordのメッセージリンクでも確認可能                    |

旧版と同じアプリを使う環境で実行します。例はstagingです。山括弧を含むプレースホルダーを実際の値に置き換えます。各ジョブの完了を `status` で確認してから次に進みます。

```sh
npm run ops -- --env staging review --guild <guild-id>
npm run ops -- --env staging status --id <job-uuid>
npm run ops -- --env staging adopt-legacy --guild <guild-id> --channel <channel-id> --message <message-id> --apply
npm run ops -- --env staging status --id <job-uuid>
```

取り込み先が未設定（世代0）の場合だけ利用できます。チャンネルの所属、投稿者、投稿先、旧版の見出しまたは準備中の文言を照合し、Webhookや別のBotによる投稿は拒否します。失敗時は指定したIDとBotのアクセス権を確認します。確認が終わるまで新規setupを実行しません。

成功すると停止状態（`disabled`）になります。再度reviewで既存IDを確認し、同じ案内先で `/map setup` を実行します。先頭ページは既存メッセージを編集し、長い案内は追加ページに分割します。末尾には復旧用の識別子が付きます。更新は通常5分間隔です。案内先自身、空のカテゴリ、非公開の親カテゴリに属するチャンネルなどは掲載しません。

移行後に旧版へ戻す必要が生じたら、まずWorkers側を停止し、実際のページ数・IDを照合します。旧版は追加ページを管理できません。古い設定をそのまま起動して上書きしないでください。
