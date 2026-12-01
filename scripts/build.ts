/**
 * note-liker の配布用バイナリをビルドするスクリプト。
 *
 *   bun run build
 *
 * 手順:
 *   1. src/browser-fallback.ts を Node 向け単一バンドル（playwright 同梱）に変換
 *   2. そのバンドルを文字列として src/embedded-fallback.ts に書き出す
 *      （cli.ts が実行時に取り出して ~/.note-liker/ へ展開し、node で起動する）
 *   3. bun build --compile でセルフ完結バイナリを3ターゲット生成
 *      - Windows x64
 *      - macOS arm64 (Apple Silicon)
 *      - macOS x64   (Intel)
 */

import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const DIST = resolve(ROOT, "dist");

// ---------------------------------------------------------------- 1) Node バンドル

console.log("[1/3] browser-fallback.ts を Node 向けバンドルに変換します...");
const build = await Bun.build({
  entrypoints: [resolve(ROOT, "src/browser-fallback.ts")],
  target: "node",
  format: "cjs", // node <file>.cjs として直接実行するため CJS に固定
  minify: true,
  external: [], // playwright も含めて全部バンドルする
});

if (!build.success) {
  console.error("バンドルに失敗しました:");
  for (const log of build.logs) console.error(" ", log);
  process.exit(1);
}

const bundleArtifact = build.outputs.find((o) => o.kind === "entry-point");
if (!bundleArtifact) {
  console.error("エントリポイントの出力が見つかりません");
  process.exit(1);
}
const bundleJs = await bundleArtifact.text();

// 動作確認用に dist にも書き出しておく（node dist/browser-fallback.cjs で単体テスト可）
mkdirSync(DIST, { recursive: true });
await Bun.write(resolve(DIST, "browser-fallback.cjs"), bundleJs);
console.log(
  `      OK (${(bundleJs.length / 1024 / 1024).toFixed(2)} MB) -> dist/browser-fallback.cjs`,
);

// ---------------------------------------------------------------- 2) 埋め込みモジュール生成

console.log("[2/3] src/embedded-fallback.ts を生成します...");
writeFileSync(
  resolve(ROOT, "src/embedded-fallback.ts"),
  "/***** 自動生成ファイル（scripts/build.ts が出力します）。直接編集しないこと。 *****/\n" +
    "/***** exe に埋め込む Node 向け browser-fallback バンドル。                       *****/\n" +
    `export const BROWSER_FALLBACK_JS = ${JSON.stringify(bundleJs)};\n`,
  "utf8",
);
console.log("      OK");

// ---------------------------------------------------------------- 3) ターゲット別コンパイル

const TARGETS: Array<{ target: string; outfile: string }> = [
  { target: "bun-windows-x64", outfile: "note-liker-windows-x64.exe" },
  { target: "bun-darwin-arm64", outfile: "note-liker-darwin-arm64" },
  { target: "bun-darwin-x64", outfile: "note-liker-darwin-x64" },
];

console.log("[3/3] 配布バイナリをコンパイルします...");
rmSync(DIST, { recursive: true, force: true });
mkdirSync(DIST, { recursive: true });
// 動作確認用バンドルは dist を掃除した後にもう一度置く
await Bun.write(resolve(DIST, "browser-fallback.cjs"), bundleJs);

const sums: string[] = [];
for (const t of TARGETS) {
  const out = resolve(DIST, t.outfile);
  process.stdout.write(`      ${t.outfile} ... `);
  const res = spawnSync(
    process.execPath,
    [
      "build",
      "--compile",
      "--target",
      t.target,
      "--outfile",
      out,
      resolve(ROOT, "src/cli.ts"),
    ],
    { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" },
  );
  if (res.status !== 0) {
    console.error("失敗");
    console.error(res.stderr ?? res.stdout);
    process.exit(1);
  }
  const sizeMB = (statSync(out).size / 1024 / 1024).toFixed(1);
  const hash = new Bun.CryptoHasher("sha256");
  hash.update(await Bun.file(out).arrayBuffer());
  sums.push(`${hash.digest("hex")}  ${t.outfile}`);
  console.log(`OK (${sizeMB} MB)`);
}

await Bun.write(resolve(DIST, "SHA256SUMS.txt"), sums.join("\n") + "\n");
console.log("\n完了。成果物は dist/ にあります:");
for (const t of TARGETS) console.log(`  dist/${t.outfile}`);
console.log("  dist/browser-fallback.cjs  (Node単体テスト用)");
console.log("  dist/SHA256SUMS.txt");
