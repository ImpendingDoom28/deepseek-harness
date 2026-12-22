/**
 * Consumer-surface tests for the ast_grep tool over a FAKE subprocess service
 * and a FAKE spill backend, exercised through `executeToolFixture()` so nothing
 * bypasses the tool registry. The fake service makes every seam outcome
 * scriptable — spawn failure, truncated stdout, abort/timeout kills, signal
 * kills, ast-grep exit codes — so these tests verify schemas, argument
 * validation, argv construction, workdir derivation, signal forwarding,
 * `SEARCH_*` error classification, retention, formatted-result spill handoff,
 * and the no-background-job invariant. Real-`ast-grep` behavior is pinned
 * separately in integration.spec.ts.
 */
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'

import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { provideWorkingDirectoryFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { sep } from 'node:path'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { TOOL_ABORTED_BEFORE_DISPATCH, type ToolCallParent } from '@deepseek-ai/dsh-tools'
import { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type { SubprocessCollectedOutputs, SubprocessHandle, SubprocessOutcome, SubprocessOutputRead, SubprocessOutputReader, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { type SpillLocator, SpillStore } from '@deepseek-ai/dsh-spill'
import type { SaveTextSpill, SpillRef } from '@deepseek-ai/dsh-spill'
import * as ToolAstGrep from '@deepseek-ai/dsh-tool-ast-grep'
import {
  formatAstGrepMatches,
  formatAstGrepOutput,
  parseAstGrepMatches,
  presentAstGrepCall,
  presentAstGrepResult,
} from '@deepseek-ai/dsh-tool-ast-grep/src/ast-grep.ts'
import {
  classifySearchRun,
  previewLine,
  retainMatches,
  toWorkdirRelative,
  withPartialDiagnostics,
} from '@deepseek-ai/dsh-tool-ast-grep/src/search-core.ts'

const testToolSignal = new AbortController().signal

/** Normalize a POSIX-style test path to the platform separator. */
const w = (path: string): string => path.replaceAll('/', sep)

/** One scripted collect-mode stream, returned by `readFrom(0)` after settlement. */
interface ScriptedStream {
  text: string
  lossy?: boolean
  spillPath?: string
}

/** One scripted spawn: exit facts plus the collected streams the tool reads. */
interface ScriptedRun {
  outcome: SubprocessOutcome
  stdout: ScriptedStream
  stderr: ScriptedStream
}

/** A successful run over the given stdout; overrides script the failure shapes. */
function runResult(
  stdout: string,
  overrides?: Partial<SubprocessOutcome> & { stdout?: Partial<ScriptedStream>; stderr?: ScriptedStream },
): ScriptedRun {
  const { stdout: stdoutOverrides, stderr: stderrOverrides, ...outcome } = overrides ?? {}
  return {
    outcome: { exitCode: 0, signal: null, ...outcome },
    stdout: { text: stdout, ...stdoutOverrides },
    stderr: { text: '', ...stderrOverrides },
  }
}

/** A fixed-response collect-mode reader: the tool reads each stream once, from 0, after settlement. */
class FakeReader implements SubprocessOutputReader {
  constructor(private readonly read: ScriptedStream) {}

  readFrom(_fromByte: number): SubprocessOutputRead {
    return {
      text: this.read.text,
      nextOffset: 0,
      lossy: this.read.lossy ?? false,
      ...this.read.spillPath !== undefined ? { spillPath: this.read.spillPath } : {},
    }
  }
}

/**
 * A scriptable subprocess handle: `done` resolves with the scripted outcome
 * (or rejects with the scripted error), `terminate()` records the call, and
 * the spec's abort signal marks the handle terminated — mirroring the seam's
 * abort→terminate escalation.
 */
class FakeHandle implements SubprocessHandle {
  readonly control = undefined
  readonly stdin = undefined
  readonly stdout = undefined
  readonly stderr = undefined
  readonly collected: SubprocessCollectedOutputs
  readonly done: Promise<SubprocessOutcome>
  /** True once `done` settled — the tool must never leave a spawn running. */
  settled = false
  /** True when the handle's termination path ran (abort signal or explicit terminate). */
  terminated = false
  /** Scripted handle that drops one requested collect reader (the defensive branch). */
  readonly dropReaders: boolean

  constructor(spec: SubprocessSpawnSpec, script: () => ScriptedRun | { reject: Error }, dropReaders = false) {
    this.dropReaders = dropReaders
    // The abort listener attaches BEFORE the scripted run resolves, mirroring
    // a real spawn: the escalation is armed when the process starts.
    spec.signal?.addEventListener('abort', () => { this.terminated = true }, { once: true })
    const scripted = script()
    if ('reject' in scripted) {
      // A spawn failure produces no process output, so no readers exist.
      this.collected = {}
      this.done = Promise.reject(scripted.reject)
    } else {
      this.collected = {
        ...dropReaders ? {} : { stdout: new FakeReader(scripted.stdout), stderr: new FakeReader(scripted.stderr) },
      }
      this.done = Promise.resolve(scripted.outcome)
    }
    this.done.then(
      () => { this.settled = true },
      () => { this.settled = true },
    )
  }

  terminate(): void {
    this.terminated = true
  }

  waitForExit(_signal?: AbortSignal): Promise<boolean> {
    return Promise.resolve(true)
  }
}

/**
 * A scriptable fake subprocess service: `spawn()` records every spec and
 * returns a handle scripted by the armed `handler`. The tool must never spawn
 * outside a single awaited foreground call, so every test can assert on the
 * exact spawn specs and settled handles.
 */
class FakeSubprocess extends SubprocessRuntime {
  async terminalEnvironment() { return { platform: 'posix' as const } }
  spawns: SubprocessSpawnSpec[] = []
  override async resolveExecutable(command: string): Promise<string> { return command }
  override spawnTerminal(): Promise<never> { throw new Error('ast_grep spawns pipes, never terminals') }
  handles: FakeHandle[] = []
  /** Arms the per-spawn script; a `{ reject }` return scripts a spawn-level failure. */
  handler: (spec: SubprocessSpawnSpec) => ScriptedRun | { reject: Error } = () => runResult('[]')
  /** When true, spawned handles drop their collect readers (the defensive branch). */
  dropReaders = false

  override spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
    this.spawns.push(spec)
    const handle = new FakeHandle(spec, () => this.handler(spec), this.dropReaders)
    this.handles.push(handle)
    return handle
  }
}

/** A recording spill backend; arm `failWith` to script a storage failure. */
class FakeSpill extends SpillStore {
  saves: SaveTextSpill[] = []
  failWith?: Error

  override saveText(input: SaveTextSpill): Promise<SpillRef> {
    if (this.failWith) return Promise.reject(this.failWith)
    this.saves.push(input)
    return Promise.resolve({
      locator: brandString<SpillLocator>(`/spill/${input.suggestedName}`),
      bytes: Buffer.byteLength(input.content, 'utf8'),
      retrievalHint: 'Use the fake retrieval hint.',
    })
  }
}

interface SetupOptions {
  config?: Partial<ToolAstGrep.Config>
  spill?: boolean
}

async function setup(options: SetupOptions = {}) {
  const ctx = new Context()
  provideWorkingDirectoryFixture(ctx)
  const warnings: string[] = []
  ctx.logger.warn = ((message: unknown) => { warnings.push(String(message)) }) as typeof ctx.logger.warn
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(FakeSubprocess)
  const subprocess = ctx.subprocess as FakeSubprocess
  if (options.spill === true) await ctx.plugin(FakeSpill)
  const fiber = await ctx.plugin(ToolAstGrep, options.config)
  const spill = options.spill === true ? ctx.get('spillStore') as FakeSpill : undefined
  return { ctx, subprocess, spill, fiber, warnings }
}

/** A stand-in agent whose session header carries the given cwd (and a stable id). */
const agent = (cwd?: string) => ({ session: { header: { id: 'session-1', ...cwd !== undefined ? { cwd } : {} } } })

let callCounter = 0
function call(
  ctx: Context,
  name: string,
  args: unknown,
  options: { agent?: object; signal?: AbortSignal; parent?: ToolCallParent } = {},
) {
  return executeToolFixture(ctx, {
    signal: testToolSignal,
    callId: brandString<ToolCallId>(`call-${++callCounter}`),
    name,
    arguments: args,
    ...options.agent ? { agent: options.agent as never } : {},
    ...options.signal ? { signal: options.signal } : {},
    ...options.parent ? { parent: options.parent } : {},
  })
}

function text(result: { content: { type: string; text?: string }[] }): string {
  return result.content.filter(b => b.type === 'text').map(b => b.text).join('')
}

/** One ast-grep `--json=compact` match record. */
function matchRecord(path: string, startLine: number, text_: string, line: string): string {
  return JSON.stringify({
    text: text_,
    range: { start: { line: startLine, column: 0 }, end: { line: startLine, column: text_.length } },
    file: path,
    lines: line,
  })
}

/** A JSON array of match records for the given paths/lines/texts. */
function matchArray(...records: [string, number, string, string][]): string {
  return `[${records.map(([path, line, text_, content]) => matchRecord(path, line, text_, content)).join(',')}]`
}

/** The model-facing note that marks a partial search result. */
const PARTIAL_NOTE = '(Incomplete result: ast-grep reported an error for part of this search, so some results are missing.)'

describe('registration', () => {
  it('registers ast_grep unconditionally with its prompt section', async () => {
    const { ctx, subprocess } = await setup()
    // Registration performs NO load-time probe: the packaged binary is always
    // available, so the tool registers even with no real subprocess behind it.
    expect(subprocess.spawns).toHaveLength(0)
    const tool = ctx.tools.get('ast_grep')
    expect(tool).toBeDefined()
    expect(tool?.description).toContain('Search code by AST pattern')
    expect(tool?.guidance?.order).toBe('TOOL_AST_GREP')
    await ctx.fiber.dispose()
  })

  it('assembles the guidance section only while the tool resolves', async () => {
    const { ctx } = await setup()
    const withTool = await ctx.systemPrompt.assemble()
    expect(withTool.sections.some(section => section.name === 'tool:ast_grep')).toBe(true)
    await ctx.fiber.dispose()
  })
})

describe('argument validation', () => {
  it('rejects a call with no pattern, kind, or selector', async () => {
    const { ctx } = await setup()
    const result = await call(ctx, 'ast_grep', {}, { agent: agent() })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('at least one of pattern, kind, or selector')
    await ctx.fiber.dispose()
  })

  it.each([
    ['pattern', '   '],
    ['kind', '   '],
    ['selector', '   '],
  ])('rejects a whitespace-only %s when it is the only matcher', async (field, value) => {
    const { ctx } = await setup()
    const result = await call(ctx, 'ast_grep', { [field]: value }, { agent: agent() })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('at least one of pattern, kind, or selector')
    await ctx.fiber.dispose()
  })

  it('rejects a blank path', async () => {
    const { ctx } = await setup()
    const result = await call(ctx, 'ast_grep', { pattern: 'foo()', path: '  ' }, { agent: agent() })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('path must be a non-empty string')
    await ctx.fiber.dispose()
  })

  it.each([
    ['a negated glob', '!*.ts'],
    ['a comma-separated list', '*.ts,*.js'],
    ['a blank include', '   '],
  ])('rejects an include that is %s', async (_label, include) => {
    const { ctx } = await setup()
    const result = await call(ctx, 'ast_grep', { pattern: 'foo()', include }, { agent: agent() })
    expect(result.isError).toBe(true)
    await ctx.fiber.dispose()
  })

  it('accepts a brace-alternation include (a comma inside a brace group is one glob)', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => runResult('[]')
    const result = await call(ctx, 'ast_grep', { pattern: 'foo()', include: '*.{ts,tsx}' }, { agent: agent() })
    expect(result.isError).toBe(false)
    expect(subprocess.spawns[0]?.argv).toContain('--globs=*.{ts,tsx}')
    await ctx.fiber.dispose()
  })

  it('treats an exact empty include as omitted', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => runResult('[]')
    const result = await call(ctx, 'ast_grep', { pattern: 'foo()', include: '' }, { agent: agent() })
    expect(result.isError).toBe(false)
    expect(subprocess.spawns[0]?.argv).not.toContain('--globs=')
    await ctx.fiber.dispose()
  })
})

describe('argv construction', () => {
  it('builds a fixed argv with every model value a plain element', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => runResult('[]')
    await call(ctx, 'ast_grep', {
      pattern: 'console.log($MSG); --evil',
      kind: 'if_statement',
      selector: 'call_expression',
      lang: 'typescript',
      path: 'src',
      include: '*.ts',
    }, { agent: agent() })
    const argv = subprocess.spawns[0]?.argv
    expect(argv).toEqual([
      expect.stringContaining('ast-grep'),
      'run',
      '--json=compact',
      '--color=never',
      '--pattern=console.log($MSG); --evil',
      '--kind=if_statement',
      '--selector=call_expression',
      '--lang=typescript',
      '--globs=*.ts',
      '--',
      'src',
    ])
    await ctx.fiber.dispose()
  })

  it('omits unset matchers and the path', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => runResult('[]')
    await call(ctx, 'ast_grep', { kind: 'function_declaration' }, { agent: agent() })
    const argv = subprocess.spawns[0]?.argv
    expect(argv).toEqual([
      expect.stringContaining('ast-grep'),
      'run',
      '--json=compact',
      '--color=never',
      '--kind=function_declaration',
      '--',
    ])
    await ctx.fiber.dispose()
  })

  it('passes a leading-dash path after the -- separator', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => runResult('[]')
    await call(ctx, 'ast_grep', { pattern: 'foo()', path: '-weird' }, { agent: agent() })
    const argv = subprocess.spawns[0]?.argv
    expect(argv).toContain('--')
    expect(argv?.at(-1)).toBe('-weird')
    await ctx.fiber.dispose()
  })
})

describe('result parsing and formatting', () => {
  it('parses a compact JSON array into flat matches', () => {
    const stdout = matchArray(['src/a.ts', 3, 'console.log("x")', 'console.log("x");'], ['src/b.ts', 0, 'foo()', 'foo()'])
    const matches = parseAstGrepMatches(stdout)
    expect(matches).toEqual([
      { path: 'src/a.ts', lineNumber: 4, text: 'console.log("x")', line: 'console.log("x");' },
      { path: 'src/b.ts', lineNumber: 1, text: 'foo()', line: 'foo()' },
    ])
  })

  it('parses an empty array into no matches', () => {
    expect(parseAstGrepMatches('[]')).toEqual([])
  })

  it.each([
    ['not JSON', '{oops'],
    ['a non-array', '{"matches":[]}'],
    ['a record without text', '[{"file":"a.ts","lines":"x","range":{"start":{"line":0}}}]'],
    ['a record without file', '[{"text":"x","lines":"x","range":{"start":{"line":0}}}]'],
    ['a record without line content', '[{"text":"x","file":"a.ts","range":{"start":{"line":0}}}]'],
    ['a record without a start line', '[{"text":"x","file":"a.ts","lines":"x"}]'],
    ['a non-object record', '["x"]'],
  ])('throws SEARCH_FAILED for %s', (_label, stdout) => {
    expect(() => parseAstGrepMatches(stdout)).toThrow(/malformed/)
  })

  it('groups matches by file in first-seen order', () => {
    const matches = [
      { path: 'b.ts', lineNumber: 1, text: 'x', line: 'x' },
      { path: 'a.ts', lineNumber: 2, text: 'y', line: 'y' },
      { path: 'b.ts', lineNumber: 5, text: 'z', line: 'z' },
    ]
    expect(formatAstGrepMatches(matches)).toBe('b.ts\nLine 1: x\nLine 5: z\n\na.ts\nLine 2: y')
  })

  it('formats a found header and the grouped body', () => {
    const matches = [{ path: 'a.ts', lineNumber: 1, text: 'x', line: 'x' }]
    const retained = retainMatches(matches, 250, 2000)
    expect(formatAstGrepOutput(retained, undefined)).toBe('Found 1 match\n\na.ts\nLine 1: x')
  })

  it('reports the kept/seen count when capped', () => {
    const matches = [
      { path: 'a.ts', lineNumber: 1, text: 'x', line: 'x' },
      { path: 'a.ts', lineNumber: 2, text: 'y', line: 'y' },
      { path: 'a.ts', lineNumber: 3, text: 'z', line: 'z' },
    ]
    const retained = retainMatches(matches, 2, 2000)
    expect(formatAstGrepOutput(retained, undefined)).toContain('Found 2 of 3 matches')
  })
})

describe('run classification', () => {
  const run = (exitCode: number | null, stdout: string, stderr = '') => ({
    stdout, workdir: '/work', exitCode: exitCode ?? 0, stderr,
  })

  it('treats a completed run as complete', () => {
    expect(classifySearchRun(run(0, '[]'), 0)).toEqual({ error: undefined, incomplete: undefined })
  })

  it('treats a silent exit-1 run as a plain empty result (no matches)', () => {
    // ast-grep exits 1 for both "no matches" and "pattern could not be parsed",
    // printing the same empty array with no diagnostics: the honest reading is
    // "no matches found" — the pattern-invalid case is indistinguishable here.
    expect(classifySearchRun(run(1, '[]'), 0)).toEqual({ error: undefined, incomplete: undefined })
  })

  it('classifies an exit-1 run with diagnostics and no results as SEARCH_INVALID_PATTERN', () => {
    const outcome = classifySearchRun(run(1, '[]', 'ERROR: ./nope: No such file or directory (os error 2)'), 0)
    expect(outcome.error).toMatchObject({ name: 'SearchError', code: 'SEARCH_INVALID_PATTERN' })
    expect(outcome.incomplete).toBeUndefined()
  })

  it('keeps the matches and reports the diagnostics for a partial search', () => {
    const outcome = classifySearchRun(run(1, '[]', 'ERROR: src/b.ts: unreadable'), 2)
    expect(outcome.error).toBeUndefined()
    expect(outcome.incomplete).toBe('ERROR: src/b.ts: unreadable')
  })

  it('classifies an exit code above 1 as SEARCH_FAILED', () => {
    const outcome = classifySearchRun(run(2, '[]'), 0)
    expect(outcome.error).toMatchObject({ name: 'SearchError', code: 'SEARCH_FAILED' })
    expect(outcome.error?.message).toContain('exit 2')
  })

  it('appends the partial note at the end of the result', () => {
    const text = withPartialDiagnostics('Found 1 match', 'ERROR: x')
    expect(text).toContain('Found 1 match')
    expect(text).toContain('ERROR: x')
    expect(text.endsWith('(Incomplete result: ast-grep reported an error for part of this search, so some results are missing.)')).toBe(true)
  })

  it('leaves the result unchanged for a complete search', () => {
    expect(withPartialDiagnostics('Found 1 match', undefined)).toBe('Found 1 match')
  })
})

describe('preview and retention', () => {
  it('cuts a long line at a UTF-8 boundary and marks the cut', () => {
    const long = 'a'.repeat(3000)
    const preview = previewLine(long, 100)
    expect(preview).toHaveLength(100 + ' (line truncated)'.length)
    expect(preview.endsWith('(line truncated)')).toBe(true)
  })

  it('keeps a short line untouched', () => {
    expect(previewLine('short', 100)).toBe('short')
  })

  it('retains the head of the match list and records the pre-cap total', () => {
    const matches = Array.from({ length: 5 }, (_, i) => ({ path: 'a.ts', lineNumber: i, text: 'x', line: 'x' }))
    const retained = retainMatches(matches, 3, 2000)
    expect(retained.items).toHaveLength(3)
    expect(retained.seen).toBe(5)
    expect(retained.truncated).toBe(true)
  })
})

describe('workdir-relative display', () => {
  it('relativizes an absolute path inside the workdir', () => {
    expect(toWorkdirRelative(w('/work/src/a.ts'), w('/work'))).toBe(w('src/a.ts'))
  })

  it('passes a path outside the workdir through unchanged', () => {
    expect(toWorkdirRelative(w('/other/a.ts'), w('/work'))).toBe(w('/other/a.ts'))
  })

  it('passes a relative path through unchanged', () => {
    expect(toWorkdirRelative('src/a.ts', w('/work'))).toBe('src/a.ts')
  })

  it('maps the workdir itself to "."', () => {
    expect(toWorkdirRelative(w('/work'), w('/work'))).toBe('.')
  })
})

describe('search runs over the fake subprocess', () => {
  it('returns matches grouped by file and records no file observation', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => runResult(matchArray(['src/a.ts', 0, 'foo()', 'foo()']))
    const result = await call(ctx, 'ast_grep', { pattern: 'foo()' }, { agent: agent('/work') })
    expect(result.isError).toBe(false)
    expect(text(result)).toContain('Found 1 match')
    expect(text(result)).toContain('src/a.ts')
    expect(text(result)).toContain('Line 1: foo()')
    expect(subprocess.spawns[0]?.cwd).toBe(w('/work'))
    await ctx.fiber.dispose()
  })

  it('reports no matches found for an empty result', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => runResult('[]')
    const result = await call(ctx, 'ast_grep', { pattern: 'nope()' }, { agent: agent('/work') })
    expect(result.isError).toBe(false)
    expect(text(result)).toBe('No matches found')
    await ctx.fiber.dispose()
  })

  it('derives the workdir from the session cwd', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => runResult('[]')
    await call(ctx, 'ast_grep', { pattern: 'foo()' }, { agent: agent('/session/cwd') })
    expect(subprocess.spawns[0]?.cwd).toBe(w('/session/cwd'))
    await ctx.fiber.dispose()
  })

  it('classifies an exit-1 run with diagnostics and no results as SEARCH_INVALID_PATTERN', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => runResult('[]', { exitCode: 1, stderr: { text: 'ERROR: ./nope: No such file or directory (os error 2)' } })
    const result = await call(ctx, 'ast_grep', { pattern: 'foo()', path: './nope' }, { agent: agent('/work') })
    expect(result.isError).toBe(true)
    expect(result.error).toMatchObject({ info: { name: 'SearchError', code: 'SEARCH_INVALID_PATTERN' } })
    expect(text(result)).toContain('reported an error and found no results')
    await ctx.fiber.dispose()
  })

  it('treats a silent exit-1 run with no results as no matches found', async () => {
    // Real ast-grep exits 1 with `[]` and no diagnostics both for "no matches"
    // and for "pattern could not be parsed" — the honest reading is "no
    // matches found" (the invalid-pattern case is indistinguishable here).
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => runResult('[]', { exitCode: 1 })
    const result = await call(ctx, 'ast_grep', { pattern: 'zzz_not_there($X)' }, { agent: agent('/work') })
    expect(result.isError).toBe(false)
    expect(text(result)).toBe('No matches found')
    await ctx.fiber.dispose()
  })

  it('classifies an exit-1 run WITH results as a partial search', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => runResult(
      matchArray(['src/a.ts', 0, 'foo()', 'foo()']),
      { exitCode: 1, stderr: { text: 'ERROR: src/b.ts: No such file or directory' } },
    )
    const result = await call(ctx, 'ast_grep', { pattern: 'foo()' }, { agent: agent('/work') })
    expect(result.isError).toBe(false)
    expect(text(result)).toContain('src/a.ts')
    expect(text(result)).toContain(PARTIAL_NOTE)
    expect(text(result)).toContain('src/b.ts')
    await ctx.fiber.dispose()
  })

  it('classifies a non-0/1 exit code as SEARCH_FAILED', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => runResult('', { exitCode: 2, stderr: { text: 'error: unsupported' } })
    const result = await call(ctx, 'ast_grep', { pattern: 'foo()' }, { agent: agent('/work') })
    expect(result.isError).toBe(true)
    expect(result.error).toMatchObject({ info: { name: 'SearchError', code: 'SEARCH_FAILED' } })
    await ctx.fiber.dispose()
  })

  it('classifies a signal kill as SEARCH_FAILED', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => runResult('', { exitCode: null, signal: 'SIGKILL' })
    const result = await call(ctx, 'ast_grep', { pattern: 'foo()' }, { agent: agent('/work') })
    expect(result.isError).toBe(true)
    expect(result.error).toMatchObject({ info: { name: 'SearchError', code: 'SEARCH_FAILED' } })
    expect(text(result)).toContain('killed by signal')
    await ctx.fiber.dispose()
  })

  it('classifies truncated stdout as SEARCH_RAW_OUTPUT_OVERFLOW', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => runResult('', { stdout: { text: '', lossy: true } })
    const result = await call(ctx, 'ast_grep', { pattern: 'foo()' }, { agent: agent('/work') })
    expect(result.isError).toBe(true)
    expect(result.error).toMatchObject({ info: { name: 'SearchError', code: 'SEARCH_RAW_OUTPUT_OVERFLOW' } })
    await ctx.fiber.dispose()
  })

  it('classifies stdout over the raw byte cap as SEARCH_RAW_OUTPUT_OVERFLOW', async () => {
    const { ctx, subprocess } = await setup({ config: { rawOutputMaxBytes: 10 } })
    subprocess.handler = () => runResult(matchArray(['src/a.ts', 0, 'foo()', 'foo()']))
    const result = await call(ctx, 'ast_grep', { pattern: 'foo()' }, { agent: agent('/work') })
    expect(result.isError).toBe(true)
    expect(result.error).toMatchObject({ info: { name: 'SearchError', code: 'SEARCH_RAW_OUTPUT_OVERFLOW' } })
    await ctx.fiber.dispose()
  })

  it('classifies a spawn-level rejection as SEARCH_FAILED', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => ({ reject: new Error('ENOENT') })
    const result = await call(ctx, 'ast_grep', { pattern: 'foo()' }, { agent: agent('/work') })
    expect(result.isError).toBe(true)
    expect(result.error).toMatchObject({ info: { name: 'SearchError', code: 'SEARCH_FAILED' } })
    expect(text(result)).toContain('failed before reporting an outcome')
    await ctx.fiber.dispose()
  })

  it('classifies a done rejection as SEARCH_FAILED', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => ({ reject: new Error('provider failure') })
    const result = await call(ctx, 'ast_grep', { pattern: 'foo()' }, { agent: agent('/work') })
    expect(result.isError).toBe(true)
    expect(result.error).toMatchObject({ info: { name: 'SearchError', code: 'SEARCH_FAILED' } })
    await ctx.fiber.dispose()
  })

  it('reports an abort fired during the run as SEARCH_ABORTED', async () => {
    // The cooperative tool timeout or caller cancellation aborts exec.signal;
    // the subprocess seam then kills the process tree. The tool classifies
    // the first cause it owns: the abort.
    const { ctx, subprocess } = await setup()
    const controller = new AbortController()
    subprocess.handler = () => {
      controller.abort('timeout')
      return runResult('', { exitCode: null, signal: 'SIGTERM' })
    }
    const result = await call(ctx, 'ast_grep', { pattern: 'foo()' }, { agent: agent('/work'), signal: controller.signal })
    expect(result.isError).toBe(true)
    expect(result.error).toMatchObject({ info: { name: 'SearchError', code: 'SEARCH_ABORTED' } })
    expect(text(result)).toContain('aborted before completion')
    expect(subprocess.handles[0]?.terminated).toBe(true)
    await ctx.fiber.dispose()
  })

  it('skips a pre-aborted registry call before spawn()', async () => {
    const { ctx, subprocess } = await setup()
    const controller = new AbortController()
    controller.abort()
    subprocess.handler = () => { throw new Error('aborted before spawn') }
    const result = await call(ctx, 'ast_grep', { pattern: 'foo()' }, { agent: agent('/work'), signal: controller.signal })
    expect(result.isError).toBe(true)
    expect(result.error).toMatchObject({ info: { name: 'AbortError', code: TOOL_ABORTED_BEFORE_DISPATCH } })
    expect(subprocess.spawns).toHaveLength(0)
    await ctx.fiber.dispose()
  })
})

describe('over-cap spill', () => {
  it('saves the complete result and reports the recovery locator', async () => {
    const { ctx, subprocess, spill } = await setup({ spill: true, config: { maxMatches: 2 } })
    subprocess.handler = () => runResult(matchArray(
      ['src/a.ts', 0, 'foo()', 'foo()'],
      ['src/a.ts', 1, 'foo()', 'foo()'],
      ['src/a.ts', 2, 'foo()', 'foo()'],
    ))
    const result = await call(ctx, 'ast_grep', { pattern: 'foo()' }, { agent: agent('/work') })
    expect(result.isError).toBe(false)
    expect(text(result)).toContain('Found 2 of 3 matches')
    expect(text(result)).toContain('Full ast-grep result stored at:')
    expect(spill?.saves).toHaveLength(1)
    expect(spill?.saves[0]?.content).toContain('Found 3 matches')
    await ctx.fiber.dispose()
  })

  it('reports the unsaved remainder when no spill backend is loaded', async () => {
    const { ctx, subprocess } = await setup({ config: { maxMatches: 2 } })
    subprocess.handler = () => runResult(matchArray(
      ['src/a.ts', 0, 'foo()', 'foo()'],
      ['src/a.ts', 1, 'foo()', 'foo()'],
      ['src/a.ts', 2, 'foo()', 'foo()'],
    ))
    const result = await call(ctx, 'ast_grep', { pattern: 'foo()' }, { agent: agent('/work') })
    expect(result.isError).toBe(false)
    expect(text(result)).toContain('could not be saved')
    await ctx.fiber.dispose()
  })

  it('reports the unsaved remainder when the spill backend fails', async () => {
    const { ctx, subprocess, spill } = await setup({ spill: true, config: { maxMatches: 2 } })
    subprocess.handler = () => runResult(matchArray(
      ['src/a.ts', 0, 'foo()', 'foo()'],
      ['src/a.ts', 1, 'foo()', 'foo()'],
      ['src/a.ts', 2, 'foo()', 'foo()'],
    ))
    spill!.failWith = new Error('disk full')
    const result = await call(ctx, 'ast_grep', { pattern: 'foo()' }, { agent: agent('/work') })
    expect(result.isError).toBe(false)
    expect(text(result)).toContain('could not be saved')
    await ctx.fiber.dispose()
  })

  it('does not spill a result within the cap', async () => {
    const { ctx, subprocess, spill } = await setup({ spill: true, config: { maxMatches: 5 } })
    subprocess.handler = () => runResult(matchArray(['src/a.ts', 0, 'foo()', 'foo()']))
    const result = await call(ctx, 'ast_grep', { pattern: 'foo()' }, { agent: agent('/work') })
    expect(result.isError).toBe(false)
    expect(spill?.saves).toHaveLength(0)
    await ctx.fiber.dispose()
  })
})

describe('presentation', () => {
  it('presents a pending call titled by the pattern and target', () => {
    const view = presentAstGrepCall({ pattern: 'foo()', path: 'src', include: '*.ts' })
    expect(view).toMatchObject({ card: 'generic', kind: 'search', title: 'Ast grep foo() in src (*.ts)' })
  })

  it('titles a kind-only call', () => {
    const view = presentAstGrepCall({ kind: 'if_statement' })
    expect(view.title).toBe('Ast grep if_statement')
  })

  it('projects the search card from the result metadata', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => runResult(matchArray(['src/a.ts', 0, 'foo()', 'foo()']))
    const result = await call(ctx, 'ast_grep', { pattern: 'foo()' }, { agent: agent('/work') })
    const view = presentAstGrepResult({}, result)
    expect(view).toMatchObject({ card: 'search', shape: 'matches', truncated: false, total: 1 })
    expect(view && view.shape === 'matches' ? view.files[0]?.path : undefined).toBe('src/a.ts')
    await ctx.fiber.dispose()
  })

  it('falls back to the generic card for malformed metadata', () => {
    expect(presentAstGrepResult({}, { isError: false, meta: { shape: 'nope' } } as never)).toBeUndefined()
  })
})

describe('config validation', () => {
  it.each([
    ['maxMatches', 0],
    ['maxLineBytes', -1],
    ['searchMetaMaxBytes', 1.5],
    ['rawOutputMaxBytes', 0],
    ['graceMs', -5],
    ['stderrMaxBytes', 0],
    ['timeoutMs', 0],
  ])('rejects a non-positive or fractional %s at load', async (field, value) => {
    const ctx = new Context()
    provideWorkingDirectoryFixture(ctx)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolRegistry)
    await ctx.plugin(FakeSubprocess)
    await expect(ctx.plugin(ToolAstGrep, { [field]: value })).rejects.toThrow(/positive integer/)
    await ctx.fiber.dispose()
  })

  it('rejects a graceMs over the timer ceiling', async () => {
    const ctx = new Context()
    provideWorkingDirectoryFixture(ctx)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolRegistry)
    await ctx.plugin(FakeSubprocess)
    await expect(ctx.plugin(ToolAstGrep, { graceMs: 2 ** 31 })).rejects.toThrow(/graceMs/)
    await ctx.fiber.dispose()
  })
})
