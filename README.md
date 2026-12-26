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
  - **💬 アプリ内 AI チャット（ChatGPT）**: トップバーの「💬 AI チャット」でドロワーが開き、日本語で頼むだけで AI が設計のタイムラインを直接編集（`/api/ai/chat` が MCP の 12 ツールを tool calling で実行）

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
| GET | `/api/ai/status` | ChatGPT 連携の状態（キーはマスク表示のみ） |
| POST | `/api/ai/key` `{api_key, base_url?, model?}` | API キーを接続テスト後に D1 へ保存 |
| DELETE | `/api/ai/key` | 保存したキーを削除 |
| POST | `/api/ai/chat` `{messages:[{role,content}], model?}` | アプリ内 AI チャット（同一オリジン専用。MCP ツールでアクティブ設計を編集） |
| POST | `/mcp` | **MCP Streamable HTTP**（JSON-RPC 2.0、`initialize` / `tools/list` / `tools/call` / `resources/list` / `resources/read` / `ping`） |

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

## Data Architecture

- **Data Models** (`src/engine/types.ts`):
  - `DesignDoc { version, name, parameters: [{name, value}], features: Feature[] }`
  - `Feature`: `box | cylinder | cone | sphere | torus | prism | polygon | combine` + `operation/body_name/targets/suppressed/color`
- **Storage Services**: Cloudflare **D1**（`DB` binding、ローカルは `--local` SQLite）
  - `designs(id, name, doc JSON, revision, created_at, updated_at)`
  - `revisions(design_id, revision, doc, summary, source, created_at)` — undo 用（150 世代）
  - `settings(key, value)` — `active_design_id`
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
7. **💬 AI チャット** を開き、初回はドロワー内の「キーを設定」から ChatGPT (OpenAI) API キーを入力（サーバー側にのみ保存）。「80×50×6 のプレートを作って」のように話すと AI がタイムラインを直接編集します。

## Deployment

- **Platform**: Cloudflare Pages（`wrangler.jsonc` / `dist/_worker.js` + `dist/index.html`）
- **Status**: ❌ 未デプロイ（ローカルプレビュー ✅ 動作確認済み）
- **Tech Stack**: Hono 4 + Vite 6（`@hono/vite-build/cloudflare-pages`）+ esbuild（クライアント）+ TypeScript 5 + three.js 0.188 + three-bvh-csg + Cloudflare D1 + Zod
- **Last Updated**: 2026-12-25

### ビルド / ローカル実行

```bash
npm install
npm run build                                   # client (esbuild) + server (vite → dist/_worker.js)
npx wrangler d1 migrations apply solidcraft-web-production --local
pm2 start ecosystem.config.cjs                  # wrangler pages dev dist --port 3000
node scripts/e2e-mcp.mjs                        # MCP SDK クライアントで E2E 検証
```

### 未実装 / 次のステップ

- 本番デプロイ（Cloudflare Pages / Hosted Deploy。D1 バインディングは 1 つのみで対応可）
- スケッチ（2D 拘束）・フィレット/シェル・アセンブリ・STEP/3MF 入出力
- ブラウザ内リアルタイム同期（現状は 2 秒ポーリング）
- 認証（現状は設計が共有ストアに保存されるパブリック構成）
