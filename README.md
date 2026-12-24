# School_Study_Quiz
## 問題ファイルを追加する場合の形式

現時点の学習セッションでは問題ファイルを読み込まず、有効得点を常に `1` として操作の効果を計算します。
将来、問題ファイルを作る場合は、教科・難易度ごとにJSONファイルを分け、次の形式で作成してください。

```json
[
  {
    "id": "math-normal-001",
    "subject": "数学",
    "difficulty": "normal",
    "question": "一次方程式 2x + 3 = 11 の解はどれですか。",
    "choices": ["x = 2", "x = 3", "x = 4", "x = 5"],
    "answerIndex": 2,
    "explanation": "2x + 3 = 11 なので、2x = 8、x = 4 です。"
  }
]
```

- `difficulty` は通常問題なら `normal`、難しい問題なら `hard` にします。
- `choices` は必ず4つにし、正解は1つだけにします。
- `answerIndex` は `choices` の0始まりの番号です。上の例では3番目の選択肢が正解なので `2` です。
- `explanation` には学習後に表示できる短い解説を書きます。

## オンライン実施状態（Durable Objects）の準備

この学習クイズの参加受付・対戦同期は短時間に同じ状態を何度も更新するため、Cloudflare KV ではなく **Cloudflare Durable Objects** を優先して使います。Durable Objects は同じセッション状態を1つの強整合な実行場所で扱えるため、35人規模の同時接続でも KV の読み書き上限や結果整合性の遅延に依存しにくくなります。

### Cloudflare Pages で必要な設定

通常のWebサイトとして動かすだけなら、`school-rpg-session-do` というWorkerは必須ではありません。`wrangler.toml` には `GAME_SESSION_DO` bindingを書かず、Cloudflare Pages本体だけをデプロイします。

1. Cloudflare Pages のWeb画面で、このリポジトリをGit連携デプロイします。
2. **Settings** → **Environment variables** で次の値を設定します。
   - `PASSWORD`: 参加者が学習クイズ画面へ入るためのパスワード
   - `ADMIN_PASSWORD`: 管理者画面と実施状態の更新に使うパスワード
3. Pages プロジェクトをデプロイし直します。

参加用パスワードの認証に成功すると、そのブラウザーには30日間有効な署名付き `HttpOnly` Cookie が保存され、次回から参加用パスワード画面を省略します。Cookie にパスワード自体は保存されず、JavaScript からも読み取れません。`PASSWORD` を変更すると既存の Cookie は自動的に無効になります。管理者パスワードは保存しません。

Durable Objectsを本当に使う場合だけ、別途 `school-rpg-session-do` Worker と `GAME_SESSION_DO` binding が必要です。`wrangler.toml` に `script_name = "school-rpg-session-do"` を書くと、Cloudflare PagesはそのWorkerが実在する前提でFunctionsを公開しようとします。Workerが存在しない場合は `Script school-rpg-session-do not found` でデプロイが失敗するため、このリポジトリのPages用 `wrangler.toml` にはDurable Object bindingを書かない構成にしています。

### KV をフォールバックとして使う場合

`GAME_SESSION_DO` が未設定の場合は、従来どおり `GAME_SESSION_KV` / `GAME_SESSION` の KV binding を使って動作できます。ただし KV は高速な読み取り向けの仕組みで、リアルタイム対戦のように複数端末が短時間に同じ状態を読み書きする用途では、書いた直後の値が別端末にすぐ見えなかったり、古い値を読んだ端末の保存で新しい状態が上書きされたりする可能性があります。

KV を使う場合は **Settings** → **Functions** → **KV namespace bindings** で `GAME_SESSION_KV` を設定してください。`GAME_SESSION_KV` は Environment variables には作らないでください。通常の文字列変数として作ると KV として保存できません。

### セッション保存の診断

管理者画面の「KVデバッグ」、または `/api/session` に `{"action":"diagnoseSessionStore","adminPassword":"管理者パスワード"}` を POST すると、現在の保存先を確認できます。

- `activeBinding: "GAME_SESSION_DURABLE_STORAGE"` の場合は Durable Object 内部ストレージで読み書きできています。
- `activeBinding: "GAME_SESSION_KV"` または `"GAME_SESSION"` の場合は KV フォールバックで動いています。
- `GAME_SESSION_STORE_NOT_CONFIGURED` の場合は `GAME_SESSION_DO` または `GAME_SESSION_KV` の binding が Pages に設定されていません。
- `readWriteOk: false` の場合は、対象 binding の選択、Production / Preview の環境差、設定保存後の再デプロイを確認してください。

### 補足

- Durable Object Worker は `workers/session-do.js` から `MyDurableObject` と互換用の `SessionDurableObject` を公開します。Pages の binding は基本的に `MyDurableObject` を指定してください。
- Durable Object Worker の設定例は `wrangler.session-do.toml` にあります。Pages 側の binding 例は `wrangler.toml` にあります。
- 参加受付、試合状態、生存確認は Durable Object 内部ストレージに保存されます。
- KV フォールバック時のみ、学習中の生存確認は `match:<試合ID>:seen:<参加者ID>` という KV エントリーに保存されます。このエントリーは1時間後に自動削除されます。
- すでに増えてしまった古い KV heartbeat は、必要なときだけ `/api/session` に `{"action":"cleanupMatchHeartbeats","adminPassword":"管理者パスワード","limit":100}` を POST して少しずつ削除してください。返却された `cleanupComplete` が `false` の場合は、`cleanupCursor` を次のリクエストに含めて繰り返します。
- `GAME_SESSION_DO` と `GAME_SESSION_KV` のどちらも未設定でも、一時的なメモリ保存で動く場合があります。ただし、これはサーバーの再起動や別インスタンスでは消えるため、本番運用では必ず Durable Object binding を設定してください。


## 管理者画面で Durable Objects のリクエスト使用量を確認する

Cloudflare Pages の本番環境に以下を設定し、再デプロイします。API トークンは Pages のシークレットとして登録してください。

- `CF_ANALYTICS_ACCOUNT_ID` は Durable Objects を利用する Cloudflare アカウントの ID です。
- `CF_ANALYTICS_API_TOKEN` は対象アカウントの **Account Analytics: Read** 権限を持つトークンです。
- `CF_DO_REQUEST_PLAN` に `free` または `paid` を設定します。`free` は UTC の当日分を集計します。
- `paid` で残りのプラン内リクエスト数を表示するには、`CF_DO_BILLING_START_DAY` に請求期間が始まる UTC の日（1〜31）を設定します。該当日がない月は月末になります。

管理者画面の **Durable Objects 使用量** から取得できます。プランや有料プランの請求開始日を設定していない場合、当日のリクエスト数を表示します。Cloudflare Analytics のアカウント全体の推定値を使うため、集計に遅れが生じたり、WebSocket の課金換算などで請求上の使用量と差が出たりする場合があります。有料プランの残り件数はプラン内の枠を示します。

- [Cloudflare Durable Objects のメトリクス](https://developers.cloudflare.com/durable-objects/observability/metrics-and-analytics/)
- [Cloudflare Durable Objects の料金](https://developers.cloudflare.com/durable-objects/platform/pricing/)
