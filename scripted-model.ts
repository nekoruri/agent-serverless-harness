import type { Message, Model, Step } from "./harness.ts";

export function scriptedModel(script: Step[]): Model {
  return {
    async next(messages: Message[]): Promise<Step> {
      const done = messages.filter((message) => message.role === "tool").length;
      return script[done] ?? { text: "台本が尽きました。" };
    },
  };
}
