/** ログ出力ヘルパー（PowerShell / Windows Terminal でも読めるよう ANSI カラー付き） */

const isTTY = process.stdout.isTTY ?? false;

function withColor(code: string, msg: string): string {
  return isTTY ? `\x1b[${code}m${msg}\x1b[0m` : msg;
}

export function info(msg: string): void {
  console.log(withColor("36", "[info] ") + msg);
}

export function ok(msg: string): void {
  console.log(withColor("32", "[ok]   ") + msg);
}

export function warn(msg: string): void {
  console.log(withColor("33", "[warn] ") + msg);
}

export function error(msg: string): void {
  console.error(withColor("31", "[err]  ") + msg);
}

export function die(msg: string, code = 1): never {
  error(msg);
  process.exit(code);
}

/** 秒単位で待つ（ジッター付き） */
export function sleep(sec: number): Promise<void> {
  return new Promise((r) => setTimeout(r, sec * 1000));
}
