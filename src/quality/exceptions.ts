import type { Batch } from "./replay.js";
import type { Result } from "../dispatch/witness.js";

export interface RecoveryTrace {
  label: string;
  edition: number;
  dialect: string;
  nullFields: string[];
}
export interface IsolationTrace {
  code: string;
  location: number;
  message: string;
}
export interface Entry {
  batch: number;
  state: "not-replayed" | "partially-replayed" | "awaiting-inspection" | "held";
  completed: [number, number] | null;
  missingInspection: [number, number][];
  byRecord: { label: string; kind: string; trace: number[] }[];
  reasons: string[];
  recovery: RecoveryTrace[];
  isolated: IsolationTrace[];
}

function gaps(batch: Batch, checked: Set<number>): [number, number][] {
  const intervals: [number, number][] = [];
  for (const row of batch.steps) {
    const sequence = row.step.sequence;
    if (checked.has(sequence)) continue;
    const previous = intervals.at(-1);
    if (previous && previous[1] === sequence - 1) previous[1] = sequence;
    else intervals.push([sequence, sequence]);
  }
  return intervals;
}

function locators(batch: Batch): Entry["byRecord"] {
  const result = new Map<string, Entry["byRecord"][number]>();
  for (const record of batch.observed) {
    if (record.status === "applied") continue;
    for (const source of record.sources) {
      const key = source.label + ":" + record.status;
      let line = result.get(key);
      if (!line) {
        line = { label: source.label, kind: record.status, trace: [] };
        result.set(key, line);
      }
      if (line.trace.at(-1) !== record.sequence) line.trace.push(record.sequence);
    }
  }
  return [...result.values()].sort((a, b) => a.label.localeCompare(b.label) || a.kind.localeCompare(b.kind));
}

export function exceptions(result: Result): Entry[] {
  const isolatedByBatch = new Map<number, IsolationTrace[]>();
  const noteIsolation = (batch: number | undefined, trace: IsolationTrace): void => {
    if (batch === undefined || batch === 0) return;
    const collection = isolatedByBatch.get(batch) ?? [];
    collection.push(trace);
    isolatedByBatch.set(batch, collection);
  };
  for (const report of result.capsules) {
    for (const row of report.isolated) {
      noteIsolation(row.batch, { code: row.code, location: row.location, message: row.message });
    }
    for (const issue of report.issues) {
      if (issue.code === "footer" || issue.code === "directory-truncated") continue;
      noteIsolation(issue.batch, { code: issue.code, location: issue.location, message: issue.code });
    }
  }
  const output: Entry[] = [];
  const traced = new Set<number>();
  for (const row of result.batches) {
    if (row.decision.state !== "held") continue;
    traced.add(row.trace.number);
    const trace = row.trace;
    const waiting = gaps(trace, new Set(row.decision.covered));
    const state = !trace.steps.length && !trace.observed.length ? "not-replayed" :
      trace.problems.length ? "partially-replayed" :
      waiting.length ? "awaiting-inspection" : "held";
    const recovery = trace.recoveries
      .filter(item => !item.recovery.complete)
      .map(item => ({
        label: item.source.label, edition: item.source.edition,
        dialect: item.recovery.dialect, nullFields: item.recovery.nullFields,
      }));
    output.push({
      batch: trace.number,
      state,
      completed: trace.steps.length ? [trace.steps[0].step.sequence, trace.steps.at(-1)!.step.sequence] : null,
      missingInspection: waiting,
      byRecord: locators(trace),
      reasons: [...new Set(row.decision.reasons)],
      recovery,
      isolated: isolatedByBatch.get(trace.number) ?? [],
    });
  }
  // Entries isolated before intake produced no replay batch at all; still keep
  // them queryable so an unconfirmable stage can be traced back to its capsule.
  for (const [batch, isolated] of [...isolatedByBatch.entries()].sort(([a], [b]) => a - b)) {
    if (traced.has(batch)) continue;
    output.push({
      batch, state: "not-replayed", completed: null, missingInspection: [], byRecord: [],
      reasons: [...new Set(isolated.map(row => row.message))], recovery: [], isolated,
    });
  }
  return output.sort((a, b) => a.batch - b.batch);
}

/** All per-entry isolations across the reviewed capsule set, in arrival order. */
export function isolationLog(result: Result): { label: string; batch: number; code: string; location: number; message: string }[] {
  return result.capsules.flatMap(report =>
    report.isolated.map(row => ({ label: report.label, batch: row.batch, code: row.code, location: row.location, message: row.message })),
  );
}
