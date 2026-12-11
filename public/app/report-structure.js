const MAX_WEEK_PAGES = 6;
const MAX_TITLE_LENGTH = 120;

/** Parse user-provided week page titles without assuming a calendar schedule. */
export function parseReportWeekTitles(value) {
  const titles = String(value ?? "")
    .split(/\r?\n/)
    .map((title) => title.trim())
    .filter(Boolean);

  if (titles.length < 1 || titles.length > MAX_WEEK_PAGES) {
    throw new Error("Enter between 1 and 6 week page titles, one per line.");
  }
  if (titles.some((title) => title.length > MAX_TITLE_LENGTH)) {
    throw new Error(`Each week title must be ${MAX_TITLE_LENGTH} characters or fewer.`);
  }

  const normalized = titles.map((title) => title.toLocaleLowerCase());
  if (new Set(normalized).size !== normalized.length) {
    throw new Error("Week page titles must be unique.");
  }

  return titles;
}

/** Compare sibling page titles consistently while preserving their displayed text. */
export function normalizeReportPageTitle(value) {
  return String(value ?? "").trim().toLocaleLowerCase();
}
