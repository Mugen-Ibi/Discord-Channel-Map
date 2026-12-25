# Discord Channel Map Bot

Discordサーバーのカテゴリ・チャンネル構成を取得し、指定した案内チャンネルにチャンネルマップを生成・更新するCloudflare Workersアプリです。

## 開発状況

マップの定期更新、手動復旧、暗号化バックアップ、Discord Webhookへの監視通知を実装しています。**本番配布・実Discordでの復元演習・通知到達試験・72時間のstaging運用は未実施です。** リリース前の確認事項は[実装計画](docs/implementation-plan.md)に記載しています。

## 動作

- HTTP Interactionsで管理コマンドを受け付けます。
- Cron Triggersで通常5分ごとにDiscord REST APIの構成を照合します。
- Queuesで更新要求を配送し、サーバー単位のDurable Objectが永続状態を使って更新します。
- D1に定期更新対象の一覧を保存し、共通RESTブローカーでBot全体のAPI制限を調整します。
- 運用者はD1経由の管理CLIで未確定投稿を照合し、非公開R2のバックアップを検査・復元できます。監視通知には環境別のWebhookを設定します。
- チャンネルマップは既存のメッセージを編集します。長い案内は複数ページに分割します。

**即時更新ではありません。** 通常0〜5分程度に加え、キュー待ち・API応答時間がかかります。障害やレート制限時はさらに遅れます。権限変更で非公開になったチャンネルの古い案内も次の更新まで残る可能性があります。

テキスト・ボイス・アナウンス・フォーラム・メディア・ステージを対象とします。スレッド、フォーラム内の投稿、メンバーごとに異なるマップは対象外です。公開範囲を保守的に判定し、個別の除外設定も利用できます。

## ローカルで確認する

Node.js 24（推奨、CIで使用）とnpm、Gitを使用します。

```sh
npm ci
npm run db:migrate:local
npm run check
npm run secrets:scan -- --history
npm run commands:register -- --dry-run
```

checkは型検査、書式検査、テスト、デプロイしないビルドを実行します。コマンドのdry-runもDiscordへ登録しません。テストとビルドに本番トークンは不要です。

`.dev.vars.example`を`.dev.vars`へコピーし、ローカルの検証用アプリ情報に置き換えてから起動します。

```sh
npm run dev
```

`http://localhost:8787/healthz`で応答を確認できます。Discordからコマンドを実行するには、別途stagingを配布し、公開HTTPSのInteractions Endpoint URLを設定してください。実トークンやサーバーIDを公開設定にコミットしないでください。

## 管理コマンド

許可リストに含まれるサーバー内で、「サーバー管理」または「管理者」権限を持つユーザーが実行します。

| コマンド                                 | 動作                                        |
| ---------------------------------------- | ------------------------------------------- |
| `/map setup channel:<投稿先>`            | 案内先を設定し、初回更新を要求              |
| `/map refresh`                           | 最新構成との照合を要求                      |
| `/map status`                            | 設定、最終成功時刻、更新待ち・エラーを確認  |
| `/map exclude add/remove channel:<対象>` | カテゴリまたはチャンネルの除外設定          |
| `/map disable`                           | 自動更新を停止。既存案内は残す              |
| `/map remove`                            | 確認ボタンを押した後、Botの案内と設定を削除 |

受付メッセージは更新完了を意味しません。進行状況はstatusで確認します。setupで再開・投稿先変更ができます。

登録は専用スクリプトで明示的に行います。環境変数`DISCORD_BOT_TOKEN`、`DISCORD_APPLICATION_ID`、`DISCORD_TEST_GUILD_ID`を安全に設定してから実行してください。このスクリプトは`.dev.vars`を自動で読みません。

```sh
npm run commands:register
```

既定はテストサーバー限定です。全サーバー向け登録は`npm run commands:register -- --global`を明示します。登録は/mapだけを更新し、他のコマンドは削除しません。

## 運用者向けツール

[導入・旧版からの移行](docs/setup.md)と[デプロイ手順](docs/operations.md)を確認してください。既存の案内を使い続ける場合は、初回setup前に`adopt-legacy`で投稿IDを引き継ぎます。

```sh
npm run ops -- --env staging list --dry-run
npm run ops -- --env staging review --guild <guild-id>
npm run ops -- --env staging status --id <job-uuid>
```

`--dry-run`はローカルで引数を確認します。通常はD1に要求を登録し、毎分のCronが処理します。詳細は[復旧・バックアップ・通知の操作手順](docs/recovery.md)を参照してください。管理用の公開URLはありません。

## 本番運用とソース公開

stagingとproductionのDiscordアプリ・Cloudflareリソースを分離し、Botトークン、バックアップ鍵、通知先URLはWorkers Secretsへ保存します。許可サーバーは最大10件を初期運用上限とします。設定内のダミーIDは各環境で作成したリソースに置き換えてください。

ソース公開と、誰でも招待できるBotの運営は別の判断です。公開リポジトリではGit履歴を含む秘密情報検査を継続し、リリース前に依存ライセンスと非公開報告窓口を確認します。CIはsecretなしで検証のみを実行し、自動デプロイしません。

## ドキュメント

- [Discordの導入と旧版からの移行](docs/setup.md)
- [手動復旧・バックアップ管理・通知テスト](docs/recovery.md)
- [アーキテクチャと復旧設計](docs/architecture.md)
- [実装計画と未完了のリリース条件](docs/implementation-plan.md)
- [デプロイ・監視・障害対応・公開手順](docs/operations.md)
- [開発参加](CONTRIBUTING.md)
- [セキュリティ方針](SECURITY.md)
- [変更履歴](CHANGELOG.md)

## ライセンス

[MIT License](LICENSE)。既存の著作権表示を維持します。
