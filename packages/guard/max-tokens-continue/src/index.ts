/**
 * Loop-hygiene guard for the model output token limit: when a turn ends
 * because the model hit its output cap, queue a short "continue" follow-up
 * for the same session so the model resumes the cut-off reply. The prompt is
 * a durable user message attributed to this guard, so the resume is
 * reconstructable from the session log like any other model-visible input.
 * One prompt covers one cap streak: a resumed turn that caps again does not
 * queue another, and a completed turn or a human prompt ends the streak, so
 * an exhausted model can never loop on the guard alone. A delegated session
 * is skipped: it settles through its subagent manager, which waits for the
 * child to be idle with no pending inbox, so a queued resume would disrupt
 * that settlement.
 *
 * The resume is queued from the `agent/status` idle notification, not from
 * the `turn/end` session event: the event listener runs inside the `turn/end`
 * append publication, where `agent.followup()` reenters the session append and
 * fails. The idle notification is published after that publication and after
 * the phase is idle, so the follow-up wakes a fresh driver that claims it.
 * The listener is prepended: it runs before every other `agent/status`
 * listener, so the follow-up's synchronous wake re-enters `running` before
 * the session-controller reads the live phase. The controller forwards that
 * live phase (not the event's stale `idle` payload), so the Client never sees
 * the false idle and the sidebar keeps the running spinner for the whole
 * resume. Configuration and chain semantics live in the package README.
 * @module @deepseek-ai/dsh-max-tokens-continue
 */

import type { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { MessageSource } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-agent'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'

export const name = 'max-tokens-continue'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** The "continue" follow-up queued after a turn ended at the output token limit. */
    'max-tokens-continue': { readonly kind: 'max-tokens-continue' }
  }
}

/** The text queued for the model to resume a cut-off reply. */
const CONTINUE_TEXT = 'continue'

/** The `{kind: 'max-tokens-continue'}` producer source stamped on every queued prompt. */
const CONTINUE_SOURCE: MessageSource = { kind: 'max-tokens-continue' }

/**
 * Install the guard's listeners. Two session-local records track the cap
 * streak: `owed` marks a capped turn that still owes one resume prompt, and
 * `streak` marks a session whose capped turn already drew one prompt, so a
 * resumed turn that caps again cannot trigger another.
 * @param ctx - plugin context; listeners are scoped to it and disposed with it.
 */
export function apply(ctx: Context): void {
  /** Capped turns that still owe one resume prompt. */
  const owed = new WeakSet<Session>()
  /** Sessions whose current cap streak already drew one prompt. */
  const streak = new WeakSet<Session>()

  ctx.on('session/event', (session: Session, event: SessionEvent) => {
    if (event.type === 'user/message') {
      // A human prompt is a new intent: the next cap of its turn must resume.
      if (event.data.source.kind === 'user') {
        owed.delete(session)
        streak.delete(session)
      }
      return
    }
    if (event.type !== 'turn/end') return
    if (event.data.reason.kind !== 'max-tokens') {
      // The cap streak ended; a later cap is a fresh episode that resumes.
      streak.delete(session)
      return
    }
    // A delegated session settles through its subagent manager, which waits
    // for the child to be idle with no pending inbox; a queued resume would
    // disrupt that settlement. The guard resumes the user's cut-off reply,
    // not a subagent's.
    if ((session.header.delegationDepth ?? 0) > 0) return
    // One prompt per capped turn: a turn that already received one ends
    // max-tokens again (the cap is sticky) without queueing another.
    if (streak.has(session)) return
    streak.add(session)
    owed.add(session)
  })

  // Prepended so this listener runs before every other `agent/status`
  // listener. The follow-up wakes the driver synchronously, so the guard
  // claims the idle session before the session-controller's listener reads
  // the live phase, which then reports `running` for the whole resume.
  ctx.on('agent/status', ({ agent, status }) => {
    if (status !== 'idle' || !owed.has(agent.session)) return
    owed.delete(agent.session)
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: CONTINUE_TEXT }],
      source: CONTINUE_SOURCE,
    }))
  }, { prepend: true })
}
