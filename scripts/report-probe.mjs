// Three real generations, to measure what the prompt actually produces.
// Runs from the built sources (npm run build:test) with OPENAI_API_KEY set.
import fs from "node:fs";

const { requestAiDraft, buildAiSystemPrompt, buildAiUserPrompt, subpageContextText } = await import("../.test-build/src/lib/ai-assistant.js");
const { REPORT_EXAMPLE } = await import("../.test-build/src/lib/report-example.js");

const SOURCES = [
  ["PROBE_KEY_1", "secret OPENAI_API_KEY"],
  ["PROBE_KEY_2", "secret OpenAI_API_Key"],
  ["PROBE_KEY_3", "secret OPENAI_KEY"],
  ["PROBE_KEY_4", "secret OPEN_AI_API_KEY"],
  ["PROBE_KEY_5", "secret openai_api_key"],
  ["PROBE_KEY_6", "variable OPENAI_API_KEY"],
  ["PROBE_KEY_7", "variable OpenAI_API_Key"],
  ["OPENAI_API_KEY", "environment OPENAI_API_KEY"]
];

const source = SOURCES.find(([name]) => (process.env[name] ?? "").trim().length > 20);
if (!source) {
  console.error("No key reached this job. Checked: " + SOURCES.map(([, label]) => label).join(", "));
  console.error("GitHub secret names are case sensitive: OpenAI_API_Key and OPENAI_API_KEY are different names.");
  process.exit(1);
}
process.env.OPENAI_API_KEY = process.env[source[0]];
console.log(`Using ${source[1]}.`);

const blocksOf = (text) => {
  const blocks = [];
  let table = null;
  let id = 0;
  for (const raw of text.split("\n")) {
    const line = raw.trimEnd();
    if (!line.trim()) { table = null; continue; }
    const heading = /^(#{1,3})\s+(.*)$/.exec(line);
    if (heading) {
      table = null;
      blocks.push({ id: `b${++id}`, type: "heading", level: heading[1].length, text: heading[2] });
      continue;
    }
    if (line.startsWith("|")) {
      if (line.includes("---")) continue;
      const cells = line.split("|").slice(1, -1).map((cell) => cell.trim());
      if (!table) {
        table = { id: `b${++id}`, type: "table", table: { header: true, rows: [] } };
        blocks.push(table);
      }
      table.table.rows.push(cells);
      continue;
    }
    table = null;
    blocks.push({ id: `b${++id}`, type: "paragraph", text: line });
  }
  return blocks;
};

const NOVEMBER = fs.readFileSync(new URL("./report-example.md", import.meta.url), "utf8");
const referencePage = { id: "nov", title: "November 2026", content: blocksOf(NOVEMBER) };

const INSTRUCTION = [
  "Please do my report week 4 of november, dont forget the next week focus, and this week focusd was mentioned last week",
  "total wallets verified: 2099",
  "new wallets verified: 45",
  "complete sign ups: 306",
  "total claims: 6710",
  "kwentofi verified claimers: 7",
  "overall kwentofi claimers: 678",
  "support ticket conversation: 40",
  "bugs reported: 2 banned wallet faucet contract",
  "Support Ticket Reference: https://gimtteam.vercel.app/?member=betz&from=2026-11-23&to=2026-11-30",
  "Updated Treasury Activity Reference: https://kwentofi.live/community-vault/withdrawals?start_date=2026-11-15&end_date=2026-11-21",
  "Community Cards Smart Contract: https://celoscan.io/address/0x4C0D1F17E83776Aa696848B870444e54Ec3A2203"
].join("\n");

const measure = (label, payload) => {
  const text = payload.blocks
    .map((block) => (block.type === "table" ? block.table.rows.map((row) => row.join(" | ")).join("\n") : block.text ?? ""))
    .join("\n");
  const sections = payload.blocks.filter((block) => block.type === "heading" && block.level === 3).length;
  const h2 = payload.blocks.filter((block) => block.type === "heading" && block.level === 2).length;
  const links = (text.match(/https?:\/\/\S+/g) ?? []).length;
  console.log(`\n### ${label}`);
  console.log(`blocks=${payload.blocks.length}`);
  console.log(`chars=${text.length} h3=${sections} h2=${h2} links=${links} tables=${payload.blocks.filter((b) => b.type === "table").length} definitions=${/Metric Definitions/i.test(text)} monthly=${/Monthly Overview/i.test(text) && /Monthly Highlights/i.test(text) && /Challenges/i.test(text)}`);
  console.log(`reply: ${(payload.reply ?? "").slice(0, 160)}`);
  console.log("-----8<-----");
  console.log(text.slice(0, 6000));
  console.log("----->8-----");
  return text;
};

const base = { instruction: INSTRUCTION, page: null, candidates: [], openPageId: null, history: [] };
measure("A instruction only", await requestAiDraft({ ...base }));
measure("B instruction + house example", await requestAiDraft({ ...base, exampleReport: REPORT_EXAMPLE }));
measure("C instruction + previous report", await requestAiDraft({ ...base, referencePage, referencePath: "November 2026" }));
// The month page holds the four weeks. The app hands their text to the model,
// so the probe does too: without it the summary has nothing to summarise.
// A real week page is shorter than the example, which is one long week. Four
// full copies is 30,000 characters and the call times out at 150 seconds.
const weekBlocks = blocksOf(NOVEMBER).slice(0, 12);
const weeks = ["Week 1: November 3–9", "Week 2: November 10–16", "Week 3: November 17–23", "Week 4: November 24–30"].map(
  (title) => ({ title, link: null, blocks: weekBlocks })
);
const monthSubpageText = subpageContextText("November 2026", weeks);
console.log(`\nmonth subpage text: ${monthSubpageText.length} chars`);
const monthly = await requestAiDraft({
  ...base,
  instruction: "gawa mo monthly summary ng november",
  referencePage,
  referencePath: "November 2026",
  subpageText: monthSubpageText
});
measure("D monthly summary + the month page", monthly);
const headings = monthly.blocks.filter((block) => block.type === "heading" && block.level === 2).map((block) => block.text);
const invented = headings.filter((heading) => /^Week/i.test(heading) && !weeks.some((week) => heading.trim() === week.title));
console.log(`week headings=${JSON.stringify(headings)}`);
console.log(`invented week titles=${invented.length === 0 ? "none" : JSON.stringify(invented)}`);

// E: "kopyahin" — the page must come back as it is, not rewritten.
{
  const weekOne = { id: "w1", title: "November 1–7, 2026 | Week 1", content: blocksOf(NOVEMBER) };
  const copied = await requestAiDraft({
    ...base,
    instruction: "kopyahin mo yung report ko sa week 1 na nasa month of november",
    referencePage: weekOne,
    referencePath: "November 2026 / Week 1"
  });
  measure("E copy week 1", copied);
  const text = copied.blocks.map((block) => (block.type === "table" ? "" : block.text ?? "")).join(" ");
  const sourceFigures = (NOVEMBER.match(/\b\d{2,}\b/g) ?? []).filter((value) => value.length >= 2);
  const kept = sourceFigures.filter((figure) => text.includes(figure));
  console.log(`source figures=${sourceFigures.length} kept=${kept.length} title=${JSON.stringify(copied.title)}`);
}

// The raw reply, to tell a model that stopped from a parser that dropped blocks.
{
  const user = buildAiUserPrompt({ instruction: INSTRUCTION, page: null, candidates: [], openPageId: null, history: [] });
  const response = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
    body: JSON.stringify({
      model: process.env.AI_MODEL || "gpt-4o-mini",
      max_tokens: 16384,
      temperature: 0.2,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: buildAiSystemPrompt() },
        { role: "user", content: user }
      ]
    })
  });
  const data = await response.json();
  const choice = data.choices?.[0];
  const raw = choice?.message?.content ?? "";
  console.log("\n### E raw reply");
  console.log(`finish_reason=${choice?.finish_reason} raw_chars=${raw.length} usage=${JSON.stringify(data.usage)}`);
  let blockCount = "unparsed";
  try {
    blockCount = JSON.parse(raw).blocks?.length;
  } catch {
    blockCount = "json did not parse";
  }
  console.log(`raw_blocks=${blockCount}`);
  console.log("raw tail: " + raw.slice(-300).replace(/\n/g, " "));
}
