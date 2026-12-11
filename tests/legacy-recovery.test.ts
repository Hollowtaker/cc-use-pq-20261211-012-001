import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { wrap, index } from "../src/capsule/layout.js";
import { encode, decode, type Check, type Payload } from "../src/capsule/payload.js";
import {
  ENTRY_EXPANSION_LIMIT, ExpansionLimitError, LEGACY_A_EDITION, LEGACY_B_EDITION,
  recoverEntry,
} from "../src/capsule/legacy.js";
import { review, issue, reopen } from "../src/dispatch/witness.js";
import { exceptions, isolationLog } from "../src/quality/exceptions.js";
import { relay } from "../src/dispatch/relay.js";
import { parsePlan, plan } from "../src/dispatch/plan.js";
import { handover, checkHandover } from "../src/dispatch/handover.js";
import { packTicket, openBundle } from "../src/dispatch/compact.js";

const exec = promisify(execFile);
const BATCH = 77;
const SITE = "West";

function mixedRows(): Payload[] {
  return [
    { slot: "recipe", revision: 7, family: 2, phases: [4, 6], limit: 90 },
    { slot: "step", phase: 4, sequence: 1, start: 10, finish: 12, area: 70_000, amount: 25, dialect: "legacy-a" },
    { slot: "step", phase: 6, sequence: 2, start: 12, finish: 19, area: 8_000_000_000, amount: 35, dialect: "legacy-b" },
    { slot: "check", first: 1, last: 2, measured: 81, result: "accept", dialect: "legacy-a" },
    { slot: "close", last: 2, count: 2, amount: 60 },
  ];
}

function editionFor(row: Payload, index: number): number {
  if (row.slot === "step" || row.slot === "check") {
    if (row.dialect === "legacy-a") return LEGACY_A_EDITION;
    if (row.dialect === "legacy-b") return LEGACY_B_EDITION;
  }
  return index % 2 ? 1 : 2;
}

function capsuleFromRows(label: string, serial: bigint, rows: Payload[], batch = BATCH) {
  return { label, bytes: wrap(serial, rows.map((row, i) => encode(batch, editionFor(row, i), row))) };
}

test("two old minor dialects recover explicit nulls and readings beyond narrow widths", () => {
  const aNullStep = encode(1, LEGACY_A_EDITION, {
    slot: "step", phase: 4, sequence: 1, start: 10, finish: 12, area: 0, amount: 65_535, dialect: "legacy-a",
  });
  const decodedA = decode(
    { slot: "step", edition: LEGACY_A_EDITION, batch: 1, offset: 0, size: aNullStep.payload.length, fingerprint: "" },
    aNullStep.payload,
  );
  assert.deepEqual(decodedA, {
    slot: "step", phase: 4, sequence: 1, start: 10, finish: 12,
    area: null, amount: 65_535, dialect: "legacy-a",
  });

  const aLargeCheck = encode(1, LEGACY_A_EDITION, {
    slot: "check", first: 1, last: 2, measured: 4_000_000_000, result: "accept", dialect: "legacy-a",
  });
  const decodedALarge = decode(
    { slot: "check", edition: LEGACY_A_EDITION, batch: 1, offset: 0, size: 9, fingerprint: "" },
    aLargeCheck.payload,
  ) as Check;
  assert.equal(decodedALarge.slot, "check");
  assert.equal(decodedALarge.measured, 4_000_000_000);

  const bNulls = encode(1, LEGACY_B_EDITION, {
    slot: "step", phase: 6, sequence: 2, start: 12, finish: 19, area: null, amount: null, dialect: "legacy-b", samples: [1, 2, 3],
  });
  const decodedB = decode(
    { slot: "step", edition: LEGACY_B_EDITION, batch: 1, offset: 0, size: bNulls.payload.length, fingerprint: "" },
    bNulls.payload,
  );
  assert.deepEqual(decodedB, {
    slot: "step", phase: 6, sequence: 2, start: 12, finish: 19,
    area: null, amount: null, dialect: "legacy-b", samples: [1, 2, 3],
  });

  const bLarge = encode(1, LEGACY_B_EDITION, {
    slot: "check", first: 1, last: 2, measured: 9_000_000_000_000, result: "accept", dialect: "legacy-b",
  });
  const decodedBLarge = decode(
    { slot: "check", edition: LEGACY_B_EDITION, batch: 1, offset: 0, size: bLarge.payload.length, fingerprint: "" },
    bLarge.payload,
  ) as Check;
  assert.equal(decodedBLarge.measured, 9_000_000_000_000);

  const bNullCheck = encode(1, LEGACY_B_EDITION, {
    slot: "check", first: 1, last: 2, measured: null, result: "accept", dialect: "legacy-b",
  });
  const decodedBNullCheck = decode(
    { slot: "check", edition: LEGACY_B_EDITION, batch: 1, offset: 0, size: bNullCheck.payload.length, fingerprint: "" },
    bNullCheck.payload,
  ) as Check;
  assert.equal(decodedBNullCheck.measured, null);
});

test("same mixed legacy capsule is issuable and verifies at desk, ticket and bundle ends", () => {
  const input = [capsuleFromRows("Mixed", 2026n, mixedRows())];
  const result = review(input);
  const batch = result.batches.find(row => row.trace.number === BATCH)!;
  assert.equal(batch.decision.state, "accepted", batch.decision.reasons.join("; "));
  assert.deepEqual(batch.decision.covered, [1, 2]);
  assert.equal(batch.decision.measuredMaximum, 81);
  assert.equal(batch.trace.amount, 60);
  const editions = batch.decision.evidence.map(ref => ref.edition).sort((a, b) => a - b);
  assert.ok(editions.includes(LEGACY_A_EDITION) && editions.includes(LEGACY_B_EDITION));

  const witness = issue(input, BATCH);
  assert.equal(witness.facts.highest, 81);
  assert.deepEqual(reopen(input, witness), { verified: true });

  const planned = plan(result, parsePlan({
    destinations: [{ name: SITE, families: [2], capacity: 100_000, perBatch: 100_000 }],
    orders: [{ batch: BATCH, destination: SITE, priority: 1 }],
  }));
  assert.equal(planned.assignments[0]?.state, "ready");
  const ticket = handover(input, planned, SITE, 130);
  assert.deepEqual(checkHandover(ticket, SITE, input), { site: SITE, accepted: [BATCH], rejected: [] });

  const bundle = packTicket(ticket, input, 64 * 1024);
  assert.deepEqual(openBundle(structuredClone(bundle), SITE), {
    ready: [BATCH], unavailable: [], damaged: [], invalidBatches: [], ok: true,
  });
});

test("a half-recovered null inspection is held, traced and cannot be issued", () => {
  const rows = mixedRows().map(row => (row.slot === "check" ? { ...row, measured: 0 } as Payload : row));
  const input = [capsuleFromRows("Half", 2027n, rows)];
  const result = review(input);
  const batch = result.batches.find(row => row.trace.number === BATCH)!;
  assert.equal(batch.decision.state, "held");
  assert.ok(batch.decision.reasons.some(reason => /not recoverable/.test(reason)));
  assert.throws(() => issue(input, BATCH), /not cleared/);

  const audit = exceptions(result);
  assert.equal(audit.length, 1);
  assert.equal(audit[0]!.state, "awaiting-inspection");
  assert.deepEqual(audit[0]!.missingInspection, [[1, 2]]);
  assert.deepEqual(audit[0]!.recovery, [{
    label: "Half", edition: LEGACY_A_EDITION, dialect: "legacy-a", nullFields: ["measured"],
  }]);
  const run = relay(input);
  assert.deepEqual(run.batches.map(row => [row.batch, row.state]), [[BATCH, "held"]]);
  assert.equal(run.issued.length, 0);
});

test("a null legacy stage becomes an unrecovered observed stage with source trace", () => {
  const rows: Payload[] = [
    { slot: "recipe", revision: 7, family: 2, phases: [4, 6], limit: 90 },
    { slot: "step", phase: 4, sequence: 1, start: 10, finish: 12, area: 600, amount: null, dialect: "legacy-a" },
    { slot: "step", phase: 6, sequence: 2, start: 12, finish: 19, area: 800, amount: 35 },
    { slot: "check", first: 1, last: 2, measured: 81, result: "accept" },
    { slot: "close", last: 2, count: 2, amount: 60 },
  ];
  const input = [capsuleFromRows("LegacyStep", 2029n, rows)];
  const result = review(input);
  const batch = result.batches[0]!;
  assert.equal(batch.decision.state, "held");
  assert.deepEqual(batch.trace.observed.map(row => row.status), ["unrecovered", "out-of-order"]);
  const audit = exceptions(result)[0]!;
  assert.equal(audit.state, "partially-replayed");
  assert.ok(audit.byRecord.some(line =>
    line.label === "LegacyStep" && line.kind === "unrecovered" && line.trace.includes(1)));
  assert.deepEqual(audit.recovery[0]?.nullFields, ["amount"]);
});

test("an entry expanding past 32 KiB is isolated alone and later batches continue", () => {
  const overflow: Check = {
    slot: "check", first: 1, last: 2, measured: 1_234_567_890_123, result: "accept",
    dialect: "legacy-b", samples: Array.from({ length: 8000 }, (_, i) => i),
  };
  const rows: Payload[] = [
    { slot: "recipe", revision: 7, family: 2, phases: [4, 6], limit: 90 },
    { slot: "step", phase: 4, sequence: 1, start: 10, finish: 12, area: 600, amount: 25 },
    { slot: "step", phase: 6, sequence: 2, start: 12, finish: 19, area: 800, amount: 35 },
    { slot: "check", first: 1, last: 2, measured: 81, result: "accept" },
    { slot: "close", last: 2, count: 2, amount: 60 },
    overflow,
  ];
  const bytes = wrap(2030n, rows.map((row, i) => encode(i === 5 ? 88 : 99, editionFor(row, i), row)));
  const indexed = index(bytes);
  assert.deepEqual(indexed.issues, []);
  const overflowEntry = indexed.entries.find(entry => entry.edition === LEGACY_B_EDITION)!;
  const overflowData = bytes.subarray(overflowEntry.offset, overflowEntry.offset + overflowEntry.size);
  assert.throws(() => recoverEntry(overflowEntry, overflowData), ExpansionLimitError);
  try {
    recoverEntry(overflowEntry, overflowData);
    assert.fail("expected expansion limit");
  } catch (error) {
    assert.ok(error instanceof ExpansionLimitError);
    assert.equal(error.code, "entry-expansion");
    assert.ok(error.expandedBytes > ENTRY_EXPANSION_LIMIT);
    assert.equal(error.limit, ENTRY_EXPANSION_LIMIT);
  }
  const recovered = recoverEntry(overflowEntry, overflowData, 128 * 1024);
  assert.equal((recovered.value as Check).samples?.length, 8000);

  const input = [{ label: "Stream", bytes }];
  const result = review(input);
  assert.deepEqual(result.capsules[0]!.isolated.map(row => [row.batch, row.code]), [[88, "entry-expansion"]]);
  assert.equal(result.batches.find(row => row.trace.number === 99)?.decision.state, "accepted");
  assert.equal(result.batches.find(row => row.trace.number === 88), undefined);

  const run = relay(input);
  assert.deepEqual(run.batches.map(row => [row.batch, row.state, row.verified]), [[99, "accepted", true]]);
  assert.equal(run.issued[0]?.facts.batch, 99);
  assert.deepEqual(run.isolated.map(row => [row.label, row.batch, row.code]), [["Stream", 88, "entry-expansion"]]);

  const audit = exceptions(result);
  assert.deepEqual(audit.map(row => row.batch), [88]);
  assert.equal(audit[0]!.state, "not-replayed");
  assert.equal(audit[0]!.isolated[0]?.code, "entry-expansion");
  assert.equal(isolationLog(result).length, 1);

  // The complete sibling batch still hands over through ticket and bundle even
  // though the oversized entry shares the same capsule attachment.
  const planned = plan(result, parsePlan({
    destinations: [{ name: "East", families: [2], capacity: 100_000, perBatch: 100_000 }],
    orders: [{ batch: 99, destination: "East", priority: 1 }],
  }));
  assert.equal(planned.assignments[0]?.state, "ready");
  const ticket = handover(input, planned, "East", 140);
  assert.deepEqual(checkHandover(ticket, "East", input).accepted, [99]);
  const bundle = packTicket(ticket, input, 64 * 1024);
  assert.deepEqual(openBundle(structuredClone(bundle), "East"), {
    ready: [99], unavailable: [], damaged: [], invalidBatches: [], ok: true,
  });
});

test("continuous capsules isolate a damaged capsule while a later complete batch hands over", async () => {
  const { capsule, recipe, batch } = await import("./case.js");
  const bad = capsule("Bad", 2031n, recipe(), 5);
  const damaged = index(bad.bytes).entries[1]!;
  bad.bytes[damaged.offset + 8] ^= 1;
  const good = capsule("Good", 2032n, recipe());
  const run = relay([bad, good]);
  assert.deepEqual(run.batches.map(row => [row.batch, row.state]), [[5, "held"], [batch, "accepted"]]);
  assert.equal(run.issued.length, 1);
  assert.equal(run.issued[0]?.facts.batch, batch);
  assert.ok(run.isolated.some(row => row.label === "Bad" && row.code === "entry-content"));
  const result = review([bad, good]);
  const shift = (await import("../src/quality/shift.js")).shift(result);
  assert.deepEqual(shift.accepted.map(row => row.batch), [batch]);
  assert.ok(shift.unavailable.includes("Bad"));
});

test("CLI relay reviews mixed legacy capsules and reports the issued witness", async t => {
  const folder = await mkdtemp(join(tmpdir(), "legacy-cli-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const file = join(folder, "mixed.bin");
  await writeFile(file, capsuleFromRows("MixedCli", 2033n, mixedRows()).bytes);
  const manifest = join(folder, "capsules.json");
  await writeFile(manifest, JSON.stringify({ capsules: [{ label: "MixedCli", file: "mixed.bin" }] }));
  const run = (...args: string[]) => exec(process.execPath, ["dist/src/cli.js", ...args], { cwd: "/workspace" });
  const reviewed = JSON.parse((await run("review", manifest)).stdout);
  assert.equal(reviewed.batches[0].decision.state, "accepted");
  const relayed = JSON.parse((await run("relay", manifest)).stdout);
  assert.equal(relayed.batches[0].batch, BATCH);
  assert.equal(relayed.batches[0].state, "accepted");
  assert.equal(relayed.batches[0].verified, true);
  assert.equal(relayed.issued.length, 1);
  const audit = JSON.parse((await run("exceptions", manifest)).stdout);
  assert.deepEqual(audit, []);
});
