/** Edit detection: which lines of a post/article are new since the last version. */

import { dateHeading } from "./forum";
import { stripMarkdown } from "./markdown";

/** Lines are compared as the text they show: a change of formatting or link address alone isn't new text. */
// (">" is the empty quote line between two quotes, after a trimEnd: no text.)
export const normLine = (l: string) => (l.trim() === ">" ? "" : stripMarkdown(l).replace(/\s+/g, " ").trim().toLowerCase());

/**
 * Compares two versions of an article. Returns the lines that are new, and the new text with
 * those lines prefixed "[NEW] ". The marked version keeps unchanged lines (like a repeated
 * "WoW: Forever" section header) as context for the new ones.
 */
export function markAddedLines(oldText: string, newText: string): { added: string[]; marked: string } {
  const norm = normLine;
  const before = new Set(oldText.split("\n").map(norm).filter(Boolean));
  const added: string[] = [];
  const marked: string[] = [];
  for (const raw of newText.split("\n")) {
    const line = raw.trimEnd(); // a nested list item keeps its indent
    const n = norm(line);
    if (!n) continue;
    // A line that wasn't there before is new each time it appears: hotfix notes repeat a fix under
    // two classes, and the forum copy of those notes (same crosspost fingerprint) has both.
    if (!before.has(n)) {
      added.push(line);
      marked.push(`[NEW] ${line}`);
    } else {
      marked.push(line);
    }
  }
  return { added, marked: marked.join("\n") };
}

/**
 * section: the nearest header line above it, or "". day: the nearest line above it that is only a
 * date ("December 1, 2026"; a date line's own day is itself), or "". Rows stored before `day` lack it.
 */
export interface ChangedLine { line: string; section: string; day: string }

type Row = ChangedLine & { n: string; sectionKey: string };

/** A text's non-empty lines, each with its section and day. */
function sectioned(text: string): Row[] {
  const out: Row[] = [];
  let section = "", sectionKey = "", day = "";
  for (const raw of text.split("\n")) {
    const line = raw.trimEnd(); // a nested list item keeps its indent
    const n = normLine(line);
    if (!n) continue;
    day = dateHeading(line) || day;
    out.push({ line, section, day, n, sectionKey });
    if (isHeaderLine(line)) { section = line; sectionKey = n; }
  }
  return out;
}

/** Pairs rows of `a` and `b` with equal keys (null: never paired), each at most once. Returns the unpaired rows of each. */
function pair(a: Row[], b: Row[], keyA: (r: Row) => string | null, keyB = keyA): [Row[], Row[]] {
  const pool = new Map<string, Row[]>();
  for (const r of b) { const k = keyB(r); if (k !== null) (pool.get(k) ?? pool.set(k, []).get(k)!).push(r); }
  const used = new Set<Row>();
  const restA = a.filter(r => { const k = keyA(r); const m = k === null ? undefined : pool.get(k)?.shift(); if (m) used.add(m); return !m; });
  return [restA, b.filter(r => !used.has(r))];
}

/**
 * Lines only in `from` (vs `other`), counting repeats: removing one of two identical lines shows.
 * Matched within the same day and section first, then the same day: a fix repeated under two classes
 * is reported in the section it changed in, and a renamed header doesn't flag every line under it.
 * Never across two known, different days (a fix repeated on two days is reported on the day it
 * changed); a line whose day is unknown on one side matches by text alone.
 */
function onlyIn(from: string, other: string): ChangedLine[] {
  let [a, b] = pair(sectioned(from), sectioned(other), r => `${r.day}\n${r.sectionKey}\n${r.n}`);
  [a, b] = pair(a, b, r => `${r.day}\n${r.n}`);
  [a, b] = pair(a, b, r => (r.day ? r.n : null), r => (r.day ? null : r.n)); // dated here, undated there
  [a] = pair(a, b, r => (r.day ? null : r.n), r => r.n);                     // undated here, any day there
  return a.map(({ line, section, day }) => ({ line, section, day }));
}

/** The lines added to and removed from an article between two versions. */
export function lineChanges(oldText: string, newText: string): { added: ChangedLine[]; removed: ChangedLine[] } {
  return { added: onlyIn(newText, oldText), removed: onlyIn(oldText, newText) };
}

export const UPDATE_MARKER = "[EDITED: lines marked [NEW] were added since the last check]";

/**
 * An edit's marked text, trimmed toward `max` before it's clipped from the top: when too long, it
 * keeps only the [NEW] lines, header lines and the line just before each [NEW] line, so an
 * addition low in a long article (a known-issues list) isn't cut away. Other items pass through.
 */
export function focusEdit(content: string, max: number): string {
  if (content.length <= max || !content.startsWith(UPDATE_MARKER)) return content;
  const lines = content.split("\n");
  return lines.filter((l, i) => i === 0 || l.startsWith("[NEW] ") || isHeaderLine(l) || lines[i + 1]?.startsWith("[NEW] ")).join("\n");
}

/** A markdown heading, or a line (list item too) that is only bold text: "**Classes**", "- **Hunter**". */
export function isHeaderLine(line: string): boolean {
  // (Without tableRows' marks: a bold table cell reads as a header, as it did before them.)
  return /^\s*(?:#{1,6}\s+\S.*|(?:[-*]\s+|\d+\.\s+)?\*\*[^*]+\*\*:?\s*)$/.test(line.replace(/[\u2062-\u2064]/g, ""));
}

/**
 * For an edited post/article: the [NEW] lines, plus the section header each one sits under
 * (nearest earlier unchanged short line, e.g. "WoW: Forever"). Null for ordinary items.
 */
export function updateFocus(content: string): { newText: string; withHeaders: string; shown: string } | null {
  if (!content.startsWith(UPDATE_MARKER)) return null;
  const lines = content.split("\n").slice(1);
  // To display: the [NEW] lines, each section's first one after that section's unchanged header
  // lines (the last run of them, up to 3). Those are headers the article already had ("Classes",
  // "Hunter"). Other unchanged text is never shown, so an old fix can't look new.
  const shown: string[] = [];
  let headers: string[] = []; // the latest run of unchanged header lines
  let inRun = false;          // the previous line was one of them
  let pending = false;        // not shown yet
  for (const l of lines) {
    if (!l.trim()) continue;
    if (l.startsWith("[NEW] ")) {
      if (pending) shown.push(...headers.slice(-3));
      shown.push(l.slice(6));
      pending = inRun = false;
    } else if (isHeaderLine(l)) {
      if (!inRun) headers = [];
      headers.push(l);
      inRun = pending = true;
    } else inRun = false;
  }
  const newLines: string[] = [];
  const out: string[] = [];
  let lastHeader = "";
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith("[NEW] ")) continue;
    const line = lines[i].slice(6);
    let header = "";
    for (let j = i - 1; j >= 0; j--) {
      // The nearest earlier unchanged short line, but not a bare link (like the post's video).
      if (!lines[j].startsWith("[NEW] ") && lines[j].length <= 80 && !/^https?:\/\/\S+$/.test(lines[j])) { header = lines[j]; break; }
    }
    if (header && header !== lastHeader) { out.push(header); lastHeader = header; }
    out.push(line);
    newLines.push(line);
  }
  return { newText: newLines.join("\n"), withHeaders: out.join("\n"), shown: shown.join("\n") };
}
