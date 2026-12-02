/** Edit detection: which lines of a post/article are new since the last version. */

import { dateHeading } from "./forum";
import { stripMarkdown } from "./markdown";

/** Lines are compared as the text they show: a change of formatting or link address alone isn't new text. */
export const normLine = (l: string) => stripMarkdown(l).replace(/\s+/g, " ").trim().toLowerCase();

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

/** A text's non-empty lines, each with its section and day. */
function sectioned(text: string): (ChangedLine & { key: string })[] {
  const out: (ChangedLine & { key: string })[] = [];
  let section = "", sectionKey = "", day = "";
  for (const raw of text.split("\n")) {
    const line = raw.trimEnd(); // a nested list item keeps its indent
    const n = normLine(line);
    if (!n) continue;
    day = dateHeading(line) || day;
    out.push({ line, section, day, key: `${sectionKey}\n${n}` });
    if (isHeaderLine(line)) { section = line; sectionKey = n; }
  }
  return out;
}

/**
 * Lines only in `from` (vs `other`), counting repeats: removing one of two identical lines shows.
 * Matched within the same section first, then by text alone: a fix repeated under two classes is
 * reported in the section it changed in, and a renamed header doesn't flag every line under it.
 */
function onlyIn(from: string, other: string): ChangedLine[] {
  const have = new Map<string, number>();
  for (const o of sectioned(other)) have.set(o.key, (have.get(o.key) ?? 0) + 1);
  const take = (counts: Map<string, number>, k: string) => {
    const left = counts.get(k) ?? 0;
    if (left > 0) counts.set(k, left - 1);
    return left > 0;
  };
  const rest = sectioned(from).filter(f => !take(have, f.key));
  const byText = new Map<string, number>();
  for (const [k, left] of have) { const n = k.slice(k.indexOf("\n") + 1); byText.set(n, (byText.get(n) ?? 0) + left); }
  return rest.filter(f => !take(byText, f.key.slice(f.key.indexOf("\n") + 1))).map(({ line, section, day }) => ({ line, section, day }));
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
  return /^\s*(?:#{1,6}\s+\S.*|(?:[-*]\s+|\d+\.\s+)?\*\*[^*]+\*\*:?\s*)$/.test(line);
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
