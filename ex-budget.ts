import { run } from "./harness.ts";
import type { Message, Model, Step, Tool } from "./harness.ts";
import { scriptedModel } from "./scripted-model.ts";

type Budget = { calls: number; input: number };
type Budgeted = { model: Model; used: Budget };

const question = "返金の条件を調べてください。";

const tools: Record<string, Tool> = {
  async search_docs() {
    return "refund.txt: 返金は、購入から30日以内に受け付けます。";
  },
};

function searching(times: number): Model {
  const search: Step = { tool: "search_docs", args: { query: "返金" } };
  const searches = Array.from({ length: times }, () => search);
  return scriptedModel([...searches, { text: "調べ終わりました。" }]);
}

function inputSize(messages: Message[]): number {
  return messages.reduce((sum, message) => sum + message.content.length, 0);
}

function withBudget(model: Model, limit: Budget): Budgeted {
  const used = { calls: 0, input: 0 };
  const budgeted: Model = {
    async next(messages, toolNames) {
      const input = inputSize(messages);
      if (used.calls + 1 > limit.calls) {
        return { text: "呼び出し回数の上限で止めました。" };
      }
      if (used.input + input > limit.input) {
        return { text: "入力量の上限で止めました。" };
      }
      used.calls += 1;
      used.input += input;
      return model.next(messages, toolNames);
    },
  };
  return { model: budgeted, used };
}

function report(used: Budget): string {
  return `モデルの呼び出し ${used.calls}回、入力の合計 ${used.input}字`;
}

const unlimited = { calls: Infinity, input: Infinity };
for (const times of [5, 10, 20, 40]) {
  const { model, used } = withBudget(searching(times), unlimited);
  await run(question, model, tools, () => {});
  console.log(`検索 ${times}回: ${report(used)}`);
}

const byCalls = withBudget(searching(40), { calls: 8, input: 5000 });
const ansCalls = await run(question, byCalls.model, tools, () => {});
console.log(
  `検索 40回に回数上限(8回)を付ける: ${ansCalls}${report(byCalls.used)}`,
);

const byInput = withBudget(searching(40), { calls: 40, input: 2000 });
const ansInput = await run(question, byInput.model, tools, () => {});
console.log(
  `検索 40回に入力上限(2000字)を付ける: ${ansInput}${report(byInput.used)}`,
);
