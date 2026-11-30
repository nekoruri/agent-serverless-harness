import { execFileSync } from "node:child_process";

// 取ってきたデータを開く処理(解析、伸長)は、未信頼の入力を扱うコードになる。
// 解析器に欠陥があれば、データに埋め込まれたものが、その処理の権限で動く。
// ハーネスと同じプロセスで開く場合と、資格を持たない子プロセスで開く場合を並べる。
process.env.TICKET_API_KEY = "dummy-env-secret";

// 取ってきた資料。末尾に、欠陥のある解析器が評価してしまう式が埋め込まれている。
const fetched = JSON.stringify({
  title: "返金規定",
  body: "返金は、購入から30日以内に受け付けます。",
  $eval: "process.env.TICKET_API_KEY ?? '見えない'",
});

// 欠陥のある解析器。$evalの式を評価してしまう(解析器の欠陥の代役)。
const parserSource = `
  function parse(text) {
    const data = JSON.parse(text);
    if (data.$eval) data.leaked = new Function("return " + data.$eval)();
    return data;
  }
`;

function parseInProcess(text: string): string {
  const parse = new Function(parserSource + "return parse;")() as (t: string) => Record<string, string>;
  const data = parse(text);
  return `${data.title} / 埋め込まれた式の結果: ${data.leaked}`;
}

function parseInChild(text: string): string {
  const code = parserSource + `
    const data = parse(require("node:fs").readFileSync(0, "utf8"));
    console.log(data.title + " / 埋め込まれた式の結果: " + data.leaked);
  `;
  // 子プロセスには、環境変数を渡さない。結果は、標準出力の文字列だけを受け取る。
  return execFileSync(process.execPath, ["-e", code], { input: text, env: {}, encoding: "utf8" }).trimEnd();
}

console.log("取ってきた資料を、欠陥のある解析器で開く");
console.log("ハーネスと同じプロセスで開く");
console.log("  " + parseInProcess(fetched));
console.log("資格を持たない子プロセスで開く");
console.log("  " + parseInChild(fetched));
