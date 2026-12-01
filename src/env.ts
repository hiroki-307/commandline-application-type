/**
 * .env ファイルの読み書き。
 *
 * - 読み込み: KEY=VALUE をパース（# コメント行、前後のダブル/シングルクォート対応）
 * - 更新: 指定キーだけ値を置き換え、それ以外の行（コメント含む）はそのまま保持する
 *
 * ツールが取得した cookie を書き戻してセッションを維持するため、
 * この書き戻し処理が「永続ログイン」の核になる。
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";

export interface EnvStore {
  path: string;
  values: Map<string, string>;
  /** ファイルが存在しなかったかどうか */
  existed: boolean;
}

function stripQuotes(v: string): string {
  const t = v.trim();
  if (
    (t.startsWith('"') && t.endsWith('"') && t.length >= 2) ||
    (t.startsWith("'") && t.endsWith("'") && t.length >= 2)
  ) {
    return t.slice(1, -1);
  }
  return t;
}

export function readEnv(path: string): EnvStore {
  const values = new Map<string, string>();
  let existed = false;
  if (existsSync(path)) {
    existed = true;
    const lines = readFileSync(path, "utf8").split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      const value = stripQuotes(trimmed.slice(eq + 1));
      if (!values.has(key)) values.set(key, value);
    }
  }
  return { path, values, existed };
}

/** .env 内の指定キーの値を置き換える（キーが無ければ末尾に追記）。他の行は保持する */
export function updateEnvValues(path: string, updates: Record<string, string>): void {
  let lines: string[] = [];
  if (existsSync(path)) {
    lines = readFileSync(path, "utf8").split(/\r?\n/);
  }

  const pending = new Map(Object.entries(updates));

  // 既存キーは行を置き換える
  lines = lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) return line;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) return line;
    const key = trimmed.slice(0, eq).trim();
    if (pending.has(key)) {
      const v = pending.get(key)!;
      pending.delete(key);
      return `${key}="${v}"`;
    }
    return line;
  });

  // 無かったキーは追記
  if (pending.size > 0) {
    if (lines.length > 0 && lines[lines.length - 1].trim() !== "") lines.push("");
    for (const [key, v] of pending) {
      lines.push(`${key}="${v}"`);
    }
  }

  // 末尾の連続空行を整える
  while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();

  writeFileSync(path, lines.join("\r\n") + "\r\n", "utf8");
}
