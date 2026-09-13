/**
 * GCF Compression Telemetry — session-scoped counters for the always-on GCF
 * context compression path (ContextWindowOptimizer).
 *
 * The renderer "Compression" inspector panel reads these counters to show
 * tokens saved, compression ratio, and the number of compression runs. The
 * shape intentionally mirrors the fields the panel already consumes from the
 * legacy Headroom telemetry (`tokensSavedTotal`, `tokensBeforeTotal`,
 * `successfulCompressions`) so the panel's rendering logic works unchanged.
 *
 * A "compression" is recorded only when the optimizer actually reduced token
 * count (summarized or dropped entries) — a pass-through that fit entirely in
 * budget is counted as a call but not as a saving.
 *
 * This is a process-wide singleton (main process) reset per app run; it is not
 * persisted. Requirements: always-on GCF compression telemetry.
 */

export interface GCFCompressionStats {
  /** Total times the optimizer assembled context for a prompt. */
  totalCalls: number;
  /** Times the optimizer actually reduced tokens (summarized/dropped). */
  successfulCompressions: number;
  /** Sum of estimated tokens BEFORE optimization across all calls. */
  tokensBeforeTotal: number;
  /** Sum of estimated tokens AFTER optimization across all calls. */
  tokensAfterTotal: number;
  /** Convenience: tokensBeforeTotal - tokensAfterTotal (never negative). */
  tokensSavedTotal: number;
}

function emptyStats(): GCFCompressionStats {
  return {
    totalCalls: 0,
    successfulCompressions: 0,
    tokensBeforeTotal: 0,
    tokensAfterTotal: 0,
    tokensSavedTotal: 0,
  };
}

let stats: GCFCompressionStats = emptyStats();

/**
 * Record one GCF context-assembly result.
 *
 * @param tokensBefore Estimated tokens of the raw candidate context.
 * @param tokensAfter  Estimated tokens of the assembled/optimized context.
 */
export function recordGcfCompression(tokensBefore: number, tokensAfter: number): void {
  const before = Number.isFinite(tokensBefore) && tokensBefore > 0 ? Math.round(tokensBefore) : 0;
  const after = Number.isFinite(tokensAfter) && tokensAfter > 0 ? Math.round(tokensAfter) : 0;
  stats.totalCalls += 1;
  stats.tokensBeforeTotal += before;
  stats.tokensAfterTotal += after;
  if (before > after) {
    stats.successfulCompressions += 1;
  }
  stats.tokensSavedTotal = Math.max(0, stats.tokensBeforeTotal - stats.tokensAfterTotal);
}

/** Return a snapshot copy of the current telemetry. */
export function getGcfCompressionStats(): GCFCompressionStats {
  return { ...stats };
}

/** Reset all counters (used by the panel's reset control and tests). */
export function resetGcfCompressionStats(): void {
  stats = emptyStats();
}
