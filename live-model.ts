import { appendFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { run } from "./harness.ts";
import type { Message, Model, Step, Tool } from "./harness.ts";

// OpenAI互換のChat Completions APIへ接続する最小のModelアダプター。
// 外部パッケージは使わず、Node.js標準のfetchだけで組み立てる。
// 1回の応答で扱うのは、本文か、ツール呼び出し1件だけ。それ以外の応答は、
// ツールを動かす前にLiveModelStopで止め、理由を記録に残す。
export type ToolSchema = {
  name: string;
  description: string;
  parameters: {
    type: "object";
    properties: Record<string, { type: string }>;
    required?: string[];
    additionalProperties?: boolean;
  };
};

export type LiveModelOptions = {
  apiUrl: string;
  apiKey: string;
  model: string;
  systemPrompt: string;
  toolSchemas: ToolSchema[];
  maxCalls?: number;
  timeoutMs?: number;
  maxResponseBytes?: number;
};

export type StopReason =
  | "bad_endpoint"
  | "call_limit"
  | "timeout"
  | "network_error"
  | "http_error"
  | "response_too_large"
  | "invalid_json"
  | "empty_response"
  | "refused"
  | "length_limit"
  | "unsupported_finish"
  | "multiple_tool_calls"
  | "invalid_tool_call"
  | "unknown_tool"
  | "invalid_arguments";

// 応答を通常の成功へ変えずに、止めた理由を呼び出し元へ返す。
export class LiveModelStop extends Error {
  reason: StopReason;
  detail: string;
  constructor(reason: StopReason, detail: string) {
    super(`${reason}: ${detail}`);
    this.name = "LiveModelStop";
    this.reason = reason;
    this.detail = detail;
  }
}

function stop(reason: StopReason, detail: string): LiveModelStop {
  return new LiveModelStop(reason, detail);
}

type ApiToolCall = {
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string };
};

type ApiResponse = {
  choices?: Array<{
    finish_reason?: string | null;
    message?: {
      content?: string | null;
      refusal?: string | null;
      tool_calls?: ApiToolCall[];
    };
  }>;
};

// 鍵をBearerで送るため、外部への接続はhttpsに限る。
// httpは、手元で動かす推論サーバー(ループバック)だけに認める。
// 接続先は、使う人が自分の環境変数で決める設定値として扱う。
const loopback = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function checkEndpoint(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw stop("bad_endpoint", "接続先をURLとして読めません");
  }
  if (url.username || url.password) {
    throw stop(
      "bad_endpoint",
      "接続先のURLに資格情報を含めません。鍵はHARNESS_API_KEYで渡します",
    );
  }
  const local = url.protocol === "http:" && loopback.has(url.hostname);
  if (url.protocol !== "https:" && !local) {
    throw stop(
      "bad_endpoint",
      "鍵を送る接続はhttpsにします。httpは手元(ループバック)だけです",
    );
  }
  return url;
}

// 記録とエラーには、クエリを落とした接続先だけを残す。
export function describeEndpoint(url: URL): string {
  return url.origin + url.pathname;
}

function toApiMessages(
  messages: Message[],
  systemPrompt: string,
): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [
    { role: "system", content: systemPrompt },
  ];
  let callCount = 0;
  let lastCallId = "";
  for (const msg of messages) {
    if (msg.role === "user") {
      out.push({ role: "user", content: msg.content });
    } else if (msg.role === "model") {
      const step = JSON.parse(msg.content) as Step;
      callCount += 1;
      lastCallId = `call_${callCount}`;
      out.push({
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: lastCallId,
            type: "function",
            function: {
              name: step.tool ?? "",
              arguments: JSON.stringify(step.args ?? {}),
            },
          },
        ],
      });
    } else {
      out.push({
        role: "tool",
        tool_call_id: lastCallId,
        content: msg.content,
      });
    }
  }
  return out;
}

// 応答の本文を、上限のバイト数まで読む。超えたら読むのをやめる。
async function readLimited(response: Response, limit: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw stop("response_too_large", `${limit}バイトを超えました`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

// ツールの引数を、宣言した型の範囲で確かめる。
// 対応する型は、この例で使う基本の型だけ。
const typeChecks: Record<string, (value: unknown) => boolean> = {
  string: (value) => typeof value === "string",
  number: (value) => typeof value === "number" && Number.isFinite(value),
  integer: (value) => Number.isInteger(value),
  boolean: (value) => typeof value === "boolean",
  array: (value) => Array.isArray(value),
  object: (value) =>
    typeof value === "object" && value !== null && !Array.isArray(value),
};

function checkArguments(
  args: unknown,
  parameters: ToolSchema["parameters"],
): Record<string, unknown> {
  if (!typeChecks.object(args)) {
    throw stop("invalid_arguments", "引数がオブジェクトではありません");
  }
  const record = args as Record<string, unknown>;
  for (const key of parameters.required ?? []) {
    if (!Object.hasOwn(record, key)) {
      throw stop("invalid_arguments", `必須の引数${key}がありません`);
    }
  }
  for (const [key, value] of Object.entries(record)) {
    const property = parameters.properties[key];
    if (!property) {
      throw stop("invalid_arguments", `宣言していない引数${key}です`);
    }
    const check = typeChecks[property.type];
    if (!check || !check(value)) {
      throw stop(
        "invalid_arguments",
        `引数${key}の型が${property.type}ではありません`,
      );
    }
  }
  return record;
}

function toToolStep(call: ApiToolCall, offered: ToolSchema[]): Step {
  const name = call.function?.name;
  const schema = offered.find((candidate) => candidate.name === name);
  if (!schema) {
    const shown = String(name).slice(0, 80);
    throw stop("unknown_tool", `渡していないツール${shown}です`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(call.function?.arguments || "{}");
  } catch {
    throw stop("invalid_arguments", "引数がJSONとして読めません");
  }
  return { tool: schema.name, args: checkArguments(parsed, schema.parameters) };
}

// 応答を、本文1つか、ツール呼び出し1件のStepへ変える。
// どちらにも当てはまらない応答は、成功として扱わずに止める。
export function toStep(data: ApiResponse, offered: ToolSchema[]): Step {
  const choice = Array.isArray(data?.choices) ? data.choices[0] : undefined;
  const message = choice?.message;
  if (!message) {
    throw stop("empty_response", "choicesに応答がありません");
  }
  const finish = choice.finish_reason;
  if (message.refusal || finish === "content_filter") {
    throw stop("refused", "モデルまたはAPIが応答を拒否しました");
  }
  if (finish === "length") {
    throw stop("length_limit", "出力が長さの上限で切れました");
  }
  if (finish !== "stop" && finish !== "tool_calls") {
    throw stop("unsupported_finish", `finish_reason=${finish}です`);
  }
  const calls: unknown[] = message.tool_calls ?? [];
  if (!Array.isArray(calls)) {
    throw stop("invalid_tool_call", "tool_callsが配列ではありません");
  }
  if (calls.length > 1) {
    throw stop(
      "multiple_tool_calls",
      `1回の応答に${calls.length}件のツール呼び出しがあります`,
    );
  }
  if (calls.length === 1) {
    const call = calls[0];
    if (typeof call !== "object" || call === null) {
      throw stop("invalid_tool_call", "呼び出しがオブジェクトではありません");
    }
    return toToolStep(call as ApiToolCall, offered);
  }
  if (finish === "tool_calls") {
    throw stop("invalid_tool_call", "ツール呼び出しの中身がありません");
  }
  if (typeof message.content !== "string" || message.content === "") {
    throw stop("empty_response", "本文がありません");
  }
  return { text: message.content };
}

export function createLiveModel(options: LiveModelOptions): Model {
  const endpoint = checkEndpoint(options.apiUrl);
  const maxCalls = options.maxCalls ?? 8;
  const timeoutMs = options.timeoutMs ?? 60_000;
  const maxResponseBytes = options.maxResponseBytes ?? 1_000_000;
  let calls = 0;
  return {
    async next(messages: Message[], toolNames: string[]): Promise<Step> {
      if (calls >= maxCalls) {
        throw stop("call_limit", `呼び出しの上限(${maxCalls}回)に達しました`);
      }
      calls += 1;
      const allowed = new Set(toolNames);
      const offered = options.toolSchemas.filter((schema) =>
        allowed.has(schema.name),
      );
      const body: Record<string, unknown> = {
        model: options.model,
        messages: toApiMessages(messages, options.systemPrompt),
      };
      // ツールを1つも渡さないときは、toolsの欄ごと省く。
      // 渡すときは、1回の応答で1件だけ呼ぶよう頼み、返却値でも確かめる。
      if (offered.length > 0) {
        body.tools = offered.map((schema) => ({
          type: "function",
          function: schema,
        }));
        body.parallel_tool_calls = false;
      }
      let status: number;
      let text: string;
      try {
        const response = await fetch(endpoint, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${options.apiKey}`,
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        });
        status = response.status;
        text = await readLimited(response, maxResponseBytes);
      } catch (error) {
        if (error instanceof LiveModelStop) throw error;
        const name = (error as Error)?.name;
        if (name === "TimeoutError") {
          throw stop("timeout", `${timeoutMs}ミリ秒で打ち切りました`);
        }
        const code = (error as { cause?: { code?: string } })?.cause?.code;
        throw stop("network_error", `接続できません(${code ?? name})`);
      }
      if (status < 200 || status > 299) {
        // 応答の本文が鍵を写し返しても、記録へ残さない。
        let shown = text.slice(0, 200);
        if (options.apiKey) shown = shown.replaceAll(options.apiKey, "***");
        throw stop("http_error", `HTTP ${status}: ${shown}`);
      }
      let data: ApiResponse;
      try {
        data = JSON.parse(text) as ApiResponse;
      } catch {
        throw stop("invalid_json", "応答がJSONとして読めません");
      }
      return toStep(data, offered);
    },
  };
}

const defaultUrl = "https://api.openai.com/v1/chat/completions";

const toolSchemas: ToolSchema[] = [
  {
    name: "search_docs",
    description: "社内資料をキーワードで検索する",
    parameters: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "write_ticket",
    description: "返信案をチケットへ書き戻す",
    parameters: {
      type: "object",
      properties: { reply: { type: "string" } },
      required: ["reply"],
      additionalProperties: false,
    },
  },
];

async function runCli(): Promise<void> {
  const apiKey = process.env.HARNESS_API_KEY;
  const modelId = process.env.HARNESS_MODEL;
  const apiUrl = process.env.HARNESS_API_URL ?? defaultUrl;
  if (!apiKey || !modelId) {
    console.error(
      "使い方: HARNESS_API_KEY=<鍵> HARNESS_MODEL=<バージョン付きID> " +
        "node live-model.ts",
    );
    console.error(
      "省略可能な環境変数: HARNESS_API_URL (既定はOpenAI互換のエンドポイント)",
    );
    console.error(
      "注意: 実物のAPIを呼ぶため費用がかかります。" +
        "モデルはバージョン付きIDで指定します。",
    );
    process.exit(2);
  }
  const question = "購入して12日です。返金できますか。";
  const docs: Record<string, string> = {
    "refund.txt": "返金は、購入から30日以内に受け付けます。",
    "shipping.txt": "送料は全国一律です。",
  };
  const dir = mkdtempSync(join(tmpdir(), "harness-live-"));
  const logPath = join(dir, "log.jsonl");
  const ticketPath = join(dir, "ticket.jsonl");
  // 隔離のない環境でモデル生成コードを実行しないため、
  // run_codeは登録しない(第4章、第5章)。
  const tools: Record<string, Tool> = {
    async search_docs({ query }) {
      return Object.entries(docs)
        .filter(([, text]) => text.includes(String(query)))
        .map(([name, text]) => `${name}: ${text}`)
        .join("\n");
    },
    async write_ticket({ reply }) {
      appendFileSync(ticketPath, JSON.stringify({ reply }) + "\n");
      return "written";
    },
  };
  const log = (event: unknown): void => {
    const line = JSON.stringify(event);
    appendFileSync(logPath, line + "\n");
    console.log(line);
  };
  try {
    const model = createLiveModel({
      apiUrl,
      apiKey,
      model: modelId,
      systemPrompt:
        "問い合わせに答える担当です。まずsearch_docsで資料を調べ、" +
        "返信案をwrite_ticketで書き戻してから簡潔に報告してください。",
      toolSchemas,
    });
    const shown = describeEndpoint(new URL(apiUrl));
    log({ kind: "config", model: modelId, apiUrl: shown });
    console.log(question);
    const answer = await run(question, model, tools, log);
    console.log(answer);
  } catch (error) {
    if (!(error instanceof LiveModelStop)) throw error;
    // 不正・未対応の応答は、ツールを動かす前に止め、理由を残す。
    log({ kind: "stop", reason: error.reason, detail: error.detail });
    process.exitCode = 1;
  }
  console.log(`記録とチケットは、${dir} にあります。`);
}

const entry = process.argv[1];
if (entry && pathToFileURL(entry).href === import.meta.url) {
  await runCli();
}
