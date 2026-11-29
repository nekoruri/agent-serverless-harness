// book-region types
export type Message = { role: "user" | "model" | "tool"; content: string };
export type Step = {
  tool?: string;
  args?: Record<string, unknown>;
  text?: string;
};
export type Tool = (args: Record<string, unknown>) => Promise<string>;
export type Model = {
  next(messages: Message[], tools: string[]): Promise<Step>;
};
// book-endregion types

// book-region loop
export async function run(
  question: string,
  model: Model,
  tools: Record<string, Tool>,
  log: (event: unknown) => void,
): Promise<string | undefined> {
  const messages: Message[] = [{ role: "user", content: question }];
  while (true) {
    const step = await model.next(messages, Object.keys(tools));
    log({ kind: "model", step });
    if (!step.tool) return step.text;
    messages.push({ role: "model", content: JSON.stringify(step) });
    const result = await tools[step.tool](step.args ?? {});
    log({ kind: "tool", name: step.tool, args: step.args, result });
    messages.push({ role: "tool", content: result });
  }
}
// book-endregion loop
