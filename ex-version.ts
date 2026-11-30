import { createHash } from "node:crypto";
import { run } from "./harness.ts";
import type { Message, Model, Step, Tool } from "./harness.ts";

// 記録の各行に、どの部品が答えたかを書く。最後に、その実行の部品表を1行で出す。
// モデルを別名(バージョンを含まない名前)で指定すると、記録から答えたバージョンを辿れない。
const HARNESS_VERSION = "0.2.0";
const question = "購入して12日です。返金できますか。";

// ツールの定義(名前と説明)のダイジェスト。説明を変えれば、ダイジェストも変わる。
const toolDefinitions = {
  search_docs: "資料を検索する",
  write_ticket: "返信案をチケットへ書き戻す",
};
const toolDigest =
  "sha256:" +
  createHash("sha256")
    .update(JSON.stringify(Object.entries(toolDefinitions).sort()))
    .digest("hex")
    .slice(0, 12);

const tools: Record<string, Tool> = {
  async search_docs() {
    return "refund.txt: 返金は、購入から30日以内に受け付けます。";
  },
  async write_ticket() {
    return "written";
  },
};

const script: Step[] = [
  { tool: "search_docs", args: { query: "返金" } },
  { tool: "write_ticket", args: { reply: "返金できます。" } },
  { text: "返信案をチケットへ書き戻しました。" },
];

// 提供者の側で、別名がどのバージョンを指すかが変わる場面を、台本で再現する。
// 応答には、実際に答えたバージョンが付く(付かない提供者もある)。
function providerModel(requested: string, aliasTarget: string) {
  let answered = "";
  const model: Model = {
    async next(messages: Message[]): Promise<Step> {
      answered = requested.endsWith("-latest") ? aliasTarget : requested;
      const done = messages.filter((m) => m.role === "tool").length;
      return script[done] ?? { text: "台本が尽きました。" };
    },
  };
  return { model, answered: () => answered };
}

async function once(label: string, requested: string, aliasTarget: string, recordAnswered: boolean) {
  const provider = providerModel(requested, aliasTarget);
  const lines: string[] = [];
  await run(question, provider.model, tools, (event) => {
    const record: Record<string, unknown> = {
      model: requested,
      tools: toolDigest,
      harness: HARNESS_VERSION,
    };
    if (recordAnswered) record.answered = provider.answered();
    lines.push(JSON.stringify({ ...record, kind: (event as { kind: string }).kind }));
  });
  console.log(`${label}`);
  console.log(`  記録の1行め: ${lines[0]}`);
  const answered = recordAnswered ? provider.answered() : "不明";
  console.log(`  部品表: model=${requested} answered=${answered} tools=${toolDigest} harness=${HARNESS_VERSION}`);
}

console.log("同じ問い合わせを、提供者が別名の行き先を変える前とあとで流す");
await once("1. 別名で指定し、指定した名前だけを記録する(変更の前)", "support-model-latest", "support-model-2026-09", false);
await once("2. 別名で指定し、指定した名前だけを記録する(変更のあと)", "support-model-latest", "support-model-2026-11", false);
console.log("  1と2の記録は同じで、答えたバージョンの違いを辿れない");
await once("3. バージョンまで含む名前で指定する", "support-model-2026-09", "support-model-2026-11", true);
