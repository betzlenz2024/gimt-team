import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { normalizeReportPageTitle, parseReportWeekTitles } from "../public/app/report-structure.js";

test("parses exact week titles while ignoring blank lines", () => {
  const titles = parseReportWeekTitles("  Week 1: Nov 1–7, 2026  \n\nWeek 2: Nov 8–14, 2026\n");
  assert.deepEqual(titles, ["Week 1: Nov 1–7, 2026", "Week 2: Nov 8–14, 2026"]);
});

test("supports a custom number of weekly subpages from one through six", () => {
  assert.deepEqual(parseReportWeekTitles("Week 1"), ["Week 1"]);
  assert.equal(parseReportWeekTitles("Week 1\nWeek 2\nWeek 3\nWeek 4\nWeek 5\nWeek 6").length, 6);
});

test("rejects an empty or oversized weekly structure", () => {
  assert.throws(() => parseReportWeekTitles("\n  \n"), /between 1 and 6/);
  assert.throws(() => parseReportWeekTitles("Week 1\nWeek 2\nWeek 3\nWeek 4\nWeek 5\nWeek 6\nWeek 7"), /between 1 and 6/);
});

test("rejects duplicate titles ignoring letter case and surrounding spaces", () => {
  assert.throws(() => parseReportWeekTitles("Week 1\n week 1 "), /must be unique/);
});

test("rejects overlong titles and normalizes sibling title matching", () => {
  assert.throws(() => parseReportWeekTitles("W".repeat(121)), /120 characters or fewer/);
  assert.equal(normalizeReportPageTitle("  November 2026 "), "november 2026");
});

test("Pages UI recommends Month → Week subpages and requests exact custom titles", async () => {
  const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
  assert.match(html, /Reports → Year → Month → Week pages/);
  assert.match(html, /id="pages-create-month-structure"/);
  assert.match(html, /id="pages-report-month-title"/);
  assert.match(html, /id="pages-report-week-titles"/);
  assert.match(html, /no dates or week count are assumed/i);
  assert.doesNotMatch(html, /use <strong>Toggle heading<\/strong> blocks for Week 1–4/i);
});
