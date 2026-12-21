/**
 * Real-composition coverage for the max-tokens-continue guard. The guard is
 * product-visible: a capped turn must produce a durable, model-visible
 * "continue" prompt, so a hand-built `ctx.plugin(...)` suite cannot prove the
 * Loader-loaded plugin actually receives the root `session/event` and
 * `agent/status` dispatches. These tests boot a test-only cordis.yml through
 * the Loader (the only external inputs stubbed are the scripted mock adapter
 * and the module registry), then assert the durable JSONL artifact. The second
 * describe mirrors the timeout-policy real-load-path: the function plugin keeps
 * its `name`/`apply` shape through `unwrapExports` and boots over the
 * unwrapped module.
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import type { ModuleLoaderV2 } from '@deepseek-ai/cordis-plugin-loader'
import { brandString } from '@deepseek-ai/dsh-brand'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import * as MaxTokensContinue from '../src/index.ts'
import { MockAdapter, maxTokensResponse, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'

/** The spine modules the test-only cordis.yml resolves through the stubbed registry. */
const SPINE_MODULES = {
  '@deepseek-ai/dsh-llm': import('@deepseek-ai/dsh-llm'),
  '@deepseek-ai/dsh-session-store': import('@deepseek-ai/dsh-session-store'),
  '@deepseek-ai/dsh-session-data-persisted': import('@deepseek-ai/dsh-session-data-persisted'),
  '@deepseek-ai/dsh-session-projection': import('@deepseek-ai/dsh-session-projection'),
  '@deepseek-ai/dsh-system-prompt': import('@deepseek-ai/dsh-system-prompt'),
  '@deepseek-ai/dsh-tools': import('@deepseek-ai/dsh-tools'),
  '@deepseek-ai/dsh-tool-registry-native': import('@deepseek-ai/dsh-tool-registry-native'),
  '@deepseek-ai/dsh-agent': import('@deepseek-ai/dsh-agent'),
  '@deepseek-ai/dsh-agent-loop': import('@deepseek-ai/dsh-agent-loop'),
  '@deepseek-ai/dsh-session-persistence-jsonl': import('@deepseek-ai/dsh-session-persistence-jsonl'),
} as const

/** One spine module plus the guard, resolved by the stubbed registry. */
const GUARD_MODULES: Map<string, unknown> = new Map(
  [...Object.entries(SPINE_MODULES), ['@deepseek-ai/dsh-max-tokens-continue', MaxTokensContinue]] as [string, unknown][],
)

/** The spine rows every composition shares; the guard row is added per test. */
const SPINE_ROWS = [
  "- name: '@deepseek-ai/dsh-llm'",
  "- name: '@deepseek-ai/dsh-session-store'",
  "- name: '@deepseek-ai/dsh-session-data-persisted'",
  "- name: '@deepseek-ai/dsh-session-projection'",
  "- name: '@deepseek-ai/dsh-system-prompt'",
  "- name: '@deepseek-ai/dsh-tools'",
  "- name: '@deepseek-ai/dsh-tool-registry-native'",
  "- name: '@deepseek-ai/dsh-agent'",
  '- name: \'@deepseek-ai/dsh-session-persistence-jsonl\'',
  '  config:',
  "    root: '{{sessionsRoot}}'",
  '    compression: none',
  "- name: '@deepseek-ai/dsh-agent-loop'",
]

/** Boot the guard over the spine through the Loader and return the running context. */
async function bootGuard(sessionsRoot: string, configPath: string): Promise<Context> {
  const config = [...SPINE_ROWS, '- name: \'@deepseek-ai/dsh-max-tokens-continue\'', '']
    .join('\n')
    .replace('{{sessionsRoot}}', sessionsRoot.replaceAll('\\', '/'))
  await writeFile(configPath, config)
  const ctx = new Context()
  ctx.baseUrl = pathToFileURL(sessionsRoot).href + '/'
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  const modules: ModuleLoaderV2 = {
    version: 'v2',
    loadCache: new Map(),
    async import(specifier: string) {
      if (!GUARD_MODULES.has(specifier)) throw new Error('Unexpected Loader import: ' + specifier)
      return GUARD_MODULES.get(specifier)
    },
    register(): never { throw new Error('Unexpected module hook registration') },
    getOrCreateModuleJob(): never { throw new Error('Unexpected module job creation') },
    resolveSync(): never { throw new Error('Unexpected synchronous module resolution') },
    load(): never { throw new Error('Unexpected module load') },
  }
  ctx.loader.internal = modules
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
  await ctx.loader.await()
  return ctx
}

/** The durable user messages of a session, flattened to joined text + source. */
function userMessages(agent: Agent): { text: string; source: unknown }[] {
  return agent.session.snapshotEvents()
    .filter((event): event is SessionEvent<'user/message'> => event.type === 'user/message')
    .map(event => ({
      text: event.data.content.map(block => block.type === 'text' ? block.text : '').join('|'),
      source: event.data.source,
    }))
}

/** The `turn/end` reasons a session recorded. */
function turnEnds(agent: Agent): { kind: string }[] {
  return agent.session.snapshotEvents()
    .filter((event): event is SessionEvent<'turn/end'> => event.type === 'turn/end')
    .map(event => event.data.reason)
}

let root: string | undefined
let context: Context | undefined

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})

describe('max-tokens-continue real Loader composition', () => {
  it('queues one durable "continue" prompt when a turn ends at the output cap', async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-max-tokens-continue-loader-'))
    const sessionsRoot = join(root, 'sessions')
    const cwd = join(root, 'cwd')
    const configPath = join(root, 'cordis.yml')
    context = await bootGuard(sessionsRoot, configPath)
    const adapter = new MockAdapter([maxTokensResponse('first half'), textResponse('second half')])
    context.llm.registerAdapter(['mock'], adapter)
    const agent = await context.agentLoop.create(brandString<SessionId>('a1'), { provider: 'mock', model: 'mock' }, { cwd })

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    // The cap ended the first turn; the guard's prompt resumed it and the
    // second turn completed. No further request follows.
    expect(adapter.requests).toHaveLength(2)
    expect(turnEnds(agent)).toEqual([{ kind: 'max-tokens' }, { kind: 'completed' }])
    const prompts = userMessages(agent).filter(message => message.text === 'continue')
    expect(prompts).toEqual([{ text: 'continue', source: { kind: 'max-tokens-continue' } }])
    // The resume is reconstructable from the log: the second request carries it.
    expect(adapter.requests[1]!.messages.some(message =>
      message.role === 'user' && message.content.some(block => block.type === 'text' && block.text === 'continue'))).toBe(true)

    // Durable: the queued prompt reached the session's JSONL artifact.
    await context.sessions.flush(agent.session)
    const snapshot = await context.sessionPersistence.stat(agent.id)
    const location = snapshot?.location
    if (location?.kind !== 'jsonl') throw new Error('Expected a materialized JSONL artifact')
    const log = await readFile(location.path, 'utf8')
    const lines = log.trim().split('\n').map(line => JSON.parse(line) as { type?: string; data?: { source?: { kind?: string } } })
    const durablePrompts = lines.filter(line => line.type === 'user/message' && line.data?.source?.kind === 'max-tokens-continue')
    expect(durablePrompts).toHaveLength(1)
  })

  it('does not queue another prompt when a resumed turn caps again', async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-max-tokens-continue-loader-'))
    const sessionsRoot = join(root, 'sessions')
    const cwd = join(root, 'cwd')
    const configPath = join(root, 'cordis.yml')
    context = await bootGuard(sessionsRoot, configPath)
    // Two capped turns in a row: the guard queues one prompt, the resumed
    // turn ends max-tokens again (the cap is sticky) without a second prompt.
    const adapter = new MockAdapter([maxTokensResponse('first half'), maxTokensResponse('still cut off')])
    context.llm.registerAdapter(['mock'], adapter)
    const agent = await context.agentLoop.create(brandString<SessionId>('a1'), { provider: 'mock', model: 'mock' }, { cwd })

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    expect(adapter.requests).toHaveLength(2)
    expect(turnEnds(agent)).toEqual([{ kind: 'max-tokens' }, { kind: 'max-tokens' }])
    expect(userMessages(agent).filter(message => message.text === 'continue')).toHaveLength(1)
  })
})

describe('max-tokens-continue real-load-path guard', () => {
  it('has no default export and keeps name/apply through unwrapExports', () => {
    expect('default' in MaxTokensContinue).toBe(false)
    const loader = Object.create(Loader.prototype) as Loader
    const unwrapped = loader.unwrapExports(MaxTokensContinue) as Record<string, unknown>
    expect(unwrapped).toBe(MaxTokensContinue)
    expect(unwrapped.name).toBe('max-tokens-continue')
    expect(unwrapped.inject).toBeUndefined()
    expect(typeof unwrapped.apply).toBe('function')
  })

  it('boots over the unwrapped module and queues the resume prompt', async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-max-tokens-continue-load-path-'))
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(AgentLoop, {})
    const loader = Object.create(Loader.prototype) as Loader
    const unwrapped = loader.unwrapExports(MaxTokensContinue) as Parameters<Context['plugin']>[0]
    await ctx.plugin(unwrapped)
    const adapter = new MockAdapter([maxTokensResponse('first half'), textResponse('second half')])
    ctx.llm.registerAdapter(['mock'], adapter)
    const agent = await ctx.agentLoop.create(brandString<SessionId>('a1'), { provider: 'mock', model: 'mock' })

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    expect(adapter.requests).toHaveLength(2)
    expect(turnEnds(agent)).toEqual([{ kind: 'max-tokens' }, { kind: 'completed' }])
    expect(userMessages(agent).filter(message => message.text === 'continue')).toEqual([
      { text: 'continue', source: { kind: 'max-tokens-continue' } },
    ])
    context = ctx
  })
})
