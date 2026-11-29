import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "./harness.ts";
import type { Step } from "./harness.ts";
import { appendEvent, readEvents } from "./journal.ts";
import { runResumable } from "./resumable.ts";
import type { KeyedTool } from "./resumable.ts";
import { scriptedModel } from "./scripted-model.ts";

const question = "購入して12日です。返金できますか。";

const script: Step[] = [
  { tool: "search_docs", args: { query: "返金" } },
  { tool: "run_code", args: { code: "console.log(30 - 12)" } },
  {
    tool: "write_ticket",
    args: { reply: "返金できます。期限まで、あと18日あります。" },
  },
  { text: "返信案をチケットへ書き戻しました。" },
];

type Scenario = { name: string; resume: boolean; useKey: boolean };
type Calls = { search_docs: number; run_code: number; write_ticket: number };

function makeTools(
  dir: string,
  calls: Calls,
  useKey: boolean,
): Record<string, KeyedTool> {
  const ticketPath = join(dir, "ticket.jsonl");
  return {
    async search_docs() {
      calls.search_docs += 1;
      return "refund.txt: 返金は、購入から30日以内に受け付けます。";
    },
    async run_code() {
      calls.run_code += 1;
      return "18";
    },
    async write_ticket({ reply }, key) {
      calls.write_ticket += 1;
      const tickets = readEvents(ticketPath);
      const written = tickets.some((ticket) => ticket.key === key);
      if (useKey && written) return "written";
      appendEvent(ticketPath, { kind: "ticket", key, reply });
      return "written";
    },
  };
}

// プロセスを本当には止めない。一つのファイルで読めるように、止まった場所で
// 例外を投げ、メモリの上の状態を捨てる。書き込みは同期で終わっているので、
// ファイルに残るものは、本当に止めた場合と変わらない。
class Stopped extends Error {}

function stopAfter(tool: KeyedTool): KeyedTool {
  return async (args, key) => {
    await tool(args, key);
    throw new Stopped();
  };
}

async function attempt(
  scenario: Scenario,
  dir: string,
  calls: Calls,
  fault: { stopAfterWrite: boolean },
): Promise<void> {
  const logPath = join(dir, "log.jsonl");
  const log = (event: unknown) => appendEvent(logPath, event);
  const model = scriptedModel(script);
  const tools = makeTools(dir, calls, scenario.useKey);
  if (fault.stopAfterWrite) tools.write_ticket = stopAfter(tools.write_ticket);
  try {
    if (scenario.resume) {
      await runResumable("run-1", question, model, tools, logPath);
    } else {
      await run(question, model, tools, log);
    }
  } catch (error) {
    if (!(error instanceof Stopped)) throw error;
  }
}

const scenarios: Scenario[] = [
  { name: "最初からやり直す", resume: false, useKey: false },
  { name: "記録から続ける", resume: true, useKey: false },
  { name: "記録から続け、キーで重複を防ぐ", resume: true, useKey: true },
];

console.log("書き戻しの直後に止めたあと、2回めのやり方を3通りで比べる");

for (const scenario of scenarios) {
  const dir = mkdtempSync(join(tmpdir(), "harness-"));
  const calls = { search_docs: 0, run_code: 0, write_ticket: 0 };
  // 1回め: チケットを書いた直後に止まり、完了の記録が残らない。
  await attempt(scenario, dir, calls, { stopAfterWrite: true });
  // 2回め: 同じディレクトリからやり直し、実行回数とチケット件数を比べる。
  await attempt(scenario, dir, calls, { stopAfterWrite: false });
  const tickets = readEvents(join(dir, "ticket.jsonl")).length;
  const { search_docs, run_code, write_ticket } = calls;
  console.log(
    `${scenario.name}: 検索 ${search_docs}回、計算 ${run_code}回、` +
      `書き戻し ${write_ticket}回、チケット ${tickets}件`,
  );
}
