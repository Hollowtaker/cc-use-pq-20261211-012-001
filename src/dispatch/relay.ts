import type { Capsule } from "../capsule/intake.js";
import { exceptions, isolationLog } from "../quality/exceptions.js";
import { issue, reopen, review, type Witness } from "./witness.js";

export interface RelayBatch {
  batch: number;
  state: "accepted" | "held";
  reasons: string[];
  signature?: string;
  verified?: boolean;
}
export interface RelayIsolation {
  label: string;
  batch: number;
  code: string;
  location: number;
  message: string;
}
export interface RelayResult {
  batches: RelayBatch[];
  issued: Witness[];
  isolated: RelayIsolation[];
  exceptionRows: ReturnType<typeof exceptions>;
}

/**
 * Continuous intake-to-handover run for a stream of same-type capsules.
 *
 * Every entry is decoded and budget-checked independently inside `review`;
 * entries that fail recovery or exceed the 32 KiB expansion budget are recorded
 * as isolations and never block unrelated entries, batches, or capsules. Each
 * fully cleared batch still gets a witness and an immediate replay check at
 * the receiving side, so the same mixed material is adjudicated identically
 * here and by `check-ticket` / `open-bundle`.
 */
export function relay(input: Capsule[]): RelayResult {
  const result = review(input);
  const isolated: RelayIsolation[] = isolationLog(result);
  for (const report of result.capsules) {
    for (const issue of report.issues) {
      if (issue.code === "footer" || issue.code === "directory-truncated") continue;
      isolated.push({
        label: report.label, batch: issue.batch ?? 0, code: issue.code,
        location: issue.location, message: issue.code,
      });
    }
    if (report.problem) {
      isolated.push({ label: report.label, batch: 0, code: "capsule", location: 0, message: report.problem });
    }
  }
  const batches: RelayBatch[] = [];
  const issued: Witness[] = [];
  for (const { trace, decision } of result.batches) {
    if (decision.state !== "accepted") {
      batches.push({ batch: trace.number, state: "held", reasons: decision.reasons });
      continue;
    }
    try {
      const witness = issue(input, trace.number);
      const receipt = reopen(input, witness);
      issued.push(witness);
      batches.push({
        batch: trace.number, state: "accepted", reasons: [],
        signature: witness.signature, verified: receipt.verified,
      });
    } catch (error) {
      batches.push({ batch: trace.number, state: "held", reasons: [(error as Error).message] });
    }
  }
  return { batches, issued, isolated, exceptionRows: exceptions(result) };
}
