import type { Entry } from "./layout.js";
import { decode, type Check, type Payload, type Step } from "./payload.js";

/**
 * Recovery layer for the two old device minor editions that share a capsule
 * with the current 1/2 wire formats.
 *
 * The directory row still carries the container edition byte:
 *   edition 1/2 -> current formats (see payload.ts), u16 vs u32 stage widths
 *   edition 3   -> legacy minor A ("legacy-a"): zero is the null marker and
 *                  every numeric reading is a full u32 big-endian value, so
 *                  large readings (above the old u16 range) survive intact.
 *   edition 4   -> legacy minor B ("legacy-b"): an explicit presence mask
 *                  marks null fields, readings are u64 big-endian, and the
 *                  record may carry an attached u16 sample series whose
 *                  canonical expansion is bounded downstream.
 *
 * Null is always recovered as the explicit JS `null`; it is never coerced to
 * zero or to a limit-sized reading. A record that cannot be recovered under
 * its declared dialect throws and is isolated by the intake, so a batch with
 * a half-recovered stage can never reach issuance.
 */

export const LEGACY_A_EDITION = 3;
export const LEGACY_B_EDITION = 4;

/** Maximum canonical expanded size (UTF-8 bytes) of one entry handed downstream. */
export const ENTRY_EXPANSION_LIMIT = 32 * 1024;
/** Conventional aliases used by recovery/intake callers and tests. */
export const EXPANSION_LIMIT = ENTRY_EXPANSION_LIMIT;
export const LEGACY_EXPANSION_LIMIT = ENTRY_EXPANSION_LIMIT;
export const MAX_ENTRY_EXPANSION_BYTES = ENTRY_EXPANSION_LIMIT;

export type LegacyDialect = "legacy-a" | "legacy-b";

export class ExpansionLimitError extends Error {
  readonly code = "entry-expansion" as const;
  constructor(readonly expandedBytes: number, readonly limit: number) {
    super(`entry expansion is ${expandedBytes} bytes, over the ${limit} byte per-entry limit`);
    this.name = "ExpansionLimitError";
  }
}

export function dialectOf(edition: number): string {
  if (edition === LEGACY_A_EDITION) return "legacy-a";
  if (edition === LEGACY_B_EDITION) return "legacy-b";
  return `modern-${edition}`;
}

function exactSize(data: Buffer, size: number): void {
  if (data.length !== size) throw new Error("wrong payload size");
}

function readU64Safe(data: Buffer, offset: number): number {
  const value = data.readBigUInt64BE(offset);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error("legacy reading exceeds safe integer range");
  }
  return Number(value);
}

function readSamples(data: Buffer, offset: number, count: number): number[] {
  if (offset + count * 2 > data.length) throw new Error("truncated legacy sample series");
  return Array.from({ length: count }, (_, i) => data.readUInt16BE(offset + i * 2));
}

/** Recipe/close records keep the modern scalar layout even inside legacy capsules. */
function modernFallback(entry: Entry, data: Buffer): Payload {
  return decode({ ...entry, edition: 2 }, data);
}

/** Edition 3: zero-marked nulls, u32 wide readings, fixed scalar records. */
export function decodeLegacyA(entry: Entry, data: Buffer): Payload {
  const { slot } = entry;
  if (slot === "step") {
    exactSize(data, 20);
    const phase = data.readUInt16BE(0);
    const sequence = data.readUInt16BE(2);
    const start = data.readUInt32BE(4);
    const finish = data.readUInt32BE(8);
    const areaRaw = data.readUInt32BE(12);
    const amountRaw = data.readUInt32BE(16);
    if (!phase || !sequence || start >= finish) throw new Error("invalid phase record");
    return {
      slot, phase, sequence, start, finish,
      area: areaRaw === 0 ? null : areaRaw,
      amount: amountRaw === 0 ? null : amountRaw,
      dialect: "legacy-a",
    };
  }
  if (slot === "check") {
    exactSize(data, 9);
    const first = data.readUInt16BE(0);
    const last = data.readUInt16BE(2);
    const measuredRaw = data.readUInt32BE(4);
    const mark = data[8]!;
    if (!first || first > last || mark > 1) throw new Error("invalid inspection");
    return {
      slot, first, last,
      measured: measuredRaw === 0 ? null : measuredRaw,
      result: mark === 1 ? "accept" : "hold",
      dialect: "legacy-a",
    };
  }
  return modernFallback(entry, data);
}

/** Edition 4: presence-masked nulls, u64 large readings, attached sample series. */
export function decodeLegacyB(entry: Entry, data: Buffer): Payload {
  const { slot } = entry;
  if (slot === "step") {
    if (data.length < 16) throw new Error("short legacy phase record");
    const phase = data.readUInt16BE(0);
    const sequence = data.readUInt16BE(2);
    const start = data.readUInt32BE(4);
    const finish = data.readUInt32BE(8);
    const mask = data[12]!;
    if (data[13] !== 0) throw new Error("invalid legacy reserved byte");
    const sampleCount = data.readUInt16BE(14);
    if (mask & ~0x03) throw new Error("invalid legacy presence mask");
    if (!phase || !sequence || start >= finish) throw new Error("invalid phase record");
    let offset = 16;
    const areaPresent = (mask & 0x01) !== 0;
    const amountPresent = (mask & 0x02) !== 0;
    const area = areaPresent ? readU64Safe(data, offset) : null;
    if (areaPresent) offset += 8;
    const amount = amountPresent ? readU64Safe(data, offset) : null;
    if (amountPresent) offset += 8;
    const samples = readSamples(data, offset, sampleCount);
    exactSize(data, offset + sampleCount * 2);
    return { slot, phase, sequence, start, finish, area, amount, dialect: "legacy-b", samples };
  }
  if (slot === "check") {
    if (data.length < 8) throw new Error("short legacy inspection");
    const first = data.readUInt16BE(0);
    const last = data.readUInt16BE(2);
    const flags = data[4]!;
    if (data[5] !== 0) throw new Error("invalid legacy reserved byte");
    const sampleCount = data.readUInt16BE(6);
    if ((flags & ~0x03) !== 0) throw new Error("invalid legacy inspection flags");
    if (!first || first > last) throw new Error("invalid inspection");
    const measuredPresent = (flags & 0x02) !== 0;
    const result = (flags & 0x01) === 1 ? "accept" : "hold";
    let offset = 8;
    const measured = measuredPresent ? readU64Safe(data, offset) : null;
    if (measuredPresent) offset += 8;
    const samples = readSamples(data, offset, sampleCount);
    exactSize(data, offset + sampleCount * 2);
    return { slot, first, last, measured, result, dialect: "legacy-b", samples };
  }
  return modernFallback(entry, data);
}

export function decodeLegacy(entry: Entry, data: Buffer): Payload {
  return entry.edition === LEGACY_B_EDITION ? decodeLegacyB(entry, data) : decodeLegacyA(entry, data);
}

function writeSamples(buffer: Buffer, offset: number, samples: readonly number[]): void {
  for (const [i, value] of samples.entries()) {
    if (!Number.isInteger(value) || value < 0 || value > 0xffff) throw new Error("sample out of u16 range");
    buffer.writeUInt16BE(value, offset + i * 2);
  }
}

/** Encode a canonical legacy record back to its declared minor dialect. */
export function encodeLegacy(batch: number, edition: number, record: Payload): Entry & { payload: Buffer } {
  if (edition !== LEGACY_A_EDITION && edition !== LEGACY_B_EDITION) throw new Error("not a legacy edition");
  let payload: Buffer;
  if (edition === LEGACY_A_EDITION) {
    if (record.slot === "step") {
      const step: Step = record;
      payload = Buffer.alloc(20);
      payload.writeUInt16BE(step.phase, 0);
      payload.writeUInt16BE(step.sequence, 2);
      payload.writeUInt32BE(step.start, 4);
      payload.writeUInt32BE(step.finish, 8);
      payload.writeUInt32BE(step.area ?? 0, 12);
      payload.writeUInt32BE(step.amount ?? 0, 16);
    } else if (record.slot === "check") {
      const check: Check = record;
      payload = Buffer.alloc(9);
      payload.writeUInt16BE(check.first, 0);
      payload.writeUInt16BE(check.last, 2);
      payload.writeUInt32BE(check.measured ?? 0, 4);
      payload[8] = check.result === "accept" ? 1 : 0;
    } else {
      throw new Error("legacy-a only carries stage and inspection records");
    }
  } else {
    if (record.slot === "step") {
      const step: Step = record;
      const samples = step.samples ?? [];
      if (samples.length > 0xffff) throw new Error("too many legacy samples");
      const mask = (step.area === null ? 0 : 0x01) | (step.amount === null ? 0 : 0x02);
      payload = Buffer.alloc(16 + (step.area === null ? 0 : 8) + (step.amount === null ? 0 : 8) + samples.length * 2);
      payload.writeUInt16BE(step.phase, 0);
      payload.writeUInt16BE(step.sequence, 2);
      payload.writeUInt32BE(step.start, 4);
      payload.writeUInt32BE(step.finish, 8);
      payload[12] = mask;
      payload[13] = 0;
      payload.writeUInt16BE(samples.length, 14);
      let offset = 16;
      if (step.area !== null) {
        payload.writeBigUInt64BE(BigInt(step.area), offset);
        offset += 8;
      }
      if (step.amount !== null) {
        payload.writeBigUInt64BE(BigInt(step.amount), offset);
        offset += 8;
      }
      writeSamples(payload, offset, samples);
    } else if (record.slot === "check") {
      const check: Check = record;
      const samples = check.samples ?? [];
      if (samples.length > 0xffff) throw new Error("too many legacy samples");
      const flags = (check.result === "accept" ? 0x01 : 0) | (check.measured === null ? 0 : 0x02);
      payload = Buffer.alloc(8 + (check.measured === null ? 0 : 8) + samples.length * 2);
      payload.writeUInt16BE(check.first, 0);
      payload.writeUInt16BE(check.last, 2);
      payload[4] = flags;
      payload[5] = 0;
      payload.writeUInt16BE(samples.length, 6);
      let offset = 8;
      if (check.measured !== null) {
        payload.writeBigUInt64BE(BigInt(check.measured), offset);
        offset += 8;
      }
      writeSamples(payload, offset, samples);
    } else {
      throw new Error("legacy-b only carries stage and inspection records");
    }
  }
  const entry: Entry & { payload: Buffer } = {
    slot: record.slot, edition, batch, offset: 0, size: payload.length, fingerprint: "", payload,
  };
  // Round-trip through the shared decoder so an encoder cannot emit a record
  // the receiver would reject.
  decodeLegacy(entry, payload);
  return entry;
}

/** Deterministic canonical expansion of a recovered entry for downstream use. */
export function canonicalExpansion(value: Payload): string {
  const normalize = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(normalize);
    if (input && typeof input === "object") {
      return Object.fromEntries(
        Object.entries(input).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, normalize(item)]),
      );
    }
    return input;
  };
  return JSON.stringify(normalize(value));
}

export function nullFieldsOf(value: Payload): string[] {
  if (value.slot === "step") {
    return [value.area === null ? "area" : null, value.amount === null ? "amount" : null]
      .filter((x): x is string => x !== null);
  }
  if (value.slot === "check") return value.measured === null ? ["measured"] : [];
  return [];
}

export interface Recovery {
  value: Payload;
  dialect: string;
  expansion: string;
  expandedBytes: number;
  limit: number;
  complete: boolean;
  nullFields: string[];
}

/**
 * Decode one directory entry and measure its downstream expansion. The 32 KiB
 * budget is enforced per entry; callers isolate the throwing entry and keep
 * processing the rest of the capsule set.
 */
export function recoverEntry(entry: Entry, data: Buffer, limit: number = ENTRY_EXPANSION_LIMIT): Recovery {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("invalid expansion limit");
  const value = decode(entry, data);
  const expansion = canonicalExpansion(value);
  const expandedBytes = Buffer.byteLength(expansion, "utf8");
  if (expandedBytes > limit) throw new ExpansionLimitError(expandedBytes, limit);
  const nullFields = nullFieldsOf(value);
  return {
    value, dialect: dialectOf(entry.edition), expansion, expandedBytes, limit,
    complete: nullFields.length === 0, nullFields,
  };
}
