import type { Message, Model, Step } from "./harness.ts";
import { appendEvent, readEvents } from "./journal.ts";

export type KeyedTool = (
  args: Record<string, unknown>,
  key?: string,
) => Promise<string>;

export async function runResumable(
  runId: string,
  question: string,
  model: Model,
  tools: Record<string, KeyedTool>,
  logPath: string,
): Promise<string | undefined> {
  // book-region resume
  // 記録から会話を復元する。ツール完了の記録がないアクションは pending に残る。
  const messages: Message[] = [{ role: "user", content: question }];
  let pending: Step | undefined;
  let done = 0;
  for (const event of readEvents(logPath)) {
    if (event.kind === "model") pending = event.step as Step;
    if (event.kind === "tool") {
      if (pending) {
        messages.push({ role: "model", content: JSON.stringify(pending) });
      }
      messages.push({ role: "tool", content: String(event.result) });
      pending = undefined;
      done += 1;
    }
  }
  while (true) {
    // 未完了のアクションがあればモデルへ聞き直さず、記録済みの決定をそのまま使う。
    let step = pending;
    pending = undefined;
    if (!step) {
      step = await model.next(messages, Object.keys(tools));
      appendEvent(logPath, { kind: "model", step });
    }
    if (!step.tool) return step.text;
    messages.push({ role: "model", content: JSON.stringify(step) });
  // book-endregion resume
    // book-region key
    const key = `${runId}:${done + 1}`;
    const result = await tools[step.tool](step.args ?? {}, key);
    // book-endregion key
    const event = { kind: "tool", name: step.tool, args: step.args, result };
    appendEvent(logPath, event);
    messages.push({ role: "tool", content: result });
    done += 1;
  }
}
