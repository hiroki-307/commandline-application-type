/**
 * note.com 非公式 API クライアント（Bun の fetch で直接たたく）。
 *
 * 確認済みエンドポイント（2026-12 実機検証）:
 *   GET  /api/v2/current_user          ログイン確認（401 で未ログイン）
 *   GET  /api/v3/notes/{key}            記事詳細（is_liked / is_my_note など）
 *   POST /api/v3/notes/{key}/likes     スキを付ける（201 で成功）
 *   DELETE /api/v3/notes/{key}/likes   スキを取り消す
 *
 * ⚠️ スキ POST の実機検証済み仕様（2026-12-02、本物のリクエストをキャプチャ）:
 *   - リクエストボディは「無し」（Content-Length: 0）
 *   - Content-Type ヘッダーも「無し」（付けると 422 になる）
 *   - X-Note-Client-Code も「無し」（コメントAPIとは違い不要）
 *   - X-Requested-With: XMLHttpRequest と Referer(記事URL) は付ける
 */

export interface ApiConfig {
  /** Cookie ヘッダー文字列（jar をシリアライズしたもの） */
  cookieHeader: string;
  /** Referer にする記事URL（あれば） */
  referer?: string;
  /** レスポンスの Set-Cookie を受け取るコールバック（セッション維持の要） */
  onSetCookie?: (setCookies: string[]) => void;
}

export interface ApiResponse<T = unknown> {
  status: number;
  ok: boolean;
  json: T | null;
  setCookies: string[];
}

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36";

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

async function apiRequest<T = unknown>(
  method: "GET" | "POST" | "DELETE",
  path: string,
  cfg: ApiConfig,
): Promise<ApiResponse<T>> {
  const headers: Record<string, string> = {
    "User-Agent": UA,
    Accept: "application/json, text/plain, */*",
    "Accept-Language": "ja,en;q=0.9",
    Cookie: cfg.cookieHeader,
    "X-Requested-With": "XMLHttpRequest",
  };
  if (cfg.referer) headers["Referer"] = cfg.referer;

  let res: Response;
  try {
    res = await fetch(`https://note.com${path}`, {
      method,
      headers,
      // スキAPIはボディ無し・Content-Type無しで送る（付ける事は無いので全メソッド共通でOK）
      redirect: "manual",
      signal: AbortSignal.timeout(30_000),
    });
  } catch (e) {
    throw new ApiError(0, `ネットワークエラー: ${(e as Error).message}`);
  }

  const setCookies = res.headers.getSetCookie?.() ?? [];
  if (setCookies.length > 0) cfg.onSetCookie?.(setCookies);

  let json: unknown = null;
  try {
    const text = await res.text();
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = text;
      }
    }
  } catch {
    // body 読み取り失敗は無視（ステータスだけでも判定可能）
  }

  return { status: res.status, ok: res.ok, json: json as T, setCookies };
}

export interface CurrentUser {
  id?: number;
  nickname?: string;
  urlname?: string;
  [k: string]: unknown;
}

/** ログイン確認。401 なら未ログイン。 */
export async function getCurrentUser(cfg: ApiConfig): Promise<{ status: number; user: CurrentUser | null }> {
  const res = await apiRequest<{ data?: unknown }>("GET", "/api/v2/current_user", cfg);
  const user =
    res.status === 200 && res.json && typeof res.json === "object" && "data" in res.json
      ? (res.json.data as CurrentUser)
      : null;
  return { status: res.status, user };
}

export interface NoteDetail {
  key: string;
  name?: string;
  type?: string;
  status?: string;
  price?: number;
  can_read?: boolean;
  is_liked?: boolean;
  is_my_note?: boolean;
  is_purchased?: boolean;
  is_limited?: boolean;
  like_count?: number;
  publish_at?: string;
  user?: { nickname?: string; urlname?: string };
  [k: string]: unknown;
}

/** 記事詳細取得。Cookie 付きで呼ぶと is_liked が自分視点になる。 */
export async function getNoteDetail(cfg: ApiConfig, key: string): Promise<{ status: number; note: NoteDetail | null }> {
  const res = await apiRequest<{ data?: unknown }>("GET", `/api/v3/notes/${encodeURIComponent(key)}`, cfg);
  const note =
    res.ok && res.json && typeof res.json === "object" && "data" in res.json
      ? (res.json.data as NoteDetail)
      : null;
  return { status: res.status, note };
}

export interface LikeResult {
  status: number;
  ok: boolean;
  message?: string;
}

/** エラーレスポンスから人間可読メッセージを取り出す */
function extractMessage(res: ApiResponse<unknown>): string | undefined {
  const j = res.json;
  if (!res.ok && j && typeof j === "object") {
    const o = j as Record<string, unknown>;
    if (typeof o.error === "string") return o.error;
    if (o.error && typeof o.error === "object" && "message" in o.error)
      return String((o.error as Record<string, unknown>).message);
    if (typeof o.data === "string") return o.data;
  }
  if (typeof j === "string") return j.slice(0, 120);
  return undefined;
}

/** スキを付ける。成功は 201。 */
export async function likeNote(cfg: ApiConfig, key: string): Promise<LikeResult> {
  const res = await apiRequest(
    "POST",
    `/api/v3/notes/${encodeURIComponent(key)}/likes`,
    cfg,
  );
  return { status: res.status, ok: res.ok, message: extractMessage(res) };
}

/** スキを取り消す。 */
export async function unlikeNote(cfg: ApiConfig, key: string): Promise<LikeResult> {
  const res = await apiRequest(
    "DELETE",
    `/api/v3/notes/${encodeURIComponent(key)}/likes`,
    cfg,
  );
  return { status: res.status, ok: res.ok, message: extractMessage(res) };
}
