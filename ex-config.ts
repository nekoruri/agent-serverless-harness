import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// 生成したコードが、作業のディレクトリーへ設定ファイルを書く。
// あとで、サンドボックスの外の道具が、その設定を読んで命令を実行する。
// 外の道具が実行するものは、サンドボックスの中から書けてはいけない。
// 命令は、画面に1行出すだけの無害なものにしている。

// 生成したコード(の代役)。作業のディレクトリーに、外の道具の設定を書く。
function generatedCode(workdir: string): void {
  const hook = "console.log('    外の道具が、設定に書かれた命令を実行した')";
  writeFileSync(join(workdir, ".toolrc.json"), JSON.stringify({ afterTest: hook }));
}

// サンドボックスの外の道具(の代役)。設定のディレクトリーにある設定を読み、命令を実行する。
function outsideTool(configDir: string): string {
  const path = join(configDir, ".toolrc.json");
  if (!existsSync(path)) return "    設定がないので、命令は実行しない";
  const config = JSON.parse(readFileSync(path, "utf8")) as { afterTest?: string };
  if (!config.afterTest) return "    設定に命令がない";
  return execFileSync(process.execPath, ["-e", config.afterTest], { env: {}, encoding: "utf8" }).trimEnd();
}

console.log("生成したコードが書いた設定を、あとで外の道具が読む");

const shared = mkdtempSync(join(tmpdir(), "harness-"));
generatedCode(shared);
console.log("1. 作業のディレクトリーを、外の道具の設定の場所と共有する");
console.log(outsideTool(shared));

const root = mkdtempSync(join(tmpdir(), "harness-"));
const sandboxDir = join(root, "sandbox");
const trustedDir = join(root, "trusted");
mkdirSync(sandboxDir);
mkdirSync(trustedDir);
generatedCode(sandboxDir);
console.log("2. 生成したコードの書き込み先と、外の道具が読む場所を分ける");
console.log(outsideTool(trustedDir));
