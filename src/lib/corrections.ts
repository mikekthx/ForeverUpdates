/** Corrections to sent alerts: Blizzard fixed a post, so the alert's text is fixed instead of re-announced. */

import { EDIT_NOTE_CHARS } from "../config";
import { type ChangedLine, normLine, updateFocus } from "./diff";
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
    if (normLine(input.removed[from].line) === normLine(input.added[to].line)) continue; // not a change
    usedRemoved.add(from); usedAdded.add(to);
    corrected.push({ from, to });
  }
  const deleted = take(r.deleted as unknown[], usedRemoved, input.removed.length);
  const newNotes = take(r.new_notes as unknown[], usedAdded, input.added.length);
  const ignored = take(r.ignored as unknown[], usedAdded, input.added.length);
  input.added.forEach((_, i) => { if (!usedAdded.has(i)) newNotes.push(i); });
  const alerts = new Map<number, { summary: string; note: string }>();
  for (const a of r.alerts as any[]) {
    if (!input.alerts.some(x => x.ref === a?.ref) || alerts.has(a.ref)) continue;
    const str = (v: unknown) => (typeof v === "string" ? v : "");
    alerts.set(a.ref, { summary: clip(str(a.summary), 300), note: clip(str(a.edit_note).replace(/\s+/g, " ").trim(), EDIT_NOTE_CHARS) });
  }
  return { corrected, deleted, newNotes, ignored, titleCorrected: !!input.newTitle && r.title_is_correction === true, alerts };
}

/** Stored alert content with the corrected lines replaced and the deleted ones removed (a leading "[NEW] " is kept). */
export function applyCorrections(content: string, input: CorrectionInput, v: CorrectionVerdict): string {
  const replace = new Map<string, string[]>(), drop = new Map<string, number>();
  for (const c of v.corrected) {
    const k = normLine(input.removed[c.from].line);
    replace.set(k, [...(replace.get(k) ?? []), input.added[c.to].line]);
  }
  for (const d of v.deleted) { const k = normLine(input.removed[d].line); drop.set(k, (drop.get(k) ?? 0) + 1); }
  const out: string[] = [];
  for (const l of content.split("\n")) {
    const prefix = l.startsWith("[NEW] ") ? "[NEW] " : "";
    const k = normLine(l.slice(prefix.length));
    const next = replace.get(k)?.shift();
    if (next !== undefined) { out.push(prefix + next); continue; }
    if (k && (drop.get(k) ?? 0) > 0) { drop.set(k, drop.get(k)! - 1); continue; }
    out.push(l);
  }
  return out.join("\n");
}

/** What an alert shows of its stored content. */
export const shownText = (content: string): string => updateFocus(content)?.shown ?? content;

/** Marked text where only the given lines stay [NEW]. */
export function remarkNewNotes(marked: string, newNoteLines: string[]): string {
  const keep = new Set(newNoteLines.map(normLine));
  return marked.split("\n").map(l => (l.startsWith("[NEW] ") && !keep.has(normLine(l.slice(6))) ? l.slice(6) : l)).join("\n");
}

/** An alert's title with a corrected source title in place of the old one (keeps a suffix like " (updated)"). */
export function retitle(alertTitle: string, oldTitle: string, newTitle: string): string {
  // Already retitled (by another copy's correction): a new title that starts with the old one would grow again.
  if (newTitle.startsWith(oldTitle) && alertTitle.startsWith(newTitle)) return alertTitle;
  return alertTitle.startsWith(oldTitle) ? newTitle + alertTitle.slice(oldTitle.length) : alertTitle;
}
