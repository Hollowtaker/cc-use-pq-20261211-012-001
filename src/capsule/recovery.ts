/**
 * Recovery facade for mixed old-device capsules. The implementation lives in
 * ./legacy.ts; this module is the stable entry point for intake and audit
 * callers that think of the dialect work as "recovery".
 */
export * from "./legacy.js";
export { decodeLegacy as decodeLegacyEntry } from "./legacy.js";
export { recoverEntry as recoverLegacyEntry } from "./legacy.js";
