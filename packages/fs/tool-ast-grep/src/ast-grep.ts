/**
 * Registers the `ast_grep` structural code search tool. Parses ast-grep's
 * `--json=compact` output into per-match records and keeps the model-facing
 * text, the search card, and the over-cap spill in agreement.
 * @see [How a search runs](../README.md#how-a-search-runs)
 * @module @deepseek-ai/dsh-tool-ast-grep/ast-grep
 */

import type { Context } from '@deepseek-ai/cordis'
import { ToolArgsError, defineTool } from '@deepseek-ai/dsh-tools'
import type { GenericCallView, SearchResultView, ToolResult } from '@deepseek-ai/dsh-tools'
import type { RetainedItems } from '@deepseek-ai/dsh-output-retention'
import type { SpillRef } from '@deepseek-ai/dsh-spill'
import type { AstGrepMatch } from './search-core.ts'
import { SearchError, classifySearchRun, previewLine, retainMatches, runAstGrep, toWorkdirRelative, trySaveFormattedResult, withPartialDiagnostics } from './search-core.ts'
import { astGrepSearchMeta, searchViewFromMeta } from './presentation.ts'
import { acceptedDirectCallValue } from './direct-call.ts'

/**
 * Default cap on flat matches retained inline by one `ast_grep` call (the
 * `maxMatches` config), matching the sibling `grep` tool's default `head_limit`.
 */
export const AST_GREP_MAX_MATCHES = 250

/**
 * Default cap in bytes on one matched-line preview (the `maxLineBytes`
 * config); the cut preserves UTF-8 boundaries.
 */
export const AST_GREP_MAX_LINE_BYTES = 2000

/** Resolved ast_grep-tool caps — plugin config after defaulting (see `Config` in index.ts). */
export interface AstGrepToolCaps {
  /** Max flat matches retained inline; later matches go to the formatted spill file. */
  maxMatches: number
  /** Max bytes retained per matched-line preview. */
  maxLineBytes: number
  /** Max bytes of serialized `presentationMeta`; trailing file groups drop past it. */
  maxMetaBytes: number
  /** Cap on the complete raw ast-grep stdout the tool will parse. */
  rawOutputMaxBytes: number
  /** Terminate-escalation grace period (ms) for the search process. */
  graceMs: number
  /** Cap on the retained stderr diagnostic tail. */
  stderrMaxBytes: number
  /** Cooperative tool-call budget (ms) attached as `ToolDefinition.timeoutMs`. */
  timeoutMs: number
}

/** Validated `ast_grep` arguments. */
export interface AstGrepInput {
  pattern?: string
  kind?: string
  selector?: string
  lang?: string
  path?: string
  include?: string
}

/** The canonical `ast_grep` value a direct call produced, read back for over-cap staging. */
interface AstGrepValue {
  matches: AstGrepMatch[]
  /** Diagnostics of a partial search; absent when every path was searched. */
  incomplete?: string
}

/**
 * Reject an `include` that is not ONE positive glob filter: blank strings,
 * negated patterns (`!…`), and comma-separated lists. A comma inside a brace
 * group is fine — `*.{ts,tsx}` is one glob with alternation, not a list.
 */
function validateInclude(include: string): void {
  if (include.trim().length === 0) throw new ToolArgsError(['include must be a non-empty glob when given'])
  if (include.startsWith('!')) throw new ToolArgsError(['include must be a positive glob filter; negated patterns ("!…") are not supported'])
  let braceDepth = 0
  for (const char of include) {
    if (char === '{') braceDepth++
    else if (char === '}') braceDepth = Math.max(0, braceDepth - 1)
    else if (char === ',' && braceDepth === 0) {
      throw new ToolArgsError(['include must be one glob, not a comma-separated list (use {a,b} alternation instead)'])
    }
  }
}

/**
 * Validate value constraints the schema DSL can't express: at least one of
 * `pattern`, `kind`, or `selector`; a non-blank `path` when given; and a single
 * positive `include` glob ({@link AstGrepInput}). An exact empty `include` is
 * treated as omitted; whitespace-only values remain invalid. Throws
 * `ToolArgsError` (`INVALID_ARGS`) otherwise.
 *
 * @param args - the schema-validated `ast_grep` arguments.
 * @returns the accepted input with an empty `include` omitted.
 */
export function parseAstGrepArgs(args: {
  pattern?: string
  kind?: string
  selector?: string
  lang?: string
  path?: string
  include?: string
}): AstGrepInput {
  const pattern = args.pattern?.trim() ?? ''
  const kind = args.kind?.trim() ?? ''
  const selector = args.selector?.trim() ?? ''
  if (pattern.length === 0 && kind.length === 0 && selector.length === 0) {
    throw new ToolArgsError(['at least one of pattern, kind, or selector must be a non-empty string'])
  }
  if (args.path !== undefined && args.path.trim().length === 0) throw new ToolArgsError(['path must be a non-empty string when given'])
  const include = args.include === '' ? undefined : args.include
  if (include !== undefined) validateInclude(include)
  return {
    ...pattern.length > 0 ? { pattern } : {},
    ...kind.length > 0 ? { kind } : {},
    ...selector.length > 0 ? { selector } : {},
    ...args.lang !== undefined ? { lang: args.lang } : {},
    ...args.path !== undefined ? { path: args.path } : {},
    ...include !== undefined ? { include } : {},
  }
}

/**
 * Build the fixed `ast-grep run` argv for one `ast_grep` call. Every
 * model-controlled value ({@link AstGrepInput.pattern}, `kind`, `selector`,
 * `lang`, `path`, `include`) is a plain argv element — no shell layer exists,
 * so no quoting applies; the flags ride in `--flag=value` form and the search
 * targets go behind `--`, so a leading-dash value can never be parsed as a
 * flag. `--json=compact` keeps the transport a single parseable JSON array and
 * `--color=never` keeps ANSI escapes out of it.
 *
 * @param input - the validated arguments.
 * @returns the complete ast-grep argument vector (excluding the binary itself).
 */
export function buildAstGrepCommand(input: AstGrepInput): string[] {
  const parts = ['run', '--json=compact', '--color=never']
  if (input.pattern !== undefined) parts.push(`--pattern=${input.pattern}`)
  if (input.kind !== undefined) parts.push(`--kind=${input.kind}`)
  if (input.selector !== undefined) parts.push(`--selector=${input.selector}`)
  if (input.lang !== undefined) parts.push(`--lang=${input.lang}`)
  if (input.include !== undefined) parts.push(`--globs=${input.include}`)
  parts.push('--')
  if (input.path !== undefined) parts.push(input.path)
  return parts
}

/** One raw `--json=compact` match record, narrowed from the parsed JSON. */
interface RawMatch {
  text?: unknown
  file?: unknown
  lines?: unknown
  range?: { start?: { line?: unknown } }
}

/**
 * The uniform malformed-output failure: raw ast-grep `--json=compact` is an
 * internal transport, so missing or invalid response fields cause a search
 * failure, not a partial result.
 */
function malformedOutput(detail: string, cause?: unknown): SearchError {
  return new SearchError(`ast_grep received malformed ast-grep --json output (${detail})`, 'SEARCH_FAILED', cause !== undefined ? { cause } : undefined)
}

/**
 * Parse the complete `ast-grep --json=compact` stdout into flat matches, in
 * output order. The transport is one JSON array of match records; anything
 * else (a non-array, a record missing its file, text, or line range) throws
 * {@link SearchError} `SEARCH_FAILED`.
 *
 * @param stdout - the complete raw ast-grep stdout.
 * @returns the flat matches; empty for an empty array.
 */
export function parseAstGrepMatches(stdout: string): AstGrepMatch[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch (error: unknown) {
    throw malformedOutput('the output is not JSON', error)
  }
  if (!Array.isArray(parsed)) throw malformedOutput('the output is not a JSON array')
  const matches: AstGrepMatch[] = []
  for (const entry of parsed) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) throw malformedOutput('a match record is not an object')
    const record = entry as RawMatch
    if (typeof record.text !== 'string') throw malformedOutput('a match record has no text')
    if (typeof record.file !== 'string') throw malformedOutput('a match record has no file')
    if (typeof record.lines !== 'string') throw malformedOutput('a match record has no line content')
    const startLine = record.range?.start?.line
    if (typeof startLine !== 'number') throw malformedOutput('a match record has no start line')
    matches.push({ path: record.file, lineNumber: startLine + 1, text: record.text, line: record.lines.replace(/\r?\n$/u, '') })
  }
  return matches
}

/**
 * Group flat matches by file (first-seen order) into the model-facing body:
 * each file's display path, then one `Line N: <text>` row per match. The match
 * is the matched AST node, which may span several lines; its first line is
 * reported and the node text follows.
 *
 * @param matches - the flat matches to render.
 * @returns the grouped body text.
 */
export function formatAstGrepMatches(matches: AstGrepMatch[]): string {
  const byFile = new Map<string, AstGrepMatch[]>()
  for (const match of matches) {
    const group = byFile.get(match.path)
    if (group !== undefined) group.push(match)
    else byFile.set(match.path, [match])
  }
  const sections: string[] = []
  for (const [path, group] of byFile) {
    sections.push(`${path}\n${group.map(m => `Line ${m.lineNumber}: ${m.text}`).join('\n')}`)
  }
  return sections.join('\n\n')
}

/** `match` / `matches` for a count. */
function matchNoun(count: number): string {
  return count === 1 ? 'match' : 'matches'
}

/**
 * Format the model-facing `ast_grep` result: a found-count header, the retained
 * matches grouped by file, then — when the result was capped — a footer
 * carrying either the formatted-spill recovery locator or the
 * could-not-save explanation. The omitted count is a budget fact: the search
 * itself completed.
 *
 * @param retained - the retention outcome over every parsed match.
 * @param spillRef - the saved complete-result reference, or `undefined` when unsaved.
 * @returns the model-facing text.
 */
export function formatAstGrepOutput(retained: RetainedItems<AstGrepMatch>, spillRef: SpillRef | undefined): string {
  const header = retained.truncated
    ? `Found ${retained.kept} of ${retained.seen} matches`
    : `Found ${retained.seen} ${matchNoun(retained.seen)}`
  const body = formatAstGrepMatches(retained.items)
  if (!retained.truncated) return `${header}\n\n${body}`
  const recovery = spillRef !== undefined
    ? `Full ast-grep result stored at: ${spillRef.locator}. ${spillRef.retrievalHint}`
    : 'The complete result could not be saved; narrow pattern, path, or include to see more.'
  return `${header}\n\n${body}\n\n(${recovery})`
}

/** Format one already-retained match list for the Native surface. */
function formatRetained(retained: RetainedItems<AstGrepMatch>, spillRef?: SpillRef): string {
  if (retained.seen === 0) return 'No matches found'
  return formatAstGrepOutput(retained, spillRef)
}

/**
 * Pending-call presentation: a search card titled by the pattern (or kind /
 * selector) and target. An exact empty include contributes no filter suffix.
 *
 * @param args - the raw tool arguments; `pattern`, `kind`, `selector`, `path`, and `include` feed the title.
 * @returns the generic card view (`kind: 'search'`) shown while the call runs.
 */
export function presentAstGrepCall(args: {
  pattern?: string
  kind?: string
  selector?: string
  path?: string
  include?: string
}): GenericCallView {
  const subject = args.pattern ?? args.kind ?? args.selector ?? ''
  const where = args.path !== undefined ? ` in ${args.path}` : ''
  const filter = args.include !== undefined && args.include !== '' ? ` (${args.include})` : ''
  return { card: 'generic', title: `Ast grep ${subject}${where}${filter}`, kind: 'search', rawInput: subject }
}

/**
 * Completed-call presentation: the search card projected from the result's
 * `presentationMeta` (matches grouped by file, with the truncation signal). A UI
 * without a search card falls back to the raw `tool/result` content, so the view
 * carries no result text of its own. Malformed or absent metadata (an obsolete
 * or hand-edited replayed log) falls back to the generic card.
 *
 * @param _args - the raw tool arguments; unused, the view derives from the result.
 * @param result - the final model-facing tool result carrying the projected metadata.
 * @returns the search card view, or `undefined` for the generic fallback.
 */
export function presentAstGrepResult(_args: unknown, result: ToolResult): SearchResultView | undefined {
  if (result.isError) return undefined
  const view = searchViewFromMeta(result.meta)
  if (view === undefined || view.shape !== 'matches') return undefined
  return view
}

/**
 * Register the `ast_grep` tool and its system-prompt guidance with the same
 * lifetime.
 *
 * @param ctx - the plugin context; registrations are effects scoped to it, and
 *   execution uses its `subprocess` service.
 * @param caps - the deployment's resolved ast_grep caps (plugin config after defaulting).
 */
export function applyAstGrepTool(ctx: Context, caps: AstGrepToolCaps): void {
  const tool = defineTool({
    name: 'ast_grep',
    guidance: {
      order: 'TOOL_AST_GREP',
      text: 'Use the ast_grep tool — not shell grep — to search code by AST pattern: it matches code structure, so a pattern like `console.log($MSG)` finds every call regardless of formatting. Use grep for plain text and read on a matched file when you need surrounding context.',
      retirement: 'The ast_grep tool is no longer available. Its guidance no longer applies.',
    },
    description: 'Search code by AST pattern with ast-grep. Match a code pattern (e.g. "console.log($MSG)"), an AST kind, '
      + 'or a pattern sub-part; matches are returned grouped by file with the matched node text. '
      + `Returns up to ${caps.maxMatches} matches; a larger result reports where the complete match list was saved.`,
    parameters: {
      pattern: { type: 'string', description: 'AST pattern to match, e.g. "console.log($MSG)". Meta-variables: $X matches one node, $$$X matches zero or more. At least one of pattern, kind, or selector is required.' },
      kind: { type: 'string', description: 'AST node kind to match, e.g. "if_statement". At least one of pattern, kind, or selector is required.' },
      selector: { type: 'string', description: 'AST kind of the pattern sub-part that is the actual matcher, e.g. "call_expression". Requires pattern. At least one of pattern, kind, or selector is required.' },
      lang: { type: 'string', description: 'Language of the pattern (e.g. "typescript", "python"). Inferred from the file extension when omitted.' },
      path: { type: 'string', description: 'File or directory to search. Defaults to the session workspace; a relative path resolves against it.' },
      include: { type: 'string', description: 'One glob filter for which files to search (e.g. "*.ts", "*.{js,jsx}"). Not a list; negation is not supported.' },
    },
    timeoutMs: caps.timeoutMs,
    host: 'bound',
    // Matches record no file observation; over-cap spilling runs in model-ordered post-execute.
    isConcurrencySafe: () => true,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          matches: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                path: { type: 'string', required: true },
                lineNumber: { type: 'integer', required: true },
                text: { type: 'string', required: true },
                line: { type: 'string', required: true },
              },
            },
          },
          incomplete: {
            type: 'string',
            description: "ast-grep's diagnostics for what it could not search, present only when part of the search "
              + 'failed; the matches are everything ast-grep found in the paths it could search. Empty when ast-grep '
              + 'printed no diagnostics.',
          },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: withPartialDiagnostics(
          formatRetained(retainMatches(value.matches, caps.maxMatches, caps.maxLineBytes)),
          value.incomplete,
        ),
      }],
      presentationMeta: (_args, value) =>
        astGrepSearchMeta(retainMatches(value.matches, caps.maxMatches, caps.maxLineBytes), caps.maxMetaBytes),
    },
    async execute(args, exec) {
      const input = parseAstGrepArgs(args)
      const argv = buildAstGrepCommand(input)
      const run = await runAstGrep(ctx, exec, argv, caps.rawOutputMaxBytes, caps.graceMs, caps.stderrMaxBytes)

      const all: AstGrepMatch[] = []
      for (const raw of parseAstGrepMatches(run.stdout)) {
        const match: AstGrepMatch = {
          path: toWorkdirRelative(raw.path, run.workdir),
          lineNumber: raw.lineNumber,
          text: raw.text,
          line: raw.line,
        }
        all.push(match)
      }
      const outcome = classifySearchRun(run, all.length)
      if (outcome.error !== undefined) throw outcome.error
      return { matches: all, ...outcome.incomplete !== undefined ? { incomplete: outcome.incomplete } : {} }
    },
    presentCall: presentAstGrepCall,
    presentResult: presentAstGrepResult,
  })
  ctx.tools.register(tool)

  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    const value = acceptedDirectCallValue(tool, exec, result, decision) as AstGrepValue | undefined
    if (value === undefined) return decision
    const matches = value.matches
    if (matches.length <= caps.maxMatches) return decision
    // The spill artifact holds the COMPLETE result: preview each line, but keep
    // every match (no inline cap), so the recovery file is the full search.
    const previewedAll = matches.map(match => ({ ...match, line: previewLine(match.line, caps.maxLineBytes) }))
    const spillRef = await trySaveFormattedResult(
      ctx,
      exec,
      'ast-grep-results.txt',
      `Found ${matches.length} ${matchNoun(matches.length)}\n\n${formatAstGrepMatches(previewedAll)}`,
    )
    return {
      kind: 'accept',
      content: [{
        type: 'text',
        text: withPartialDiagnostics(
          formatRetained(retainMatches(matches, caps.maxMatches, caps.maxLineBytes), spillRef),
          value.incomplete,
        ),
      }],
      ...decision.additionalContexts !== undefined ? { additionalContexts: decision.additionalContexts } : {},
    }
  })
}
