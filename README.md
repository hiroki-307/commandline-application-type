# note-liker — note の「スキ」を付ける CLI

コマンドラインアプリケーション開発用のワークスペースで開発した、note.com の記事に「スキ（いいね）」を付ける CLI ツール。

note のログインAPIは reCAPTCHA v3 で塞がれているため、**初回だけブラウザのログインcookieを `.env` に置き、以後はそのcookieでログインを維持**する設計になっている。

- Windows / macOS 向けの**配布バイナリあり**（dist/ フォルダ。実行に Bun も Node も不要）
- API直叩きが基本（速い）。失敗したときだけ実ブラウザ（Playwright）にフォールバック

---

## ダウンロードとインストール

| OS | ファイル |
|---|---|
| Windows (64bit) | `dist/note-liker-windows-x64.exe` |
| macOS (Apple Silicon / M1〜) | `dist/note-liker-darwin-arm64` |
| macOS (Intel) | `dist/note-liker-darwin-x64` |

ハッシュは `dist/SHA256SUMS.txt` を参照。

**Windows**: ファイルを好きなフォルダに置くだけ。以降の説明では `note-liker.exe` と書きます。

**macOS**: ターミナルで実行権を付けます。

```bash
chmod +x note-liker-darwin-arm64
# Gatekeeper の隔離を外す（未署名バイナリのため初回のみ）
xattr -d com.apple.quarantine note-liker-darwin-arm64
```

以降の説明ではどちらも `note-liker` と表記します（Windows は `note-liker.exe`、
macOS は `./note-liker-darwin-arm64` など読み替えてください）。

### 必要環境

- **スキ実行（API直叩き）**: 追加インストールは一切不要
- **`login` コマンドとブラウザフォールバック**: [Node.js 18+](https://nodejs.org) が必要
  （バイナリの中に Playwright 一式を埋め込んであり、実行時に `~/.note-liker/` へ自動展開して
  Node で起動する。ブラウザは Playwright の Chromium / Edge / Chrome を自動検出）

---

## 初回セットアップ（cookie の設置）

`.env` ファイルを **note-liker と同じフォルダ** に作ります。中身は note のログインcookie。

**方法A: `login` コマンド（楽・推奨。要 Node.js）**

```bash
note-liker login
```

Chromium ウィンドウが開くので、note にログインする（reCAPTCHA も実ブラウザなので通る）。
ログインを検知すると cookie を自動で `.env` に保存する。

**方法B: DevTools から手動コピー（Node 不要）**

1. ブラウザで https://note.com にログインする
2. DevTools（F12）→ **Network タブ**を開いて note.com をリロード
3. note.com 宛のリクエストを1つ選び、**Request Headers の `cookie:` の値をすべてコピー**
   - ⚠️ `document.cookie` ではダメ。HttpOnly の `_note_session_v5`（ログイン本体）が
     出力されないため、必ず Network タブからコピーすること
4. 同じフォルダに `.env` を作って貼り付け:

```ini
NOTE_COOKIES="_note_session_v5=xxxx; note_web_visitor_id=yyyy; ..."
```

（`.env.example` をコピーして使ってもよい）

### 動作確認

```bash
note-liker status
# → APIログイン: しています（<あなたのニックネーム>） と出ればOK
```

---

## 使い方

### 記事にスキを付ける

```bash
note-liker like https://note.com/hogehoge/n/n1234abcd5678
```

- 1回の実行でスキできるのは **1記事だけ**（複数URLを渡すとエラーになる）
- 記事key（`n1234abcd5678` の部分）だけでも動く:

```bash
note-liker like n1234abcd5678
```

- **二重スキは自動検出**（APIの `is_liked` を事前確認）するので、同じ記事に
  何度実行しても安全。自分の記事はスキ不可（事前に弾く）

### その他のコマンド

```bash
# ログイン状態・cookie・記事の状態を確認
note-liker status https://note.com/hogehoge/n/n1234abcd5678

# cookieの再取得（セッション切れたとき・cookieの更新）
note-liker login
```

### オプション

| オプション | 説明 |
|---|---|
| `--no-browser` | APIが失敗してもブラウザフォールバックしない（cron向き） |
| `--force-browser` | APIを試さず、最初からブラウザ経由でスキする（API仕様変更時の回避策） |
| `--headed` | ブラウザフォールバックを目に見えるウィンドウで実行（デバッグ用） |
| `--channel=msedge` | ブラウザを明示指定（`chromium` / `msedge` / `chrome`） |

### 終了コード

| code | 意味 |
|---|---|
| 0 | スキ成功、またはスキ済み（冪等） |
| 1 | 失敗（cookie切れ・レート制限・記事が存在しない 等。メッセージを参照） |
| 2 | 使い方の誤り |

---

## 動作の仕組み（3レイヤー）

```
note-liker like <note記事URL>
│
├─ Layer 0: 非公式APIを直接たたく（基本・最速・実機検証済み）
│    GET  /api/v2/current_user        → ログイン確認
│    GET  /api/v3/notes/{key}        → 二重スキ防止（is_liked）
│    POST /api/v3/notes/{key}/likes  → スキ実行（201で成功）
│
├─ Layer 1: APIが失敗したときだけ実ブラウザを起動（Playwright / Node子プロセス）
│    → 永続プロファイル（.browser-profile/）のセッションで
│      「スキ」ボタンを実際にクリック
│
└─ Layer 2: 記事ページ内から直接 fetch（実機キャプチャと同一形式）
     → いずれも成否は API の is_liked（権威）で判定
```

実機検証済みの技術メモ:

- **AWS WAF 対策** — note のAPI書込は AWS WAF で保護されており、既定のヘッドレス
  ブラウザは UA が `HeadlessChrome` になるため 403 で遮断される。このツールは CDP
  （`Emulation.setUserAgentOverride`）で UA と Client Hints を通常の Chrome に偽装
  してから操作するため、ヘッドレスのままウィンドウ無しで通過できる。
- **スキ POST の確定仕様（2026-12 実機キャプチャ）** — ボディ無し・`Content-Type` 無し・
  `X-Note-Client-Code` 無し。`X-Requested-With: XMLHttpRequest` と `Referer` を付ける。
  （ボディ `{}` を付けると 422 になる）
- Bun ランタイムは Playwright の browser transport と非互換（起動がハングする）ため、
  ブラウザ部分だけ Node.js を子プロセス起動する構成。配布バイナリには Node 向けに
  バンドルしたフォールバック本体（Playwright 同梱、約3.6MB）が埋め込んである。

## ログインの永続化について

- `.env` の `NOTE_COOKIES` が唯一のセッション情報源（**exe と同じフォルダに置く**）
- 実行のたびに API レスポンスの `Set-Cookie`（セッションのローテーション）を検知して
  `.env` に書き戻すため、放置していてもセッションは最新に保たれる
- ブラウザフォールバックを使った際も、実ブラウザのcookieを `.env` に同期し直す
- note のセッションcookie（`_note_session_v5`）は数か月スライド更新されるため、
  **週1程度の実行でログインは半永久的に維持**できる
- 期限切れで `401` が出たら `note-liker login` で更新

## ソースからビルド（開発者向け）

```bash
bun install              # 依存インストール（Bun 1.3+ / Node 18+ が必要）
bun run build            # 配布バイナリ3種を dist/ に生成

# 開発中の実行（リポジトリのルートで）
bun run src/cli.ts like https://note.com/hogehoge/n/n1234abcd5678
bun run status
bunx tsc --noEmit        # 型チェック
```

`bun run build` は次を行う:
1. `src/browser-fallback.ts` を Node 向け単一バンドル（Playwright 同梱・CJS）に変換
2. それを文字列として `src/embedded-fallback.ts` に書き出し（ビルド成果物・git対象外）
3. `bun build --compile` で Windows x64 / macOS arm64 / macOS x64 の
   セルフ完結バイナリを生成（`dist/` + `SHA256SUMS.txt`）

プロジェクト構成:

```
src/cli.ts                メインCLI（Bun）— like / status / login
src/noteApi.ts            非公式APIクライアント
src/cookies.ts            cookie jar（パース・マージ・削除判定）
src/env.ts                .env の読み書き（cookieを壊さず書き戻す）
src/browser-fallback.ts    Playwrightフォールバック本体（Node で実行）
scripts/build.ts          配布バイナリのビルドスクリプト
```

## 注意事項

- **非公式API**を使うため note 側の仕様変更で動かなくなる可能性は常にある
  （その場合でも Layer 1/2 のブラウザ経路が拾う設計。`--force-browser` で常に
  ブラウザ経由にすることも可能）
- 規約・robots.txt 上はグレーゾーン。**低頻度・個人の範囲**で使うこと
- レート制限（HTTP 429）を検知したら、ブラウザで迂回せず**その場で停止**する設計にしている
- `.env` にはセッションcookieが入るため、**絶対にコミット・公開しない**（.gitignore 済み）
