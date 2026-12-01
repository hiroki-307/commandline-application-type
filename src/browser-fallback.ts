/**
 * Playwright フォールバック（Node.js で実行すること！）
 *
 * Bun ランタイムは Playwright の browser transport と非互換（起動がハングする）
 * ため、このファイルは親プロセス（Bun の cli.ts）から
 *   node src/browser-fallback.ts '<JSON payload via stdin>'
 * として子プロセス起動される。結果は stdout に 1 行 JSON、経過ログは stderr。
 *
 * 実機検証済みの重要事実（2026-12）:
 *  - note.com の /api 書込は AWS WAF で守られており、既定のヘッドレスブラウザは
 *    UA が HeadlessChrome になるため 403 で遮断される。
 *    → CDP の Emulation.setUserAgentOverride で UA / Client Hints を
 *      通常の Chrome に偽装してから操作する（検証済み: 偽装後は 201 が返る）。
 *  - スキ POST はボディ無し・Content-Type無し・X-Note-Client-Code無し。
 *  - UI クリック後は楽観的UI更新→失敗時ロールバックが起きるため、
 *    成否は DOM ではなく GET /api/v3/notes/{key} の is_liked（API）で判定する。
 */

import { readFileSync } from "node:fs";
import { chromium } from "playwright";
import type { BrowserContext, Page } from "playwright";

interface BaseFields {
  profileDir: string;
  /** .env の cookie ヘッダー文字列（プロファイルが未ログインのときだけ種として使う） */
  cookies?: string;
  channel?: string;
  headless?: boolean;
}

interface LikePayload extends BaseFields {
  cmd: "like";
  url: string;
  key: string;
}

interface LoginPayload extends BaseFields {
  cmd: "login";
  timeoutSec?: number;
}

interface CheckPayload extends BaseFields {
  cmd: "check";
}

type Payload = LikePayload | LoginPayload | CheckPayload;

interface Result {
  ok: boolean;
  method?: string;
  alreadyLiked?: boolean;
  loggedIn?: boolean;
  user?: { nickname?: string; urlname?: string } | null;
  cookies?: string;
  error?: string;
}

const NOTE_ORIGIN = "https://note.com";
const CHROME_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.8154.6 Safari/537.36";

function log(msg: string): void {
  process.stderr.write(`[browser] ${msg}\n`);
}

// ---------------------------------------------------------------- UA 偽装

/** ヘッドレス検出（UA=HeadlessChrome → AWS WAF 403）対策。
 *  CDP で UA と Client Hints を通常の Chrome に偽装したページを返す。 */
async function newMaskedPage(ctx: BrowserContext): Promise<Page> {
  const page = await ctx.newPage();
  try {
    const cdp = await ctx.newCDPSession(page);
    await cdp.send("Emulation.setUserAgentOverride", {
      userAgent: CHROME_UA,
      userAgentMetadata: {
        brands: [
          { brand: "Chromium", version: "159" },
          { brand: "Google Chrome", version: "159" },
          { brand: "Not/A)Brand", version: "8" },
        ],
        fullVersionList: [
          { brand: "Chromium", version: "159.0.8154.6" },
          { brand: "Google Chrome", version: "159.0.8154.6" },
          { brand: "Not/A)Brand", version: "8.0.0.0" },
        ],
        fullVersion: "159.0.8154.6",
        platform: "Windows",
        platformVersion: "15.0.0",
        architecture: "x86",
        model: "",
        mobile: false,
        bitness: "64",
        wow64: false,
      },
    });
    log("UA/Client Hints を通常 Chrome に偽装（headless検出対策）");
  } catch (e) {
    log(`UA偽装に失敗しました（続行）: ${(e as Error).message.split("\n")[0]}`);
  }
  return page;
}

// ---------------------------------------------------------------- cookie 変換

function parseCookieHeaderToPlaywright(header: string | undefined) {
  if (!header) return [];
  const out: Array<{
    name: string;
    value: string;
    domain: string;
    path: string;
    secure: boolean;
    httpOnly: boolean;
  }> = [];
  let s = header.trim();
  if (/^cookie\s*:/i.test(s)) s = s.replace(/^cookie\s*:/i, "").trim();
  for (const pair of s.split(";")) {
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (!name || !value) continue;
    out.push({ name, value, domain: ".note.com", path: "/", secure: true, httpOnly: false });
  }
  return out;
}

function serializeContextCookies(cookies: Array<{ name: string; value: string }>): string {
  // 同名の cookie は後勝ちで一意化
  const jar = new Map<string, string>();
  for (const c of cookies) jar.set(c.name, c.value);
  return Array.from(jar.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

// ---------------------------------------------------------------- ブラウザ起動・ログイン

type LaunchPersistentOptions = Parameters<typeof chromium.launchPersistentContext>[1];

async function launchContext(fields: BaseFields): Promise<BrowserContext> {
  const base: LaunchPersistentOptions = {
    headless: fields.headless ?? true,
    viewport: { width: 1280, height: 900 },
  };
  const channels: Array<string | undefined> = [];
  if (fields.channel) channels.push(fields.channel);
  if (!fields.channel || fields.channel === "chromium") channels.push(undefined);
  if (!channels.includes("msedge")) channels.push("msedge");
  if (!channels.includes("chrome")) channels.push("chrome");

  let lastErr: unknown = null;
  for (const ch of channels) {
    try {
      const opts: LaunchPersistentOptions = { ...base, ...(ch ? { channel: ch } : {}) };
      const ctx = await chromium.launchPersistentContext(fields.profileDir, opts);
      log(
        `ブラウザ起動: chromium${ch ? ` (channel: ${ch})` : ""} / profile: ${fields.profileDir}`,
      );
      return ctx;
    } catch (e) {
      lastErr = e;
      log(`起動失敗${ch ? ` (channel: ${ch})` : ""}: ${(e as Error).message.split("\n")[0]}`);
    }
  }
  throw lastErr ?? new Error("ブラウザを起動できませんでした");
}

interface LoginState {
  loggedIn: boolean;
  user: { nickname?: string; urlname?: string } | null;
}

async function checkLogin(ctx: BrowserContext): Promise<LoginState> {
  try {
    const res = await ctx.request.get(`${NOTE_ORIGIN}/api/v2/current_user`);
    if (res.status() === 200) {
      let user: { nickname?: string; urlname?: string } | null = null;
      try {
        const j = (await res.json()) as { data?: Record<string, unknown> };
        const d = j?.data;
        if (d && typeof d === "object") {
          user = {
            nickname: typeof d.nickname === "string" ? d.nickname : undefined,
            urlname: typeof d.urlname === "string" ? d.urlname : undefined,
          };
        }
      } catch {
        // JSON パース失敗は無視（ログインだけわかればよい）
      }
      return { loggedIn: true, user };
    }
    return { loggedIn: false, user: null };
  } catch {
    return { loggedIn: false, user: null };
  }
}

/** 未ログインのときだけ .env の cookie を種として投入する（生きたプロファイルを上書きしないため） */
async function ensureLogin(ctx: BrowserContext, fields: BaseFields): Promise<LoginState> {
  let state = await checkLogin(ctx);
  if (!state.loggedIn && fields.cookies) {
    log("プロファイルが未ログインのため .env の cookie を投入します");
    const seeds = parseCookieHeaderToPlaywright(fields.cookies);
    if (seeds.length > 0) await ctx.addCookies(seeds);
    state = await checkLogin(ctx);
  }
  return state;
}

async function exportCookieHeader(ctx: BrowserContext): Promise<string> {
  const cookies = await ctx.cookies(NOTE_ORIGIN);
  return serializeContextCookies(cookies);
}

/** API（ブラウザのcookieを使う）で記事の is_liked を取得 */
async function fetchIsLiked(
  ctx: BrowserContext,
  key: string,
): Promise<{ is_liked?: boolean; like_count?: number } | null> {
  try {
    const res = await ctx.request.get(`${NOTE_ORIGIN}/api/v3/notes/${key}`);
    if (res.status() !== 200) return null;
    const j = (await res.json()) as { data?: { is_liked?: boolean; like_count?: number } };
    return { is_liked: j?.data?.is_liked, like_count: j?.data?.like_count };
  } catch {
    return null;
  }
}

/** ページ内のスキボタンの状態を読む（ロケーター再解決のタイムアウト問題を避けるため evaluate で） */
async function readLikeButtonState(page: Page): Promise<{ count: number; pressed: string | null }> {
  return page.evaluate(() => {
    const btns = Array.from(
      document.querySelectorAll('button:has(svg[aria-label="スキ"])'),
    ) as HTMLElement[];
    const visible = btns.find((b) => b.getClientRects().length > 0) ?? btns[0];
    return {
      count: btns.length,
      pressed: visible?.getAttribute("aria-pressed") ?? null,
    };
  });
}

// ---------- like ----------

async function cmdLike(payload: LikePayload): Promise<Result> {
  const ctx = await launchContext(payload);
  let method = "";
  let alreadyLiked = false;
  let liked = false;
  let error: string | undefined;

  try {
    const login = await ensureLogin(ctx, payload);
    if (!login.loggedIn) {
      return {
        ok: false,
        loggedIn: false,
        error:
          "ブラウザプロファイルでもログインできませんでした。cookie の有効期限が切れています。" +
          "login コマンドでブラウザから再ログインし、.env の cookie を更新してください。",
        cookies: await exportCookieHeader(ctx),
      };
    }
    log(`ログイン中: ${login.user?.nickname ?? login.user?.urlname ?? "?"}`);

    const page = await newMaskedPage(ctx);
    await page.goto(payload.url, { waitUntil: "domcontentloaded", timeout: 60_000 });

    // --- 事前確認: API の is_liked（権威。二重スキ防止） ---
    const pre = await fetchIsLiked(ctx, payload.key);
    if (pre?.is_liked === true) {
      alreadyLiked = true;
      liked = true;
      method = "pre-check";
      log("すでにスキ済みでした（API確認）");
    }

    // --- Layer 1: 実際の「スキ」ボタンをクリック ---
    if (!liked) {
      try {
        await page.waitForSelector('button:has(svg[aria-label="スキ"])', {
          state: "visible",
          timeout: 20_000,
        });
        // ハイドレーション後の再描画が落ち着くのを少しだけ待つ
        await page.waitForTimeout(2000);
        const btn = page.locator('button:has(svg[aria-label="スキ"]):visible').first();
        await btn.click({ timeout: 10_000 });
        log("スキボタンをクリックしました。結果を待ちます...");
        method = "ui-button";

        // クリック後は楽観的UI更新→成否が確定するのをAPIで待つ
        // （DOMは一時的に消えたりロールバックしたりするため判定に使わない）
        for (let i = 0; i < 6 && !liked; i++) {
          await page.waitForTimeout(2000);
          const st = await fetchIsLiked(ctx, payload.key);
          log(`  ${i + 1}/6: is_liked=${String(st?.is_liked)} like_count=${st?.like_count ?? "?"}`);
          if (st?.is_liked === true) liked = true;
        }
        if (!liked) {
          const uiState = await readLikeButtonState(page).catch(() => null);
          log(`クリック後にスキが確定しませんでした（UI: pressed=${uiState?.pressed}）`);
        }
      } catch (e) {
        log(`スキボタンをクリックできません: ${(e as Error).message.split("\n")[0]}`);
      }
    }

    // --- Layer 2: 記事ページ内から API を直接 fetch（実機キャプチャと同一形式） ---
    if (!liked) {
      try {
        const res = await page.evaluate(async (key: string) => {
          try {
            const r = await fetch(`/api/v3/notes/${key}/likes`, {
              method: "POST",
              headers: { "X-Requested-With": "XMLHttpRequest" },
              credentials: "same-origin",
            });
            let body = "";
            try {
              body = await r.text();
            } catch {
              // 本文なし
            }
            return { status: r.status, body: body.slice(0, 200) };
          } catch (err) {
            return { status: 0, body: String(err) };
          }
        }, payload.key);
        log(`ページ内 fetch: status=${res.status}`);
        if (res.status === 201 || res.status === 200) {
          liked = true;
          method = "in-page-fetch";
          // 念のためAPIでも確認
          await page.waitForTimeout(2000);
          const st = await fetchIsLiked(ctx, payload.key);
          if (st?.is_liked === true) log(`検証: is_liked=true`);
        } else {
          error = `ページ内 fetch が失敗しました (status=${res.status}) ${res.body}`;
        }
      } catch (e) {
        error = `ページ内 fetch で例外: ${(e as Error).message}`;
      }
    }

    if (!liked && !error) {
      error = "スキを付けることができませんでした（原因不明）";
    }

    return {
      ok: liked,
      method: method || undefined,
      alreadyLiked,
      loggedIn: true,
      user: login.user,
      cookies: await exportCookieHeader(ctx),
      error: liked ? undefined : error,
    };
  } finally {
    await ctx.close().catch(() => {});
  }
}

// ---------- login（cookie 取得・更新用） ----------

async function cmdLogin(payload: LoginPayload): Promise<Result> {
  const timeoutSec = payload.timeoutSec ?? 900;
  const ctx = await launchContext({ ...payload, headless: false });
  try {
    let login = await ensureLogin(ctx, payload);
    if (login.loggedIn) {
      log(`すでにログインしています: ${login.user?.nickname ?? "?"}`);
      return {
        ok: true,
        loggedIn: true,
        user: login.user,
        cookies: await exportCookieHeader(ctx),
      };
    }

    log("ブラウザを開きました。note にログインしてください（待ちます）...");
    const page = await newMaskedPage(ctx);
    await page.goto(`${NOTE_ORIGIN}/login`, { waitUntil: "domcontentloaded", timeout: 60_000 });

    const startedAt = Date.now();
    while (Date.now() - startedAt < timeoutSec * 1000) {
      await page.waitForTimeout(3000);
      login = await checkLogin(ctx);
      if (login.loggedIn) {
        log(`ログインを確認しました: ${login.user?.nickname ?? "?"}`);
        return {
          ok: true,
          loggedIn: true,
          user: login.user,
          cookies: await exportCookieHeader(ctx),
        };
      }
    }
    return {
      ok: false,
      loggedIn: false,
      error: `${timeoutSec}秒以内にログインを確認できませんでした`,
      cookies: await exportCookieHeader(ctx),
    };
  } finally {
    await ctx.close().catch(() => {});
  }
}

// ---------- check ----------

async function cmdCheck(payload: CheckPayload): Promise<Result> {
  const ctx = await launchContext({ ...payload, headless: payload.headless ?? true });
  try {
    const login = await ensureLogin(ctx, payload);
    return {
      ok: true,
      loggedIn: login.loggedIn,
      user: login.user,
      cookies: await exportCookieHeader(ctx),
    };
  } finally {
    await ctx.close().catch(() => {});
  }
}

// ---------- main ----------
// payload は親プロセスから stdin で受け取る（Windows の argv クォート問題を回避）

async function main(): Promise<void> {
  let payloadArg = "";
  try {
    payloadArg = readFileSync(0, "utf8");
  } catch {
    payloadArg = "";
  }

  if (!payloadArg.trim()) {
    process.stderr.write("usage: node browser-fallback  (payload via stdin)\n");
    process.exit(2);
  }
  const payload = JSON.parse(payloadArg) as Payload;

  let result: Result;
  if (payload.cmd === "like") result = await cmdLike(payload);
  else if (payload.cmd === "login") result = await cmdLogin(payload);
  else if (payload.cmd === "check") result = await cmdCheck(payload);
  else {
    // 判別不能な入力への防御（型はこの時点で never に絞られている）
    const cmd = (payload as { cmd?: string } | null)?.cmd;
    process.stderr.write(`unknown cmd: ${cmd}\n`);
    process.exit(2);
  }

  // 結果は stdout に 1 行 JSON（親プロセスが .env へ反映する）
  process.stdout.write(JSON.stringify(result) + "\n");
}

main().catch((e: unknown) => {
  process.stderr.write(`[browser] 致命的エラー: ${(e as Error)?.message ?? String(e)}\n`);
  process.exit(1);
});
