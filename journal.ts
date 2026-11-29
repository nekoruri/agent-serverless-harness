import { appendFileSync, existsSync, readFileSync } from "node:fs";

export type Event = { kind: string; [field: string]: unknown };

export function appendEvent(path: string, event: unknown): void {
  appendFileSync(path, JSON.stringify(event) + "\n");
}

export function readEvents(path: string): Event[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Event);
}
