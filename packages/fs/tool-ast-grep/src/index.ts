/**
 * Registers the `ast_grep` structural code search tool. Local searches spawn the
 * packaged ast-grep binary directly through ctx.subprocess. Relative results
 * are readable only when the search directory and read root refer to the same
 * workspace.
 * @see [How a search runs](../README.md#how-a-search-runs)
 * @module @deepseek-ai/dsh-tool-ast-grep
 */

import type {} from '@deepseek-ai/dsh-working-directory'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import { AST_GREP_MAX_LINE_BYTES, AST_GREP_MAX_MATCHES, applyAstGrepTool } from './ast-grep.ts'
import { RAW_OUTPUT_MAX_BYTES, SEARCH_GRACE_MS, SEARCH_META_MAX_BYTES, SEARCH_STDERR_MAX_BYTES, SEARCH_TIMEOUT_MS } from './search-core.ts'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'tool-ast-grep'

/** Services required by the ast_grep tool (`spillStore` is optional, read via `ctx.get()`). */
export const inject = ['tools', 'systemPrompt', 'subprocess', 'workingDirectory']

/** Plugin config; every field has a default, so the deployment needs no required choice. */
export interface Config {
  /** Max flat matches one `ast_grep` call retains inline; later matches go to the formatted spill file. */
  maxMatches?: number
  /** Max bytes retained for one matched-line preview (the cut preserves UTF-8 boundaries). */
  maxLineBytes?: number
  /** Max bytes of one search's serialized `presentationMeta`; trailing file groups drop past it so the persisted card stays bounded. */
  searchMetaMaxBytes?: number
  /** Max complete raw ast-grep stdout bytes a search will parse; larger raw output fails with `SEARCH_RAW_OUTPUT_OVERFLOW`. */
  rawOutputMaxBytes?: number
  /** Terminate-escalation grace (ms), handed to the subprocess seam and bounded by `MAX_TIMER_DELAY_MS`. */
  graceMs?: number
  /**
   * Max bytes retained for one search's stderr tail; the excerpt rides in
   * `SEARCH_*` error messages and in a partial search's model-facing result.
   */
  stderrMaxBytes?: number
  /**
   * Cooperative tool-call timeout budget (ms) on the tool, enforced by
   * `@deepseek-ai/dsh-tool-call-timeout-policy` through `exec.signal`.
   */
  timeoutMs?: number
}

export const Config: z<Config> = z.object({
  maxMatches: z.number().default(AST_GREP_MAX_MATCHES),
  maxLineBytes: z.number().default(AST_GREP_MAX_LINE_BYTES),
  searchMetaMaxBytes: z.number().default(SEARCH_META_MAX_BYTES),
  rawOutputMaxBytes: z.number().default(RAW_OUTPUT_MAX_BYTES),
  graceMs: z.number().default(SEARCH_GRACE_MS),
  stderrMaxBytes: z.number().default(SEARCH_STDERR_MAX_BYTES),
  timeoutMs: z.number().default(SEARCH_TIMEOUT_MS),
})

/** The shape after schemastery applied the defaults. */
type ResolvedConfig = Required<Config>

/** Every search cap counts items/bytes/milliseconds — a positive integer, or retention and timeout arithmetic misbehaves silently. */
function assertPositiveInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`tool-ast-grep: ${name} must be a positive integer`)
  }
}

/**
 * Register the `ast_grep` structural code search tool. The packaged ast-grep
 * binary is always available (an npm dependency), so registration is
 * unconditional.
 *
 * @param ctx - plugin context; registrations are effects scoped to this plugin.
 * @param config - resolved plugin configuration from schemastery.
 */
// oxlint-disable-next-line typescript/require-await -- async keeps a load-time config rejection a rejection, not a synchronous throw
export async function apply(ctx: Context, config: Config): Promise<void> {
  // schemastery (Config) has already filled every defaulted field.
  const resolved = config as ResolvedConfig
  assertPositiveInteger('maxMatches', resolved.maxMatches)
  assertPositiveInteger('maxLineBytes', resolved.maxLineBytes)
  assertPositiveInteger('searchMetaMaxBytes', resolved.searchMetaMaxBytes)
  assertPositiveInteger('rawOutputMaxBytes', resolved.rawOutputMaxBytes)
  assertPositiveInteger('graceMs', resolved.graceMs)
  if (resolved.graceMs > MAX_TIMER_DELAY_MS) {
    throw new Error(`tool-ast-grep: graceMs must be no greater than ${MAX_TIMER_DELAY_MS}`)
  }
  assertPositiveInteger('stderrMaxBytes', resolved.stderrMaxBytes)
  assertPositiveInteger('timeoutMs', resolved.timeoutMs)
  applyAstGrepTool(ctx, {
    maxMatches: resolved.maxMatches,
    maxLineBytes: resolved.maxLineBytes,
    maxMetaBytes: resolved.searchMetaMaxBytes,
    rawOutputMaxBytes: resolved.rawOutputMaxBytes,
    graceMs: resolved.graceMs,
    stderrMaxBytes: resolved.stderrMaxBytes,
    timeoutMs: resolved.timeoutMs,
  })
}
