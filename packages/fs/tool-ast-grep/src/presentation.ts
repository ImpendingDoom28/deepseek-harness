/**
 * Builds replayable ast_grep cards from the same retained results as the model text. Only text and
 * metadata survive serialization. Enforce the separate metadata byte limit and mark omissions because the
 * spill policy shrinks only text.
 * @see [How a search runs](../README.md#how-a-search-runs)
 * @module @deepseek-ai/dsh-tool-ast-grep/presentation
 */

import type {
  SearchFileMatches,
  SearchLineMatch,
  SearchResultView,
} from '@deepseek-ai/dsh-tools'
import type { RetainedItems } from '@deepseek-ai/dsh-output-retention'
import type { AstGrepMatch } from './search-core.ts'

/**
 * The retention fields a meta projection reads: the retained page, whether the
 * complete result was capped, and the pre-cap total. A full
 * {@link RetainedItems} (from `retainMatches`) satisfies this structural subset,
 * so a projection consumes it without a fake `kept`/`omitted`.
 */
type RetainedPage<T> = Pick<RetainedItems<T>, 'items' | 'truncated' | 'seen'>

/**
 * The `ast_grep` tool's private `tool/result` `meta` payload: the capped,
 * structured search result. Attached opaquely (as `JsonValue`) on the tool result
 * and persisted with the session log, so `presentResult` reproduces the search
 * card on replay. The `matches` shape carries the by-file groups; it carries the
 * pre-cap `total` and the `truncated` flag. The producing tool owns and narrows
 * this opaque shape.
 *
 * The member shapes use object-literal `type` aliases rather than the
 * {@link SearchFileMatches}/{@link SearchLineMatch} interfaces because only a type
 * alias is assignable to the `JsonValue` index signature `presentationMeta`
 * returns; the two are structurally identical, so the projected value still reads
 * back as a {@link SearchResultView}.
 */
export type SearchMeta = { shape: 'matches'; files: MetaFileMatches[]; truncated: boolean; total: number; omitted?: number }

/** One matched line in {@link SearchMeta} (the JSON-assignable form of {@link SearchLineMatch}). */
type MetaLineMatch = { lineNumber: number; line: string }

/** One file's grouped matches in {@link SearchMeta} (the JSON-assignable form of {@link SearchFileMatches}). */
type MetaFileMatches = { path: string; matches: MetaLineMatch[] }

/**
 * Group flat matches by file (first-seen order) into the structured by-file shape
 * a UI renders as expandable per-file groups. The grouping matches the
 * model-facing text grouping (`formatAstGrepMatches`), so card and text agree
 * about file order and membership.
 *
 * @param matches - the retained matches to group, in output order.
 * @returns one entry per file, in first-seen order.
 */
export function groupMatchesByFile(matches: AstGrepMatch[]): MetaFileMatches[] {
  const byFile = new Map<string, MetaLineMatch[]>()
  for (const match of matches) {
    const entry: MetaLineMatch = { lineNumber: match.lineNumber, line: match.line }
    const group = byFile.get(match.path)
    if (group !== undefined) group.push(entry)
    else byFile.set(match.path, [entry])
  }
  return Array.from(byFile, ([path, fileMatches]) => ({ path, matches: fileMatches }))
}

/** The serialized UTF-8 byte size of one meta payload (the size persisted and re-sent). */
function metaBytes(meta: SearchMeta): number {
  return Buffer.byteLength(JSON.stringify(meta), 'utf8')
}

/**
 * Drop trailing top-level items (file groups) until the serialized meta fits
 * `maxMetaBytes`, or at least one item remains. Each dropped item is counted in
 * `omitted` so the card's `truncated` flag and the model text stay honest about
 * what the card no longer shows.
 *
 * @param files - the by-file groups, in first-seen order.
 * @param truncated - whether the inline match cap already dropped matches.
 * @param total - the pre-cap match total.
 * @param maxMetaBytes - the serialized-meta byte budget.
 * @returns the meta payload, possibly with trailing groups dropped and `omitted` raised.
 */
function fitMeta(files: MetaFileMatches[], truncated: boolean, total: number, maxMetaBytes: number): SearchMeta & { omitted?: number } {
  let kept = files
  let meta: SearchMeta = { shape: 'matches', files: kept, truncated, total }
  let omitted = kept.length < files.length ? files.length - kept.length : 0
  // The smallest meta is one group carrying no lines; a single group with lines
  // can still exceed the budget. Keep at least one group so the card is never
  // empty, and accept an oversized single-group meta rather than dropping it.
  while (metaBytes(meta) > maxMetaBytes && kept.length > 1) {
    kept = kept.slice(0, -1)
    omitted += 1
    meta = { shape: 'matches', files: kept, truncated, total }
  }
  return omitted > 0 ? { ...meta, omitted } : meta
}

/**
 * Build the `ast_grep` tool's `presentationMeta` from the shared retained match
 * list. One `ItemRetainer` pass owns the inline cap and the per-line preview
 * (already applied by `retainMatches`), and this projection groups the retained
 * page by file — so the search card and the model-facing text agree about which
 * matches survived. The serialized-meta byte budget (`SEARCH_META_MAX_BYTES`)
 * bounds the persisted card: trailing file groups drop past it, and the dropped
 * count rides in `omitted` so the card stays honest.
 *
 * @param retained - the shared retention outcome over every parsed match.
 * @param maxMetaBytes - the serialized-meta byte budget.
 * @returns the opaque `presentationMeta` payload.
 */
export function astGrepSearchMeta<T extends AstGrepMatch>(
  retained: RetainedPage<T>,
  maxMetaBytes: number,
): SearchMeta & { omitted?: number } {
  const files = groupMatchesByFile(retained.items)
  return fitMeta(files, retained.truncated, retained.seen, maxMetaBytes)
}

/** Whether one value is a {@link MetaLineMatch} shape: a positive integer line and a string line. */
function isSearchLineMatch(value: unknown): value is SearchLineMatch {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return typeof record.lineNumber === 'number' && Number.isInteger(record.lineNumber) && record.lineNumber >= 1
    && typeof record.line === 'string'
}

/** Whether one value is a {@link MetaFileMatches} shape: a string path and a list of line matches. */
function isSearchFileMatches(value: unknown): value is SearchFileMatches {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return typeof record.path === 'string' && Array.isArray(record.matches) && record.matches.every(isSearchLineMatch)
}

/**
 * Project the `ast_grep` tool's raw persisted `meta` into the public
 * {@link SearchResultView} the UI reads. The producing tool owns the payload; this
 * reader narrows it without assuming it is well-formed. `undefined` means "not a
 * recognized search payload" and leaves the caller to its generic fallback.
 *
 * @param meta - the raw `tool/result` metadata from a replayed or live event.
 * @returns the search card view, or `undefined` for absent or malformed metadata.
 */
export function searchViewFromMeta(meta: unknown): SearchResultView | undefined {
  if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) return undefined
  const record = meta as Record<string, unknown>
  const { truncated, total } = record
  if (typeof truncated !== 'boolean' || typeof total !== 'number') return undefined
  if (record.shape === 'matches') {
    const { files } = record
    if (!Array.isArray(files) || !files.every(isSearchFileMatches)) return undefined
    return { card: 'search', shape: 'matches', files: files, truncated, total }
  }
  return undefined
}
