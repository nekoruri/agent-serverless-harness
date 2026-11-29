import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { promisify } from "node:util";

// main.tsのrun_codeに相当するコンテナの外向き通信を7通り比べる。
// イメージは事前取得済み(--pull=never)を前提とし、
// 名前解決の制御は別途扱う(第4章4.8、第5章5.5)。
const image = process.argv[2];
if (!image) {
  console.error("使い方: node ex-egress.ts <Node.jsが入った、手元のイメージ>");
  process.exit(2);
}

const tag = randomBytes(4).toString("hex");
const outside = `harness-outside-${tag}`;
const gateway = `harness-gateway-${tag}`;
const closed = `harness-closed-${tag}`;

// 外の役のサーバー。/failは500を返し、/cutは本文の途中で接続を切る。
const outsideServer = `
  const http = require("node:http");
  const reply = (request, response) => {
    if (request.url === "/fail") {
      response.statusCode = 500;
      return response.end("failed");
    }
    if (request.url === "/cut") {
      response.write("partial");
      return setTimeout(() => response.destroy(), 200);
    }
    response.end("outside");
  };
  http.createServer(reply).listen(8080);
`;

// book-region gateway
const gatewayServer = `
  const http = require("node:http");
  const { pipeline } = require("node:stream");
  const allowed = new Set(process.env.ALLOW.split(","));
  const server = http.createServer((request, response) => {
    let target;
    try {
      target = new URL(request.url.slice(1));
    } catch {
      response.statusCode = 400;
      return response.end("bad request");
    }
    if (target.protocol !== "http:" || !allowed.has(target.host)) {
      response.statusCode = 403;
      return response.end("refused");
    }
    const upstream = http.get(target, (answer) => {
      const type = answer.headers["content-type"] ?? "text/plain";
      response.writeHead(answer.statusCode, { "content-type": type });
      pipeline(answer, response, () => {});
    });
    upstream.on("error", () => {
      if (response.headersSent) return response.destroy();
      response.statusCode = 502;
      response.end("bad gateway");
    });
  });
  server.listen(8080);
`;
// book-endregion gateway

function probe(url: string): string {
  return `
    fetch(${JSON.stringify(url)}, { signal: AbortSignal.timeout(3000) })
      .then(async (response) => {
        const status = response.status + " ";
        try {
          const body = await response.text();
          const verdict = response.ok ? "成功" : "失敗";
          console.log(verdict + "(" + status + body + ")");
        } catch (error) {
          const reason = error.cause?.code ?? error.name;
          console.log("途中で切れた(" + status + reason + ")");
        }
      })
      .catch((error) => {
        console.log("届かない(" + (error.cause?.code ?? error.name) + ")");
      });
  `;
}

const exec = promisify(execFile);

async function docker(...args: string[]): Promise<string> {
  const { stdout } = await exec("docker", args, { encoding: "utf8" });
  return stdout.trim();
}

function start(
  name: string,
  code: string,
  ...options: string[]
): Promise<string> {
  const run = ["run", "-d", "--rm", "--pull=never", "--name", name];
  return docker(...run, ...options, image, "node", "-e", code);
}

function addressOf(container: string, network: string): Promise<string> {
  const format = `{{(index .NetworkSettings.Networks "${network}").IPAddress}}`;
  return docker("inspect", "-f", format, container);
}

function fromSandbox(network: string, url: string): Promise<string> {
  const run = ["run", "--rm", "--pull=never", "--network", network];
  return docker(...run, image, "node", "-e", probe(url));
}

try {
  await start(outside, outsideServer);
  const outsideUrl = `http://${await addressOf(outside, "bridge")}:8080/`;
  await docker("network", "create", "--internal", closed);
  const allowedHost = new URL(outsideUrl).host;
  await start(gateway, gatewayServer, "-e", `ALLOW=${allowedHost}`);
  await docker("network", "connect", closed, gateway);
  const gatewayUrl = `http://${await addressOf(gateway, closed)}:8080/`;
  const elsewhere = "http://192.0.2.1:8080/";

  const allowedUrl = gatewayUrl + outsideUrl;
  const routes: [string, string, string][] = [
    ["既定のネットワーク", "bridge", outsideUrl],
    ["ネットワークなし", "none", outsideUrl],
    ["閉じたネットワークから直接", closed, outsideUrl],
    ["ゲートウェイへ、許可した宛先", closed, allowedUrl],
    ["ゲートウェイへ、許可していない宛先", closed, gatewayUrl + elsewhere],
    ["ゲートウェイへ、許可した宛先が失敗", closed, allowedUrl + "fail"],
    ["ゲートウェイへ、許可した宛先が途中で切れる", closed, allowedUrl + "cut"],
  ];
  for (const [route, network, url] of routes) {
    console.log(`${route}: ${await fromSandbox(network, url)}`);
  }
} finally {
  await docker("stop", "-t", "1", outside, gateway).catch(() => "");
  await docker("network", "rm", closed).catch(() => "");
}
