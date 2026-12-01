/**
 * cookie 文字列（HTTP ヘッダー形式）のパース・マージ・シリアライズ。
 *
 * .env の NOTE_COOKIES には DevTools の Network タブにある
 * 「Cookie:」リクエストヘッダーの値をそのまま貼る想定:
 *   NOTE_COOKIES="_note_session_v5=xxxx; note_web_visitor_id=yyyy; ..."
 */

export type CookieJar = Map<string, string>;

/** Cookie ヘッダー文字列（先頭が "Cookie:" でも許容）を jar にパースする */
export function parseCookieHeader(header: string): CookieJar {
  const jar: CookieJar = new Map();
  let s = header.trim();
  if (/^cookie\s*:/i.test(s)) {
    s = s.replace(/^cookie\s*:/i, "").trim();
  }
  if (!s) return jar;
  for (const pair of s.split(";")) {
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (!name) continue;
    jar.set(name, value);
  }
  return jar;
}

/** jar を Cookie ヘッダー文字列に戻す */
export function serializeCookieHeader(jar: CookieJar): string {
  return Array.from(jar.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

/**
 * レスポンスの Set-Cookie ヘッダー群を jar に反映する。
 * - name=value; Expires=過去日 → cookie 削除（サーバが明示的に無効化したもの）
 * - それ以外 → 値を更新 or 新規追加
 *
 * 戻り値: jar に変更があったかどうか
 */
export function mergeSetCookieHeaders(jar: CookieJar, setCookies: string[]): boolean {
  let changed = false;
  const now = Date.now();
  for (const sc of setCookies) {
    if (!sc) continue;
    // 最初の name=value と以降の属性を分離
    const semi = sc.indexOf(";");
    const firstPair = semi === -1 ? sc : sc.slice(0, semi);
    const attrs = semi === -1 ? "" : sc.slice(semi + 1);
    const eq = firstPair.indexOf("=");
    if (eq <= 0) continue;
    const name = firstPair.slice(0, eq).trim();
    const value = firstPair.slice(eq + 1).trim();
    if (!name) continue;

    // Expires / Max-Age による削除判定
    let deleted = false;
    if (value === "") {
      deleted = true; // 空値での上書きは実質削除（note は note_gql_auth_token= のように消す）
    } else {
      const expiresMatch = attrs.match(/expires\s*=\s*([^;]+)/i);
      const maxAgeMatch = attrs.match(/max-age\s*=\s*(-?\d+)/i);
      if (maxAgeMatch) {
        const maxAge = parseInt(maxAgeMatch[1], 10);
        if (maxAge <= 0) deleted = true;
      } else if (expiresMatch) {
        const exp = Date.parse(expiresMatch[1].trim());
        if (!Number.isNaN(exp) && exp <= now) deleted = true;
      }
    }

    if (deleted) {
      if (jar.delete(name)) changed = true;
      continue;
    }

    const prev = jar.get(name);
    if (prev !== value) {
      jar.set(name, value);
      changed = true;
    }
  }
  return changed;
}

/** Playwright の cookie 配列 → Cookie ヘッダー文字列（.env 保存用） */
export function serializePlaywrightCookies(
  cookies: Array<{ name: string; value: string; domain?: string }>,
): string {
  // 同一名の cookie はドメメント違いで重複しうるので、note.com 関連を優先して一意化
  const jar: CookieJar = new Map();
  for (const c of cookies) {
    jar.set(c.name, c.value);
  }
  return serializeCookieHeader(jar);
}

/** Cookie ヘッダー文字列 → Playwright の addCookies() 形式 */
export function toPlaywrightCookies(
  header: string,
): Array<{ name: string; value: string; domain: string; path: string; secure: boolean; httpOnly: boolean }> {
  const jar = parseCookieHeader(header);
  const out: Array<{
    name: string;
    value: string;
    domain: string;
    path: string;
    secure: boolean;
    httpOnly: boolean;
  }> = [];
  for (const [name, value] of jar) {
    out.push({
      name,
      value,
      domain: ".note.com",
      path: "/",
      secure: true,
      // _note_session_v5 など HttpOnly の cookie もヘッダー文字列から渡されるので、
      // 送受信に支障しない形（httpOnly: false）で登録する。サーバから見れば同じ Cookie ヘッダー。
      httpOnly: false,
    });
  }
  return out;
}
