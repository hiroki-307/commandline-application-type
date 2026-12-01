/**
 * note-liker — note.com の記事に「スキ」をつける CLI
 *
 * 使い方:
 *   bun run src/cli.ts like  <note記事URL>     記事にスキを付ける（1実行1記事）
 *   bun run src/cli.ts status [note記事URL]    ログイン状態などの確認
 *   bun run src/cli.ts login                   ブラウザを開いてログインし cookie を .env に保存
 *
 * 動作:
 *   1. .env の NOTE_COOKIES で非公式 API（POST /api/v3/notes/{key}/likes）を直接たたく
 *   2. 失敗したときだけ Playwright（Node 子プロセス）で実際のブラウザ操作にフォールバック
 *      （スキボタンをクリック → ダメならページ内 fetch）
 *   3. API・ブラウザ whichever で更新された cookie は .env に書き戻してセッションを維持する
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { readEnv, updateEnvValues } from "./env.ts";
import {
  mergeSetCookieHeaders,
  parseCookieHeader,
  serializeCookieHeader,
  type CookieJar,
} from "./cookies.ts";
import {
  ApiError,
  getCurrentUser,
  getNoteDetail,
  likeNote,
  type ApiConfig,
} from "./noteApi.ts";
import { die, error, info, ok, warn } from "./util.ts";

// ---------------------------------------------------------------- 基本パス解決

/**
 * 配布バイナリでも dev でも同じルール:
 *   .env / .browser-profile は「実行時のカレントディレクトリ」にあるものを使う。
 *   （exe を置いたフォルダで実行すれば、そのフォルダの .env が読まれる）
 */
const DATA_DIR = process.cwd();
const ENV_PATH = resolve(DATA_DIR, ".env");
const FALLBACK_CACHE_DIR = join(homedir(), ".note-liker");
const FALLBACK_CACHE_FILE = join(FALLBACK_CACHE_DIR, "browser-fallback.cjs");

/** dev (bun run src/cli.ts) か配布バイナリか */
const IS_BUN_DEV = basename(process.execPath).toLowerCase().includes("bun");
/** ヘルプやエラー文言で示す実行方法 */
const RUN = IS_BUN_DEV ? "bun run src/cli.ts" : basename(process.execPath);

// ---------------------------------------------------------------- 引数パース

interface CliArgs {
  cmd: string;
  url?: string;
  flags: Set<string>;
  flagValues: Map<string, string>;
}

function parseArgs(argv: string[]): CliArgs {
  const flags = new Set<string>();
  const flagValues = new Map<string, string>();
  const positional: string[] = [];
  for (const a of argv) {
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq === -1) flags.add(a.slice(2).toLowerCase());
      else {
        flags.add(a.slice(2, eq).toLowerCase());
        flagValues.set(a.slice(2, eq).toLowerCase(), a.slice(eq + 1));
      }
    } else positional.push(a);
  }
  return { cmd: positional[0] ?? "help", url: positional[1], flags, flagValues };
}

/** note の記事URL（または key 単体）から記事key を取り出す
 *  url は「ブラウザで開ける正規URL」。key 単体指定のときは url が null になり、
 *  記事詳細APIの user.urlname から後で構成する（旧短縮URL /n/{key} は404になるため） */
function parseNoteKey(input: string): { key: string; url: string | null } {
  const s = input.trim().replace(/^[<("']+|[>)"']+$/g, "");
  if (/^n[0-9a-f]{8,32}$/i.test(s)) {
    return { key: s.toLowerCase(), url: null };
  }
  let u: URL;
  try {
    u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`);
  } catch {
    throw new Error(`URLとして解釈できません: ${input}`);
  }
  const m = u.pathname.match(/\/n\/(n[0-9a-f]{8,32})(?:\/|$)/i);
  if (!m) {
    throw new Error(
      `note の記事URLの中に記事keyが見つかりません。\n` +
        `  例: https://note.com/<クリエイター>/n/n1234abcd5678\n` +
        `  受け取ったURL: ${input}`,
    );
  }
  return { key: m[1].toLowerCase(), url: u.origin + u.pathname };
}

// ---------------------------------------------------------------- 設定読み込み

interface Settings {
  jar: CookieJar;
  jarDirty: boolean;
  headless: boolean;
  channel?: string;
  profileDir: string;
  useBrowser: boolean;
  forceBrowser: boolean;
}

function loadSettings(flags: Set<string>, flagValues?: Map<string, string>): Settings {
  const env = readEnv(ENV_PATH);
  const jar = parseCookieHeader(env.values.get("NOTE_COOKIES") ?? "");

  const profileDir = env.values.get("NOTE_PROFILE_DIR") ?? resolve(DATA_DIR, ".browser-profile");

  return {
    jar,
    jarDirty: false,
    headless: !flags.has("headed"),
    channel: flagValues?.get("channel") ?? env.values.get("NOTE_CHANNEL"),
    profileDir,
    useBrowser: !flags.has("no-browser"),
    forceBrowser: flags.has("force-browser"),
  };
}

function persistCookies(s: Settings, newHeader: string, reason: string): void {
  if (serializeCookieHeader(s.jar) === newHeader && !s.jarDirty) return;
  updateEnvValues(ENV_PATH, {
    NOTE_COOKIES: newHeader,
    NOTE_LAST_SYNCED: new Date().toISOString(),
  });
  s.jarDirty = false;
  info(`cookie を .env に書き戻しました（${reason}）→ セッション維持`);
}

function requireCookiesOrDie(s: Settings): void {
  if (s.jar.size === 0) {
    error(
      ".env に NOTE_COOKIES がありません。どちらかでセットしてください:\n" +
        "  (a) ログイン済みブラウザの DevTools → Network → note.com 宛リクエストの\n" +
        "      「Cookie:」ヘッダー値をコピーして .env の NOTE_COOKIES= に貼り付け\n" +
        `  (b) ${RUN} login  （ブラウザが開くのでログインすると自動で .env に保存されます）`,
    );
    process.exit(1);
  }
  if (!s.jar.has("_note_session_v5")) {
    warn(
      "NOTE_COOKIES に _note_session_v5 が含まれていません。" +
        "document.cookie には HttpOnly cookie が出ないため、DevTools の Network タブの\n" +
        `「Cookie:」リクエストヘッダー（または ${RUN} login）から取得してください。`,
    );
  }
}

// ---------------------------------------------------------------- API 設定

function apiConfig(s: Settings, referer: string): ApiConfig {
  return {
    cookieHeader: serializeCookieHeader(s.jar),
    referer,
    onSetCookie: (setCookies) => {
      if (mergeSetCookieHeaders(s.jar, setCookies)) s.jarDirty = true;
    },
  };
}

// ---------------------------------------------------------------- Playwright 子プロセス

interface BrowserResult {
  ok: boolean;
  method?: string;
  alreadyLiked?: boolean;
  loggedIn?: boolean;
  user?: { nickname?: string; urlname?: string } | null;
  cookies?: string;
  error?: string;
}

/** 埋め込み済みの Node 向けフォールバックバンドルを遅延ロードする（無ければ null） */
let embeddedFallbackCache: string | null | undefined;
async function loadEmbeddedFallback(): Promise<string | null> {
  if (embeddedFallbackCache !== undefined) return embeddedFallbackCache;
  try {
    const m = (await import("./embedded-fallback.ts")) as {
      BROWSER_FALLBACK_JS?: string;
    };
    embeddedFallbackCache = m.BROWSER_FALLBACK_JS ?? null;
  } catch {
    // dev 環境など、ビルド成果物がまだ無い場合。src/browser-fallback.ts を直接使うため問題ない
    embeddedFallbackCache = null;
  }
  return embeddedFallbackCache;
}

/**
 * node で起動すべきフォールバックスクリプトのパスを解決する。
 * - dev  : src/browser-fallback.ts を直接 node で実行（type stripping される）
 * - 配布バイナリ: 埋め込みバンドルを ~/.note-liker/browser-fallback.cjs に展開して使う
 */
async function resolveFallbackScript(): Promise<string> {
  const devScript = resolve(DATA_DIR, "src", "browser-fallback.ts");
  if (existsSync(devScript)) return devScript;

  const bundle = await loadEmbeddedFallback();
  if (!bundle) {
    throw new Error(
      "ブラウザフォールバック用スクリプトが見つかりません。" +
        "リポジトリのルートで実行するか、bun run build で再ビルドしてください。",
    );
  }
  mkdirSync(FALLBACK_CACHE_DIR, { recursive: true });
  let current = "";
  try {
    current = readFileSync(FALLBACK_CACHE_FILE, "utf8");
  } catch {
    // まだ無い
  }
  if (current !== bundle) {
    writeFileSync(FALLBACK_CACHE_FILE, bundle, "utf8");
  }
  return FALLBACK_CACHE_FILE;
}

async function runBrowserFallback(
  s: Settings,
  payload: Record<string, unknown>,
): Promise<BrowserResult | null> {
  if (!s.useBrowser) {
    warn("--no-browser が指定されているためブラウザフォールバックをスキップします");
    return null;
  }
  let browserScript: string;
  try {
    browserScript = await resolveFallbackScript();
  } catch (e) {
    error((e as Error).message);
    return null;
  }
  const nodeBin = process.env.NODE_BIN ?? "node";
  info("Playwright フォールバックを起動します（Node 子プロセス）...");
  const res = spawnSync(
    nodeBin,
    [browserScript],
    {
      cwd: DATA_DIR,
      input: JSON.stringify(payload),
      encoding: "utf8",
      stdio: ["pipe", "pipe", "inherit"],
      timeout: 20 * 60 * 1000, // login 等の長時間実行を考慮した余裕のある上限
    },
  );

  if (res.error) {
    if ((res.error as NodeJS.ErrnoException).code === "ENOENT") {
      error(
        "Node.js が見つかりません（node コマンドが PATH にありません）。\n" +
          "  ブラウザフォールバック / login コマンドには Node.js 18+ が必要です。\n" +
          "  https://nodejs.org からインストールするか、--no-browser を使ってください。\n" +
          "  （API直叩きだけなら Node 無しでも動作します。cookie は手動で .env に設定）",
      );
    } else {
      error(`Node 子プロセスを起動できませんでした: ${res.error.message}`);
    }
    return null;
  }
  const stdout = (res.stdout ?? "").trim();
  if (!stdout) {
    error(`ブラウザフォールバックが失敗しました（exit=${res.status}）`);
    return null;
  }
  try {
    return JSON.parse(stdout) as BrowserResult;
  } catch {
    error(`ブラウザフォールバックの出力をパースできませんでした: ${stdout.slice(0, 200)}`);
    return null;
  }
}

/** 子プロセスの共通 payload */
function browserPayload(s: Settings, extra: Record<string, unknown>): Record<string, unknown> {
  return {
    profileDir: s.profileDir,
    headless: s.headless,
    channel: s.channel,
    cookies: s.jar.size > 0 ? serializeCookieHeader(s.jar) : undefined,
    ...extra,
  };
}

// ---------------------------------------------------------------- コマンド: like

async function cmdLike(args: CliArgs): Promise<void> {
  if (!args.url) {
    die(`使い方: ${RUN} like <note記事URL>`);
  }
  const { key, url } = parseNoteKey(args.url);
  const s = loadSettings(args.flags, args.flagValues);
  requireCookiesOrDie(s);

  // --- 0) 記事情報（Referer とブラウザ用URLに使う正規URLを先に確定させる） ---
  const probeCfg = apiConfig(s, url ?? "https://note.com/");
  const detail = await getNoteDetail(probeCfg, key);
  if (detail.status === 404) {
    die("記事が見つかりません（404）。URLを確認してください。");
  }
  const note = detail.note;
  const urlname = typeof note?.user?.urlname === "string" ? note.user.urlname : undefined;
  const canonicalUrl =
    url ?? (urlname ? `https://note.com/${urlname}/n/${key}` : null);
  if (!canonicalUrl) {
    die(
      "key だけではブラウザ用の記事URLを構成できませんでした。" +
        "フルURL（https://note.com/<urlname>/n/<key>）を指定してください。",
    );
  }
  info(`対象: ${canonicalUrl} (key: ${key})`);

  // --- 1) ログイン確認 ---
  const cfg = apiConfig(s, canonicalUrl);
  const login = await getCurrentUser(cfg);
  if (login.status === 200) {
    info(`APIログイン確認: ${login.user?.nickname ?? login.user?.urlname ?? "OK"}`);
  } else {
    warn(
      `API でログイン確認できませんでした (status=${login.status})。` +
        "cookie の期限切れの可能性があります。",
    );
  }

  // --- 2) 記事の事前チェック ---
  if (note?.is_my_note) {
    die("自分自身の記事にはスキを付けられません。");
  }
  if (note?.is_liked === true) {
    ok(`すでにスキ済みです: ${note.name ?? key}`);
    persistCookies(s, serializeCookieHeader(s.jar), "実行終了時");
    return;
  }

  // --- 3) API 直接実行 ---
  if (login.status === 200 && !s.forceBrowser) {
    const like = await likeNote(cfg, key);
    if (like.status === 201 || like.status === 200) {
      ok(`スキを付けました（API直叩き）: ${note?.name ?? key}`);
      persistCookies(s, serializeCookieHeader(s.jar), "API 成功後");
      return;
    }
    if (like.status === 429) {
      persistCookies(s, serializeCookieHeader(s.jar), "実行終了時");
      die(
        "レート制限（429）に達しました。しばらく（数分〜）待ってから再実行してください。\n" +
          "  " + (like.message ?? ""),
      );
    }
    warn(`API でスキできませんでした (status=${like.status}) ${like.message ?? ""}`);
  }

  // --- 4) ブラウザフォールバック ---
  const result = await runBrowserFallback(
    s,
    browserPayload(s, { cmd: "like", url: canonicalUrl, key }),
  );
  if (result?.cookies) {
    const fresh = parseCookieHeader(result.cookies);
    s.jar.clear();
    for (const [k, v] of fresh) s.jar.set(k, v);
    s.jarDirty = true; // ブラウザ側の状態で .env を更新する
  }
  if (result?.ok) {
    const via =
      result.method === "ui-button"
        ? "ブラウザでスキボタンをクリック"
        : "ブラウザのページ内からAPIを直接実行";
    ok(
      result.alreadyLiked
        ? `すでにスキ済みでした（${via}で確認）: ${note?.name ?? key}`
        : `スキを付けました（${via}）: ${note?.name ?? key}`,
    );
    persistCookies(s, serializeCookieHeader(s.jar), "ブラウザ実行後");
    return;
  }

  persistCookies(s, serializeCookieHeader(s.jar), "実行終了時");
  const reason =
    result?.error ??
    (result === null ? "ブラウザフォールバックを実行できませんでした" : "原因不明");
  die(`スキに失敗しました: ${reason}`);
}

// ---------------------------------------------------------------- コマンド: status

async function cmdStatus(args: CliArgs): Promise<void> {
  const s = loadSettings(args.flags, args.flagValues);
  info(`env: ${ENV_PATH}`);
  info(
    `cookie: ${s.jar.size}個` +
      (s.jar.has("_note_session_v5") ? "（_note_session_v5 あり）" : "（_note_session_v5 なし！）"),
  );

  let urlname: string | undefined;
  if (s.jar.size > 0) {
    const cfg = apiConfig(s, "https://note.com/");
    const login = await getCurrentUser(cfg);
    if (login.status === 200) {
      const u = login.user;
      urlname = typeof u?.urlname === "string" ? u.urlname : undefined;
      ok(`APIログイン: しています（${u?.nickname ?? urlname ?? "nickname不明"}）`);
    } else {
      warn(`APIログイン: していません（status=${login.status}）`);
      if (login.status === 401) {
        warn("→ cookie の有効期限が切れています。`bun run login` で更新してください。");
      }
    }
  } else {
    warn("APIログイン: NOTE_COOKIES 未設定のため確認できません");
  }

  // ブラウザプロファイルの状態
  if (existsSync(s.profileDir)) {
    const r = await runBrowserFallback(s, browserPayload(s, { cmd: "check" }));
    if (r?.loggedIn) {
      ok(`ブラウザプロファイル: ログイン維持中（${r.user?.nickname ?? "?"}）`);
    } else {
      warn("ブラウザプロファイル: 未ログイン");
    }
  } else {
    info("ブラウザプロファイル: まだ存在しません（フォールバック未使用）");
  }

  if (args.url) {
    const { key } = parseNoteKey(args.url);
    const cfg = apiConfig(s, `https://note.com/n/${key}`);
    const detail = await getNoteDetail(cfg, key);
    if (detail.note) {
      const n = detail.note;
      info(
        `記事: ${n.name ?? key} / type=${n.type ?? "?"} / スキ済み=${n.is_liked === true} / スキ数=${n.like_count ?? "?"}`,
      );
    } else {
      warn(`記事詳細を取得できませんでした (status=${detail.status})`);
    }
  }
}

// ---------------------------------------------------------------- コマンド: login

async function cmdLogin(args: CliArgs): Promise<void> {
  const s = loadSettings(new Set(args.flags), args.flagValues); // login は常に headed
  info("ブラウザを開きます。ログインすると cookie を .env に保存します...");
  if (!existsSync(s.profileDir)) mkdirSync(s.profileDir, { recursive: true });
  const result = await runBrowserFallback(s, {
    ...browserPayload(s, { cmd: "login" }),
    headless: false,
    timeoutSec: 900,
  });
  if (!result) die("ブラウザを起動できませんでした");
  if (result.cookies) {
    const fresh = parseCookieHeader(result.cookies);
    s.jar.clear();
    for (const [k, v] of fresh) s.jar.set(k, v);
    s.jarDirty = true; // 取得した cookie で .env を必ず更新する
  }
  if (result.ok) {
    ok(`ログイン済みを確認: ${result.user?.nickname ?? result.user?.urlname ?? ""}`);
    persistCookies(s, serializeCookieHeader(s.jar), "login");
    ok(".env の cookie を更新しました。この cookie で API 直叩きが使えます。");
    return;
  }
  persistCookies(s, serializeCookieHeader(s.jar), "login（未完了）");
  die(result.error ?? "ログインを確認できませんでした");
}

// ---------------------------------------------------------------- コマンド: help

function cmdHelp(): void {
  console.log(`note-liker — note.com 記事へのスキ（いいね）自動化 CLI

使い方:
  ${RUN} like  <note記事URL>    記事にスキを付ける（1実行につき1記事）
  ${RUN} status [note記事URL]   ログイン状態・cookie・記事の状態を確認
  ${RUN} login                  ブラウザを開いてログイン → cookie を .env に保存

  ※ .env（と.browser-profile）は実行したフォルダのものを使います

主なオプション:
  --no-browser     APIが失敗してもブラウザフォールバックしない
  --force-browser  APIを試さず、最初からブラウザ経由でスキする
  --headed         ブラウザフォールバックを目に見える形で実行
  --channel=X      ブラウザチャネル指定（chromium / msedge / chrome）

初回セットアップ（どちらか）:
  (a) ログイン済みブラウザで note.com を開き、DevTools → Network タブの
      note.com 宛リクエストの「Cookie:」リクエストヘッダーをコピーして
      .env の NOTE_COOKIES= に貼り付ける
  (b) ${RUN} login  （ブラウザが開くのでログインするだけ。要 Node.js）`);
}

// ---------------------------------------------------------------- main

const args = parseArgs(Bun.argv.slice(2));

// 複数URL指定は受け付けない（同時いいねは1記事までという運用ルール）
if (args.cmd === "like" && Bun.argv.slice(3).filter((a) => !a.startsWith("--")).length > 1) {
  die("1回の実行でスキできるのは1記事までです。URLを1つだけ指定してください。");
}

try {
  switch (args.cmd) {
    case "like":
      await cmdLike(args);
      break;
    case "status":
      await cmdStatus(args);
      break;
    case "login":
      await cmdLogin(args);
      break;
    default:
      cmdHelp();
      if (args.cmd !== "help" && args.cmd !== "--help" && args.cmd !== "-h") {
        process.exitCode = 2;
      }
  }
} catch (e) {
  if (e instanceof ApiError) {
    die(e.message);
  }
  die(`予期しないエラー: ${(e as Error).message}`);
}
