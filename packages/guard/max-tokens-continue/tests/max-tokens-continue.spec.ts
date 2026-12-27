/**
 * Behavior suite for the max-tokens-continue guard, driven through a real
 * agent loop against a scripted mock adapter (no network): a capped turn
 * queues exactly one durable "continue" prompt that resumes the reply, a
 * resumed turn that caps again does not queue a second prompt, a completed
 * turn never queues one, a human prompt clears the guard's per-session
 * state so the next cap resumes again, and the queued resume keeps the
 * Client's running flag true for the whole cap streak (no false idle).
 */
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId, SessionEvent } from '@deepseek-ai/dsh-session'
import * as MaxTokensContinue from '../src/index.ts'
import { MockAdapter, maxTokensResponse, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'

/** Boot the core spine + the guard; the caller registers its adapter and creates agents. */
async function harness(): Promise<Context> {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(AgentLoop, {})
  await ctx.plugin(MaxTokensContinue)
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

describe('max-tokens-continue', () => {
  it('queues one durable "continue" prompt when a turn ends at the output cap', async () => {
    const ctx = await harness()
    const adapter = new MockAdapter([maxTokensResponse('first half'), textResponse('second half')])
    ctx.llm.registerAdapter(['mock'], adapter)
    const agent = await ctx.agentLoop.create(brandString<SessionId>('a1'), { provider: 'mock', model: 'mock' })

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
  })

  it('does not queue another prompt when a resumed turn caps again', async () => {
    const ctx = await harness()
    // Two capped turns in a row: the guard queues one prompt, the resumed
    // turn ends max-tokens again (the cap is sticky) without a second prompt.
    const adapter = new MockAdapter([maxTokensResponse('first half'), maxTokensResponse('still cut off')])
    ctx.llm.registerAdapter(['mock'], adapter)
    const agent = await ctx.agentLoop.create(brandString<SessionId>('a1'), { provider: 'mock', model: 'mock' })

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    expect(adapter.requests).toHaveLength(2)
    expect(turnEnds(agent)).toEqual([{ kind: 'max-tokens' }, { kind: 'max-tokens' }])
    expect(userMessages(agent).filter(message => message.text === 'continue')).toHaveLength(1)
  })

  it('never queues a prompt when a turn completes', async () => {
    const ctx = await harness()
    const adapter = new MockAdapter([textResponse('done')])
    ctx.llm.registerAdapter(['mock'], adapter)
    const agent = await ctx.agentLoop.create(brandString<SessionId>('a1'), { provider: 'mock', model: 'mock' })

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    expect(adapter.requests).toHaveLength(1)
    expect(turnEnds(agent)).toEqual([{ kind: 'completed' }])
    expect(userMessages(agent).filter(message => message.text === 'continue')).toHaveLength(0)
  })

  it('resumes again after a human prompt cleared the capped-turn record', async () => {
    const ctx = await harness()
    // The first cap queues one prompt. A human prompt then starts a fresh
    // turn; its cap queues a second prompt, because the human prompt reset
    // the per-session record.
    const adapter = new MockAdapter([
      maxTokensResponse('first half'),
      textResponse('second half'),
      maxTokensResponse('cut off again'),
      textResponse('finally done'),
    ])
    ctx.llm.registerAdapter(['mock'], adapter)
    const agent = await ctx.agentLoop.create(brandString<SessionId>('a1'), { provider: 'mock', model: 'mock' })

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await agent.whenIdle()
    expect(adapter.requests).toHaveLength(2)

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'more' }], source: { kind: 'user' } }))
    await agent.whenIdle()
    expect(adapter.requests).toHaveLength(4)
    expect(turnEnds(agent)).toEqual([
      { kind: 'max-tokens' }, { kind: 'completed' }, { kind: 'max-tokens' }, { kind: 'completed' },
    ])
    expect(userMessages(agent).filter(message => message.text === 'continue')).toHaveLength(2)
  })

  it('keeps the Client running flag true for the whole cap streak', async () => {
    const ctx = await harness()
    const adapter = new MockAdapter([maxTokensResponse('first half'), textResponse('second half')])
    ctx.llm.registerAdapter(['mock'], adapter)
    const agent = await ctx.agentLoop.create(brandString<SessionId>('a1'), { provider: 'mock', model: 'mock' })
    // Mirror the session-controller's `api-session/status` forward: it reads
    // the agent's LIVE phase, not the `agent/status` event payload, and is a
    // normal-order listener — the guard's prepended listener runs before it.
    // The sidebar spinner renders this flag, so a stale idle payload would
    // flicker it off mid-resume.
    const running: boolean[] = []
    ctx.on('agent/status', ({ agent: subject }) => {
      running.push(subject.status === 'running')
    })

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    // The capped turn's idle is never reported false: the guard's prepended
    // listener wakes the driver synchronously, so the live phase is already
    // `running` when this observer reads it. The Client sees running for the
    // capped turn, the resume, and the final idle.
    expect(running).toEqual([true, true, true, false])
  })
})
