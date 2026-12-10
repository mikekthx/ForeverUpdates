/** Corrections to sent alerts: Blizzard fixed a post, so the alert's text is fixed instead of re-announced. */

import { EDIT_NOTE_CHARS, TLDR_MAX_CHARS } from "../config";
import { type ChangedLine, isHeaderLine, normLine, updateFocus } from "./diff";
import { dateHeading, titleDateMs } from "./forum";
import { hasTableMarks, unmarkTables, withoutTableMarks } from "./markdown";
import { clip } from "./text";

export interface CorrectionInput {
  title: string; newTitle: string | null;
  removed: ChangedLine[]; added: ChangedLine[];
  alerts: { ref: number; title: string; shown: string; summary: string }[]; // shown: the alert's visible text
}

export interface CorrectionVerdict {
  corrected: { from: number; to: number }[];   // indices into removed / added
  deleted: number[]; newNotes: number[]; ignored: number[];
  titleCorrected: boolean;
  alerts: Map<number, { summary: string; note: string }>;
}

/** The model's answer, checked against the input: only real indices, each line in one bucket. Null if it isn't shaped right. */
export function sanitizeVerdict(raw: unknown, input: CorrectionInput): CorrectionVerdict | null {
  const r = raw as Record<string, unknown> | null;
  if (!r || typeof r !== "object" || ![r.corrected, r.deleted, r.new_notes, r.ignored, r.alerts].every(Array.isArray)) return null;
  const index = (v: unknown, size: number) => (Number.isInteger(v) && (v as number) >= 0 && (v as number) < size ? (v as number) : null);
  const usedAdded = new Set<number>(), usedRemoved = new Set<number>();
  const take = (list: unknown[], used: Set<number>, size: number) => {
    const out: number[] = [];
    for (const v of list) { const i = index(v, size); if (i !== null && !used.has(i)) { used.add(i); out.push(i); } }
    return out;
  };
  const corrected: { from: number; to: number }[] = [];
  for (const p of r.corrected as any[]) {
    const from = index(p?.from, input.removed.length), to = index(p?.to, input.added.length);
    if (from === null || to === null || usedRemoved.has(from) || usedAdded.has(to)) continue;
    const old = input.removed[from], fixed = input.added[to];
    if (normLine(old.line) === normLine(fixed.line)) continue; // not a change
    // Different days' notes (the hotfix article rotating to a new day) never correct each other,
    // and a date line is never "corrected" into another date. Its added line is then a new note.
    if (dateHeading(old.line) || dateHeading(fixed.line) || (old.day && fixed.day && old.day !== fixed.day)) continue;
    usedRemoved.add(from); usedAdded.add(to);
    corrected.push({ from, to });
  }
  // Rotation isn't deletion: a removed date heading, with a line added under a later day (a new
  // heading, or a note under a newer one that stays), is an older day's notes going away. None of
  // that day's lines (nor its heading) is deleted from the alerts.
  const newestDay = Math.max(...input.added.map(c => titleDateMs(c.day ?? "")).filter(Number.isFinite));
  const rotatedDays = new Set(input.removed.map(c => dateHeading(c.line)).filter(d => d && titleDateMs(d) < newestDay));
  const deleted = take(r.deleted as unknown[], usedRemoved, input.removed.length).filter(i => !rotatedDays.has(input.removed[i].day));
  const newNotes = take(r.new_notes as unknown[], usedAdded, input.added.length);
  const ignored = take(r.ignored as unknown[], usedAdded, input.added.length);
  input.added.forEach((_, i) => { if (!usedAdded.has(i)) newNotes.push(i); });
  newNotes.sort((a, b) => a - b); // in the post's order, as their fingerprint is taken
  const alerts = new Map<number, { summary: string; note: string }>();
  for (const a of r.alerts as any[]) {
    if (!input.alerts.some(x => x.ref === a?.ref) || alerts.has(a.ref)) continue;
    const str = (v: unknown) => (typeof v === "string" ? v : "");
    alerts.set(a.ref, { summary: clip(str(a.summary), TLDR_MAX_CHARS), note: clip(str(a.edit_note).replace(/\s+/g, " ").trim(), EDIT_NOTE_CHARS) });
  }
  return { corrected, deleted, newNotes, ignored, titleCorrected: !!input.newTitle && r.title_is_correction === true, alerts };
}

/**
 * Stored alert content with the corrected lines replaced and the deleted ones removed (a leading
 * "[NEW] " is kept). Each changes one line: the copy in the changed line's section (tracked with
 * the same header rule as lineChanges), else the first copy of that text. Never a copy from another
 * day: each alert line's day is its nearest date heading above, or the alert title's date when the
 * content has no date heading; a day unknown on either side matches.
 */
export function applyCorrections(content: string, input: CorrectionInput, v: CorrectionVerdict, alertTitle = ""): string {
  const lines = content.split("\n");
  const bodies = lines.map(l => (l.startsWith("[NEW] ") ? l.slice(6) : l));
  let section = "", day = bodies.some(b => dateHeading(b)) ? NaN : titleDateMs(alertTitle);
  const at = bodies.map(body => {
    const heading = dateHeading(body);
    if (heading) day = titleDateMs(heading);
    const row = { n: normLine(body), section, day };
    if (isHeaderLine(body)) section = normLine(body);
    return row;
  });
  const taken = new Set<number>();
  const find = (c: ChangedLine) => {
    const n = normLine(c.line), s = normLine(c.section), cDay = titleDateMs(c.day ?? "");
    const free = (r: (typeof at)[number], j: number) =>
      !taken.has(j) && r.n === n && !(Number.isFinite(r.day) && Number.isFinite(cDay) && r.day !== cDay);
    let i = at.findIndex((r, j) => free(r, j) && r.section === s);
    if (i < 0) i = at.findIndex(free);
    if (i >= 0) taken.add(i);
    return i;
  };
  const touched: number[] = [];
  for (const c of v.corrected) {
    const i = find(input.removed[c.from]);
    if (i >= 0) { touched.push(i); lines[i] = (lines[i].startsWith("[NEW] ") ? "[NEW] " : "") + input.added[c.to].line; }
  }
  const drop = new Set(v.deleted.map(d => find(input.removed[d])));
  const out = lines.filter((_, i) => !drop.has(i)).join("\n");
  // A changed table line can take a row's start with it, so rows can't be rebuilt: the table shows as lines.
  const table = [...touched, ...drop].some(i => i >= 0 && hasTableMarks(bodies[i])) || touched.some(i => hasTableMarks(lines[i]));
  return table ? unmarkTables(out) : out;
}

/** What an alert shows of its stored content (an edit's table cells as lines, as buildAlertPayload shows them). */
export const shownText = (content: string): string => {
  const focus = updateFocus(content);
  return focus ? withoutTableMarks(focus.shown) : content;
};

/** Marked text where only the given lines stay [NEW]. */
export function remarkNewNotes(marked: string, newNoteLines: string[]): string {
  const keep = new Set(newNoteLines.map(normLine));
  return marked.split("\n").map(l => (l.startsWith("[NEW] ") && !keep.has(normLine(l.slice(6))) ? l.slice(6) : l)).join("\n");
}

/** An alert's title with a corrected source title in place of the old one (keeps a suffix like " (updated)"). */
export function retitle(alertTitle: string, oldTitle: string, newTitle: string): string {
  if (!oldTitle) return alertTitle;
  // Already retitled (by another copy's correction): a new title that starts with the old one would grow again.
  if (newTitle.startsWith(oldTitle) && alertTitle.startsWith(newTitle)) return alertTitle;
  // Only the old title itself, or it plus an edit's suffix: "Hotfix" isn't the start of "Hotfixes".
  const rest = alertTitle.startsWith(oldTitle) ? alertTitle.slice(oldTitle.length) : null;
  return rest === "" || rest === " (updated)" || rest === " (edited)" ? newTitle + rest : alertTitle;
}
