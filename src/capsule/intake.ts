import { index, type Issue, type Slot } from "./layout.js";
import type { Payload } from "./payload.js";
import { ENTRY_EXPANSION_LIMIT, recoverEntry } from "./legacy.js";

export interface Capsule {
  label: string;
  bytes: Buffer;
}
export interface Locator {
  label: string;
  serial: string;
  slot: Slot;
  edition: number;
  offset: number;
  size: number;
  digest: string;
}
export interface RecoveryInfo {
  dialect: string;
  complete: boolean;
  nullFields: string[];
  expandedBytes: number;
  expansionLimit: number;
}
export interface Item<P extends Payload = Payload> {
  batch: number;
  value: P;
  from: Locator;
  closedCapsule: boolean;
  recovery: RecoveryInfo;
}
export interface IsolatedEntry {
  code: string;
  location: number;
  batch: number;
  slot?: Slot;
  edition?: number;
  message: string;
}
export interface IntakeReport {
  label: string;
  serial?: string;
  digest?: string;
  closed: boolean;
  issues: Issue[];
  rejected: { location: number; batch: number; message: string }[];
  isolated: IsolatedEntry[];
  problem?: string;
}
export interface Intake {
  batches: Map<number, Item[]>;
  reports: IntakeReport[];
}
export interface ReceiveOptions {
  expansionLimit?: number;
}

function errorCode(error: unknown): string {
  return typeof error === "object" && error !== null && "code" in error &&
    typeof (error as { code: unknown }).code === "string" ? (error as { code: string }).code : "entry-invalid";
}

function take(capsule: Capsule, expansionLimit: number): { report: IntakeReport; items: Item[] } {
  const report: IntakeReport = { label: capsule.label, closed: false, issues: [], rejected: [], isolated: [] };
  const items: Item[] = [];
  try {
    const indexed = index(capsule.bytes);
    report.serial = indexed.serial.toString();
    report.digest = indexed.material;
    report.closed = indexed.closed;
    report.issues = indexed.issues;
    for (const entry of indexed.entries) {
      const payloadBytes = capsule.bytes.subarray(entry.offset, entry.offset + entry.size);
      try {
        const recovered = recoverEntry(entry, payloadBytes, expansionLimit);
        items.push({
          value: recovered.value, batch: entry.batch, closedCapsule: indexed.closed,
          from: {
            label: capsule.label, serial: report.serial, slot: entry.slot, edition: entry.edition,
            offset: entry.offset, size: entry.size, digest: entry.fingerprint,
          },
          recovery: {
            dialect: recovered.dialect, complete: recovered.complete, nullFields: recovered.nullFields,
            expandedBytes: recovered.expandedBytes, expansionLimit: recovered.limit,
          },
        });
      } catch (error) {
        const message = (error as Error).message;
        report.rejected.push({ location: entry.offset, batch: entry.batch, message });
        report.isolated.push({
          code: errorCode(error), location: entry.offset, batch: entry.batch,
          slot: entry.slot, edition: entry.edition, message,
        });
      }
    }
  } catch (error) {
    report.problem = (error as Error).message;
  }
  return { report, items };
}

export function receive(input: readonly Capsule[], options: ReceiveOptions = {}): Intake {
  const expansionLimit = options.expansionLimit ?? ENTRY_EXPANSION_LIMIT;
  if (!Number.isSafeInteger(expansionLimit) || expansionLimit < 1) throw new Error("invalid expansion limit");
  if (input.length > 32) throw new Error("too many capsules");
  const labels = new Set<string>();
  const received = [];
  let total = 0;
  for (const capsule of input) {
    if (!/^[A-Za-z][A-Za-z0-9_.-]{0,47}$/.test(capsule.label) || labels.has(capsule.label)) {
      throw new Error("invalid or repeated capsule label");
    }
    labels.add(capsule.label);
    total += capsule.bytes.length;
    if (total > 32 * 1024 * 1024) throw new Error("capsule set too large");
    received.push(take(capsule, expansionLimit));
  }
  received.sort((a, b) => a.report.label.localeCompare(b.report.label));
  const bySerial = new Map<string, Set<string>>();
  for (const { report } of received) {
    if (!report.serial || !report.digest) continue;
    const content = bySerial.get(report.serial) ?? new Set();
    content.add(report.digest);
    bySerial.set(report.serial, content);
  }
  const batches = new Map<number, Item[]>();
  const admitted = new Set<string>();
  for (const { report, items } of received) {
    if (!report.serial) continue;
    if (bySerial.get(report.serial)!.size > 1) {
      report.problem = "capsule serial refers to different material";
      continue;
    }
    if (admitted.has(report.serial)) {
      report.problem = "repeated copy";
      continue;
    }
    admitted.add(report.serial);
    for (const item of items) {
      const group = batches.get(item.batch);
      if (group) group.push(item);
      else batches.set(item.batch, [item]);
    }
  }
  return { batches, reports: received.map(row => row.report) };
}
