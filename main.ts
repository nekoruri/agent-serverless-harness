import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "./harness.ts";
import type { Model, Step, Tool } from "./harness.ts";

const question = "購入して12日です。返金できますか。";

const docs: Record<string, string> = {
  "refund.txt": "返金は、購入から30日以内に受け付けます。",
  "shipping.txt": "送料は全国一律です。",
};

const dir = mkdtempSync(join(tmpdir(), "harness-"));
const logPath = join(dir, "log.jsonl");
const ticketPath = join(dir, "ticket.jsonl");

// book-region tools
const tools: Record<string, Tool> = {
  async search_docs({ query }) {
    return Object.entries(docs)
      .filter(([, text]) => text.includes(String(query)))
      .map(([name, text]) => `${name}: ${text}`)
      .join("\n");
  },
  async run_code({ code }) {
    const node = process.execPath;
    const output = execFileSync(node, ["-e", String(code)], {
      encoding: "utf8",
    });
    return output.trim();
  },
  async write_ticket({ reply }) {
    appendFileSync(ticketPath, JSON.stringify({ reply }) + "\n");
    return "written";
  },
};
// book-endregion tools

const script: Step[] = [
  { tool: "search_docs", args: { query: "返金" } },
  { tool: "run_code", args: { code: "console.log(30 - 12)" } },
  {
    tool: "write_ticket",
    args: { reply: "返金できます。期限まで、あと18日あります。" },
  },
  { text: "返信案をチケットへ書き戻しました。" },
];

// 何手目かを、モデルの側では覚えない。実物のモデルも、呼び出しのたびに、
// 渡された履歴だけから次のアクションを決める。
const model: Model = {
  async next(messages) {
    const results = messages.filter((message) => message.role === "tool");
    return script[results.length];
  },
};

function log(event: unknown): void {
  const line = JSON.stringify(event);
  appendFileSync(logPath, line + "\n");
  console.log(line);
}

console.log(question);
const answer = await run(question, model, tools, log);
console.log(answer);
console.log(`記録とチケットは、${dir} にあります。`);
