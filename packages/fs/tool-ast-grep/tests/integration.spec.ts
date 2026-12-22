/**
 * Integration tests: the REAL local subprocess service plus the PACKAGED
 * ast-grep binary (`@ast-grep/cli`), exercised through `executeToolFixture()`.
 * These verify the WORLD — actual files on disk are searched structurally,
 * hostile patterns stay inert (they are plain argv elements; there is no shell
 * layer to escape), and real ast-grep stderr classifies into the `SEARCH_*`
 * vocabulary. The binary ships inside the npm dependency, so the suite runs on
 * every platform without a system ast-grep install; the fake-service suite
 * (tools.spec.ts) carries the coverage gate.
 */
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'

import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { provideWorkingDirectoryFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import * as ToolAstGrep from '@deepseek-ai/dsh-tool-ast-grep'

const testToolSignal = new AbortController().signal

let dir: string
let ctx: Context

let callCounter = 0
function call(name: string, args: unknown, agentObj?: object) {
  return executeToolFixture(ctx, {
    signal: testToolSignal,
    callId: brandString<ToolCallId>(`it-${++callCounter}`),
    name,
    arguments: args,
    ...agentObj ? { agent: agentObj as never } : {},
  })
}

function text(result: { content: { type: string; text?: string }[] }): string {
  return result.content.filter(b => b.type === 'text').map(b => b.text).join('')
}

/** The fixture workspace as a session cwd, so relative paths resolve inside `dir`. */
const agent = () => ({ session: { header: { id: 'session-int', cwd: dir } } })

describe('ast_grep over the real subprocess service + the packaged ast-grep', () => {
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dsh-ast-grep-int-'))
    await mkdir(join(dir, 'src'), { recursive: true })
    await writeFile(join(dir, 'src', 'alpha.ts'), [
      'export function greet(name: string): string {',
      '  return "hello " + name;',
      '}',
      'const arrow = (x: number) => x * 2;',
      'class Foo {',
      '  bar() {',
      '    console.log("hello");',
      '  }',
      '}',
      '',
    ].join('\n'))
    await writeFile(join(dir, 'src', 'beta.ts'), 'function other() {\n  console.log("there");\n}\n')
    await writeFile(join(dir, 'notes.md'), 'console.log("in markdown")\n')

    ctx = new Context()
    provideWorkingDirectoryFixture(ctx)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolRegistry)
    await ctx.plugin(LocalSubprocessRuntime)
    await ctx.plugin(ToolAstGrep, {})
  })

  afterEach(async () => {
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true })
  })

  it('finds a structural match across files', async () => {
    const result = await call('ast_grep', { pattern: 'console.log($MSG)' }, agent())
    expect(result.isError).toBe(false)
    const body = text(result)
    expect(body).toContain('Found 3 matches')
    expect(body).toContain('src/alpha.ts')
    expect(body).toContain('src/beta.ts')
    expect(body).toContain('notes.md')
  })

  it('matches an AST kind', async () => {
    const result = await call('ast_grep', { kind: 'class_declaration' }, agent())
    expect(result.isError).toBe(false)
    expect(text(result)).toContain('src/alpha.ts')
    expect(text(result)).not.toContain('notes.md')
  })

  it('matches a pattern sub-part through a selector', async () => {
    // `console.log($MSG)` parses as one call_expression; the selector keeps
    // only that node shape, so over TypeScript files the result equals the
    // plain-pattern search (markdown parses differently and is excluded).
    const plain = await call('ast_grep', { pattern: 'console.log($MSG)', include: '*.ts' }, agent())
    const selected = await call('ast_grep', { pattern: 'console.log($MSG)', selector: 'call_expression', include: '*.ts' }, agent())
    expect(selected.isError).toBe(false)
    expect(text(selected)).toBe(text(plain))
    expect(text(selected)).toContain('src/alpha.ts')
  })

  it('filters files through one include glob', async () => {
    const result = await call('ast_grep', { pattern: 'console.log($MSG)', include: '*.ts' }, agent())
    expect(result.isError).toBe(false)
    const body = text(result)
    expect(body).toContain('src/alpha.ts')
    expect(body).not.toContain('notes.md')
  })

  it('searches a named path', async () => {
    const result = await call('ast_grep', { pattern: 'console.log($MSG)', path: 'src/beta.ts' }, agent())
    expect(result.isError).toBe(false)
    const body = text(result)
    expect(body).toContain('src/beta.ts')
    expect(body).not.toContain('notes.md')
  })

  it('keeps a hostile pattern inert (no shell layer exists)', async () => {
    // The pattern is a plain argv element: the shell metacharacters are inert
    // text ast-grep parses as (non-matching) code, and nothing is executed.
    const result = await call('ast_grep', { pattern: 'foo(); rm -rf /; echo $HOME' }, agent())
    expect(result.isError).toBe(false)
    expect(text(result)).toBe('No matches found')
  })

  it('reports no matches for a target that cannot match', async () => {
    // ast-grep exits 1 with `[]` for both no-match and unparseable patterns,
    // so both surface as the honest "No matches found" result.
    const result = await call('ast_grep', { pattern: 'nothing_matches_this($X)' }, agent())
    expect(result.isError).toBe(false)
    expect(text(result)).toBe('No matches found')
  })

  it('classifies a missing path as SEARCH_INVALID_PATTERN', async () => {
    const result = await call('ast_grep', { pattern: 'foo()', path: 'does-not-exist' }, agent())
    expect(result.isError).toBe(true)
    expect(result.error).toMatchObject({ info: { name: 'SearchError', code: 'SEARCH_INVALID_PATTERN' } })
  })

  it('classifies an unknown language as SEARCH_FAILED', async () => {
    const result = await call('ast_grep', { pattern: 'foo()', lang: 'klingonn' }, agent())
    expect(result.isError).toBe(true)
    expect(result.error).toMatchObject({ info: { name: 'SearchError', code: 'SEARCH_FAILED' } })
  })

  it('searches a path whose name begins with a dash', async () => {
    const dashed = join(dir, '-weird')
    await mkdir(dashed, { recursive: true })
    await writeFile(join(dashed, 'code.ts'), 'console.log("dashed");\n')
    const result = await call('ast_grep', { pattern: 'console.log($MSG)', path: '-weird' }, agent())
    expect(result.isError).toBe(false)
    const body = text(result)
    expect(body).toContain('-weird/code.ts')
    expect(body).toContain('console.log("dashed")')
  })

  it('relativizes absolute output paths to the session cwd', async () => {
    const result = await call('ast_grep', { pattern: 'console.log($MSG)', path: dir }, agent())
    expect(result.isError).toBe(false)
    const body = text(result)
    expect(body).toContain(`src${sep}alpha.ts`)
    expect(body).not.toContain(dir)
  })
})
