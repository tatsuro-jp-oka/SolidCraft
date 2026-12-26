# SolidCraft Web — MCP 接続可能なブラウザ版パラメトリック 3D CAD

SolidCraft（オープンソースのパラメトリック 3D CAD）のブラウザ版は MCP サーバーを持たないため、
**MCP (Model Context Protocol) サーバー内蔵**のブラウザ版 SolidCraft を Hono + Cloudflare Workers + three.js で実装したものです。
人間はブラウザの 3D ビューアでモデリングし、AI エージェント（Claude Code / Codex / Cursor 等）は同じタイムラインを MCP 経由で直接編集できます。

- **Name**: SolidCraft Web (`solidcraft-web`)
- **Goal**: ブラウザで動くパラメトリック CAD と、AI エージェントが操作できる MCP エンドポイントを 1 つの Worker で提供する
- **Features**:
  - フィーチャータイムライン（box / cylinder / cone / sphere / torus / prism / polygon 押し出し / boolean combine）
  - パラメータ（数値・数式 `width / 2` など、相互参照・再評価）→ 変更で全フィーチャー再構築
  - CSG ブーリアン（three-bvh-csg）: new / add / subtract / intersect、ターゲットボディ指定
  - 体積・表面積・重心・バウンディングボックス・watertight 判定
  - **MCP サーバー `/mcp`（Streamable HTTP・ステートレス）** 12 ツール + resources
  - REST API（ブラウザ UI 用）、undo（revision 履歴）、STL エクスポート
  - 2 秒ポーリングで AI からの編集がブラウザに自動反映
  - **💬 アプリ内 AI チャット（ChatGPT）**: トップバーの「💬 AI チャット」で右側にチャットパネルが開き、日本語で頼むだけで AI が設計のタイムラインを直接編集（サーバー側 `/api/ai/chat` が MCP の 12 ツールを tool calling ループで実行。最大 8 ラウンド・ツール呼び出し 24 回まで）。ツール実行はチップ表示、応答後に設計を自動リロード
  - **🔑 ChatGPT (OpenAI) API キー入力ガイド（テックタッチ）**: トップバーの「🔑 ChatGPT キー」から、キー取得 → 入力 → 接続テスト → 保存までを 7 ステップのスポットライトツアーで案内。初回訪問時はコールアウトを自動表示。キーはサーバー側（D1 または Worker secret `OPENAI_API_KEY`）にのみ保存し、画面にはマスク表示のみ

## URLs

- **Production**: 未デプロイ（ローカルプレビューは下記）
- **Preview (sandbox)**: GetServiceUrl で取得した `https://3000-....sspark.ai`（PM2 `webapp` が `wrangler pages dev dist --port 3000` で起動）
- **MCP endpoint**: `https://<host>/mcp`（`/api/mcp` も同じ）
- **GitHub**: https://github.com/tatsuro-jp-oka/SolidCraft

## 機能エントリ URI（API）

| Method | Path | 説明 |
|---|---|---|
| GET | `/health` → `/api/health` | ヘルスチェック |
| GET | `/api/designs` | 設計一覧 + active |
| POST | `/api/designs` `{name, doc?}` | 設計作成（active に） |
| GET | `/api/designs/active` | アクティブ設計（無ければ自動作成） |
| GET | `/api/designs/:id` (`?meta=1`) | 設計本体 / メタのみ |
| POST | `/api/designs/:id/activate` | アクティブ切替 |
| PUT | `/api/designs/:id` `{doc, base_revision?}` | ドキュメント全体保存（楽観ロック） |
| POST | `/api/designs/:id/commands` `{command, params}` | コマンド実行（UI と同一コマンド層） |
| POST | `/api/designs/:id/undo` `{steps?}` | リビジョンを戻す |
| GET | `/api/designs/:id/summary` | 計測サマリー |
| GET | `/api/designs/:id/export.stl` (`?body=`) | ASCII STL ダウンロード |
| GET | `/api/ai/status` | ChatGPT 連携の状態（設定済み / キーはマスク表示のみ / ベース URL / 直近の接続テスト） |
| POST | `/api/ai/test` `{api_key?, base_url?, model?}` | 接続テスト（サーバーから OpenAI 互換 API へ疎通確認。キー省略時は保存済み設定） |
| POST | `/api/ai/key` `{api_key, base_url?, model?, force?}` | 接続テスト成功後にキーを D1 へ保存（失敗時は保存しない。`force:true` で強制保存） |
| DELETE | `/api/ai/key` | アプリ（D1）に保存したキー・設定を削除 |
| POST | `/api/ai/chat` `{messages:[{role,content}], model?}` | **アプリ内 AI チャット**（同一オリジン専用）。サーバー側で OpenAI 互換 `/chat/completions` を tool calling ループ実行し、MCP ツール（inspect_design / execute / batch / set_parameter など）でアクティブ設計を編集。返すのは `reply`・`tool_calls[{name,ok,summary}]`・`design{id,name,revision}`・`changed` 等。キー未設定は 400 `no_key` |
| POST | `/mcp` | **MCP Streamable HTTP**（JSON-RPC 2.0、`initialize` / `tools/list` / `tools/call` / `resources/list` / `resources/read` / `ping`） |

> `/api/ai/*` は同一オリジン専用（cross-origin は 403、CORS ヘッダは付与しない、`Cache-Control: no-store`）。API キーは**フロントエンドに返さない**（`key_hint` は先頭 3 文字 + 末尾 4 文字のマスクのみ）。

### コマンド一覧（`list_commands` で取得可能）

- 形状: `solid.box` `solid.cylinder` `solid.cone` `solid.sphere` `solid.torus` `solid.prism` `solid.polygon` `solid.combine`
  - 共通: `name` / `operation` (`new|add|subtract|intersect`) / `body_name` / `targets` / `color` / `suppressed`
  - 寸法は数値または数式文字列（`"width/2"`）。`corner` `center` `axis` (`x|y|z`) で配置
- タイムライン: `timeline.edit` `timeline.delete` `timeline.rename` `timeline.suppress` `timeline.reorder`
- パラメータ: `parameters.change` `parameters.remove`
- ボディ/文書: `body.rename` `document.rename`
- 読み取り専用: `document.inspect` `inspect.measure`

### MCP ツール（12）

`inspect_design` / `execute` / `batch`（ツール名 `set_parameter`・`execute` のステップも可、失敗時は全ロールバック）/ `set_parameter` / `measure` / `list_commands` / `describe_command` / `list_designs` / `new_design` / `open_design` / `undo` / `export_stl`
resource: `solidcraft://design/{id}`

#### 接続方法

```bash
# Claude Code
claude mcp add --transport http solidcraft-web https://<host>/mcp
```

```json
{ "mcpServers": { "solidcraft-web": { "type": "http", "url": "https://<host>/mcp" } } }
```

ブラウザの **「⚡ Connect AI (MCP)」** ボタンでエンドポイント・設定・接続チェックを表示できます。

### 🔑 ChatGPT (OpenAI) API キーの入力方法（テックタッチ）

トップバーの **「🔑 ChatGPT キー」** を押すと、ガイド付きモーダルが開きます。

1. **キーを取得** — [platform.openai.com/api-keys](https://platform.openai.com/api-keys) → *Create new secret key* → `sk-…` をコピー（API 利用には OpenAI Platform の Billing 設定が必要）
2. **キーを入力 → 接続テスト → 保存して有効化** — モーダル内で貼り付けて「🔌 接続テスト」（サーバーから OpenAI へ ping）→「💾 保存して有効化」。失敗時は保存されず、HTTP ステータスに応じたヒントを表示
3. **（上級 / 本番）Worker の secret — 推奨** — 画面保存より secret が優先されます
   ```bash
   # Cloudflare Pages（自分のアカウント）
   npx wrangler pages secret put OPENAI_API_KEY --project-name solidcraft-web
   # Genspark Hosted Deploy
   gsk hosted secret_put --name OPENAI_API_KEY --value "$OPENAI_API_KEY"
   # ローカル開発: .dev.vars（gitignore 済み）
   # OPENAI_API_KEY=sk-...
   # OPENAI_BASE_URL=https://api.openai.com/v1
   ```
4. **ChatGPT のカスタム MCP コネクタ** — 設定 → コネクタ（Connectors / Apps）→ カスタム MCP サーバーを追加（URL = `https://<host>/mcp`、認証なし）。※ **API キーは OpenAI API 用で、MCP コネクタ登録には不要**

初回訪問時は「🔑 ChatGPT キー」ボタンにコールアウト（吹き出し）が自動表示され、「ガイド開始 →」で **7 ステップのスポットライトツアー**（入口 → キー入力欄 → 接続テスト → secret → MCP コネクタ → 💬 AI チャット → 完了）が始まります。ツアーはモーダル下部の「🪄 ガイドツアーを開始」からいつでも再実行できます。モーダル下部の「💬 AI チャットを開く」でそのままチャットへ移動できます。

### 💬 アプリ内 AI チャットの使い方

1. トップバーの **「💬 AI チャット」** を押すと、右側にチャットパネルが開きます（キー未設定なら「🔑 キーを設定」からガイドへ）
2. 「80×50×6 のプレートを作って、四隅に Φ6 の穴を開けて」のように日本語で依頼（Enter で送信 / Shift+Enter で改行）
3. AI はサーバー側で `inspect_design` → `batch` / `execute` / `set_parameter` などのツールを呼び出し、アクティブ設計を編集（実行したツールは返答の下にチップ表示）
4. 設計は自動で再読み込みされ、タイムライン・3D ビュー・rev が更新されます。履歴は localStorage に保持（直近 40 件）
5. 失敗時は日本語のエラーを表示（例: `no_key` → キー設定ガイドを自動で開く）。会話履歴は API へ直近 20 件まで送信

**キーの保管について**: 画面から保存したキーは D1 の `settings` テーブル（`openai_api_key`）に保存され、/api/ai/status にはマスク表示（例 `sk-…abcd`）しか返しません。`OPENAI_API_KEY` 環境変数 / secret が設定されている場合はそちらが優先され、画面からの上書きはされません。

## Data Architecture

- **Data Models** (`src/engine/types.ts`):
  - `DesignDoc { version, name, parameters: [{name, value}], features: Feature[] }`
  - `Feature`: `box | cylinder | cone | sphere | torus | prism | polygon | combine` + `operation/body_name/targets/suppressed/color`
- **Storage Services**: Cloudflare **D1**（`DB` binding、ローカルは `--local` SQLite）
  - `designs(id, name, doc JSON, revision, created_at, updated_at)`
  - `revisions(design_id, revision, doc, summary, source, created_at)` — undo 用（150 世代）
  - `settings(key, value)` — `active_design_id` / `openai_api_key` / `openai_base_url` / `openai_model` / `openai_last_test`（`settings` はキー単位の読み書きのみで、削除は `DELETE /api/ai/key`）
  - マイグレーション: `migrations/0001_init.sql`
- **Data Flow**: ブラウザ → REST `/api/designs/:id/commands` → 共有コマンド層 `src/engine/commands.ts` → D1 保存（revision+1）→ ブラウザは 2 秒ポーリングで差分検知。
  MCP クライアント → `/mcp` → `src/server/mcp.ts` → 同じコマンド層・同じ D1 → ブラウザに反映。
  ジオメトリ評価 `src/engine/geometry.ts` は Worker（MCP/API）とブラウザ（即時プレビュー）の両方で同一コードを実行。

## User Guide

1. 左上 **Create** のボタンで形状を追加（Box 40×30×20 などが即追加されます）
2. **Parameters** に `width = 80` を追加 → Timeline のフィーチャーをクリックして JSON を編集し、`"length": "width"` のように数式で参照
3. Timeline の各項目は `⏸`（抑制）`↑↓`（並べ替え）`✕`（削除）。右パネルにエラー内容（例: Unknown parameter）が表示されます
4. **⚡ Connect AI (MCP)** でエンドポイントをコピーし、AI エージェントを接続（接続状態はモーダル内でライブ表示）
5. AI へのプロンプト例:
   > Use solidcraft-web: inspect the design, then build an 80×50×6 plate named Plate with a Ø22 boss at the centre and four Ø9 corner holes; parameterise width/depth/thickness/inset/hole_d.
6. 変更は自動保存され、ブラウザ右下の `Connected · rev N` が更新されます。**↶ Undo** で戻し、**⭳ STL** でダウンロード。
7. **「🔑 ChatGPT キー」** を押すと、ChatGPT (OpenAI) API キーの入力ガイド（4 ステップのカード + 7 ステップのスポットライトツアー）が開きます。キーはサーバー側にのみ保存され、接続テストで有効性を確認してから保存されます。
8. **「💬 AI チャット」** を押すと、チャットパネルが開きます。日本語で作りたい形を頼むと、AI が MCP ツール経由でタイムラインを直接編集します。

## Deployment

- **Platform**: Cloudflare Pages（`wrangler.jsonc` / `dist/_worker.js` + `dist/index.html`）
- **Status**: ❌ 未デプロイ（ローカルプレビュー ✅ 動作確認済み）
- **Tech Stack**: Hono 4 + Vite 6（`@hono/vite-build/cloudflare-pages`）+ esbuild（クライアント）+ TypeScript 5 + three.js 0.188 + three-bvh-csg + Cloudflare D1 + Zod
- **Last Updated**: 2026-12-26

### ビルド / ローカル実行

```bash
npm install
npm run build                                   # client (esbuild) + server (vite → dist/_worker.js)
npx wrangler d1 migrations apply solidcraft-web-production --local
pm2 start ecosystem.config.cjs                  # wrangler pages dev dist --port 3000
node scripts/e2e-mcp.mjs                        # MCP SDK クライアントで E2E 検証
node scripts/ui-guide-test.mjs                  # ChatGPT キーガイドの DOM テスト（jsdom、53 項目）
```

### 未実装 / 次のステップ

- 本番デプロイ（Cloudflare Pages / Hosted Deploy。D1 バインディングは 1 つのみで対応可）
- スケッチ（2D 拘束）・フィレット/シェル・アセンブリ・STEP/3MF 入出力
- ブラウザ内リアルタイム同期（現状は 2 秒ポーリング）
- 認証（現状は設計が共有ストアに保存されるパブリック構成）
- AI チャットの会話履歴のサーバー保存（現状はブラウザの localStorage のみ）・設計スナップショット添付（現状は inspect_design ツールで都度読取）
