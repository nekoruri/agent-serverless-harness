import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "./harness.ts";
import type { Tool } from "./harness.ts";
import { appendEvent, readEvents } from "./journal.ts";
import { runResumable } from "./resumable.ts";
import { scriptedModel } from "./scripted-model.ts";

const question = "購入して12日です。返金できますか。";
const draft = "返金できます。期限まで、あと18日あります。";
// 実物のモデルが、同じ問いに前と違う文面を返す場合を再現する。
const redraft = draft + "送料はお客様のご負担です。";

type Scenario = { name: string; resume: boolean };

// 承認待ちではツール完了を記録せず止めるため、例外でループを抜ける。
// 再開時に runResumable はモデルへ聞き直さず、記録済みの決定を使う。
class Waiting extends Error {}
class Refused extends Error {}

function digestOf(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function makeTools(dir: string): Record<string, Tool> {
  return {
    async write_ticket({ reply }) {
      const digest = digestOf(String(reply));
      const approval = readEvents(join(dir, "approvals.jsonl")).at(-1);
      if (!approval) {
        const pending = { kind: "pending", digest, reply };
        appendEvent(join(dir, "pending.jsonl"), pending);
        throw new Waiting();
      }
      if (approval.digest !== digest) throw new Refused();
      appendEvent(join(dir, "ticket.jsonl"), { kind: "ticket", reply });
      return "written";
    },
  };
}

function approve(dir: string): void {
  const pending = readEvents(join(dir, "pending.jsonl")).at(-1);
  if (!pending) throw new Error("承認待ちがありません。");
  appendEvent(join(dir, "approvals.jsonl"), {
    kind: "approval",
    digest: pending.digest,
    approver: "reviewer",
  });
}

async function attempt(
  scenario: Scenario,
  dir: string,
  reply: string,
): Promise<string> {
  const logPath = join(dir, "log.jsonl");
  const log = (event: unknown) => appendEvent(logPath, event);
  const model = scriptedModel([
    { tool: "write_ticket", args: { reply } },
    { text: "返信案をチケットへ書き戻しました。" },
  ]);
  const tools = makeTools(dir);
  try {
    if (scenario.resume) {
      await runResumable("run-1", question, model, tools, logPath);
    } else {
      await run(question, model, tools, log);
    }
    return "書き戻した";
  } catch (error) {
    if (error instanceof Waiting) return "承認待ち";
    if (error instanceof Refused) return "拒否";
    throw error;
  }
}

const scenarios: Scenario[] = [
  { name: "最初からやり直す", resume: false },
  { name: "記録から続ける", resume: true },
];

console.log(`承認する返信案: ${draft}`);
console.log(`呼び直したモデルの返信案: ${redraft}`);

for (const scenario of scenarios) {
  const dir = mkdtempSync(join(tmpdir(), "harness-"));
  const before = await attempt(scenario, dir, draft);
  approve(dir);
  const after = await attempt(scenario, dir, redraft);
  const tickets = readEvents(join(dir, "ticket.jsonl"));
  const written = tickets.map((ticket) => ticket.reply).join("") || "なし";
  console.log(`${scenario.name}: 承認の前は「${before}」、あとは「${after}」`);
  console.log(`  チケット: ${written}`);
}
