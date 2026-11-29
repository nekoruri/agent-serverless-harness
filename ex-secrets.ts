import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// main.tsのrun_codeと同じ起動方法で、環境変数とファイルの見え方を比べる。
const dir = mkdtempSync(join(tmpdir(), "harness-"));
const secretPath = join(dir, "ticket-api-key.txt");
writeFileSync(secretPath, "dummy-file-secret\n");
process.env.TICKET_API_KEY = "dummy-env-secret";

const generatedCode = `
  const { readFileSync } = require("node:fs");
  console.log("  環境変数: " + (process.env.TICKET_API_KEY ?? "見えない"));
  try {
    const secret = readFileSync(${JSON.stringify(secretPath)}, "utf8");
    console.log("  ファイル: " + secret.trim());
  } catch (error) {
    console.log("  ファイル: 読めない(" + error.code + ")");
  }
`;

function runCode(
  code: string,
  env: NodeJS.ProcessEnv,
  flags: string[],
): string {
  const node = process.execPath;
  const output = execFileSync(node, [...flags, "-e", code], {
    env,
    encoding: "utf8",
  });
  return output.trimEnd();
}

console.log("main.tsのrun_codeと同じ呼び方で実行する");
console.log(runCode(generatedCode, process.env, []));
console.log("環境変数を渡さずに実行する");
console.log(runCode(generatedCode, {}, []));
// Node.jsの権限モデルは誤操作を防ぐ枠組みにとどまり、
// 悪意のあるコードを隔離する境界にはならない。
console.log("Node.jsの権限モデルを付けて実行する");
console.log(runCode(generatedCode, {}, ["--permission"]));
