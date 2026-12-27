---
description: "Output-token-limit resume guard: queues a continue prompt when a turn ends at the model's output cap, for users and maintainers choosing, mounting, or debugging the plugin."
kind: "package-reference"
---

# @deepseek-ai/dsh-max-tokens-continue

English | [中文](README.zh.md)

## Summary

Use this package to resume a reply the model cut off at its output token limit. When a turn ends with the `max-tokens` reason, the plugin queues one `continue` user message for the same session, and the model picks the reply back up without any user action. One prompt covers one cap streak, so an exhausted model cannot loop on the guard alone. The plugin has no configuration and ships enabled in the `dsh` base bundle; the SDK profile disables it, because its client drives the resume itself.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

The common path is one line: add the plugin to the composition — the `dsh` base bundle already has it. A turn that ends at the output token limit resumes on its own; every other turn is untouched.

### When to choose it

Choose it when the model regularly runs past its output cap mid-reply and you want it to pick the answer back up instead of leaving a half-written reply behind. Avoid it when you want a hard ceiling on total output per turn, because the guard trades a bounded reply for a longer turn: a capped turn that draws the resume prompt keeps generating until it completes, caps again, or a human prompt ends the streak.

### Setting it up

Mount the plugin with no configuration:

```yaml
- name: '@deepseek-ai/dsh-max-tokens-continue'
```

The plugin declares no `Config`, so there are no fields to set and no generated configuration catalog entry beyond its presence in the no-config table. Removing the row from the composition is the only off-switch; there is no per-session or per-model tunable.

### What you get

When a turn ends with reason `{kind: 'max-tokens'}`, the plugin queues one `continue` user message attributed to the guard, and the next request carries it so the model continues the cut-off reply. A resumed turn that caps again does not queue another prompt, a turn that completes ends the streak, and a human prompt resets it, so the next cap of that turn resumes once more. The prompt is a durable session event with its own `{kind: 'max-tokens-continue'}` source, so the resume is reconstructable from the session log like any other model-visible input.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains how the plugin tracks the cap streak and queues the resume, and points at the code that realizes it; the observable behavior is fully covered in [Use this package](#use-this-package).

### Design philosophy

The guard is built on four commitments:

- **One prompt per streak.** A capped turn draws at most one resume prompt. A resumed turn that caps again ends the streak instead of queueing another, so an exhausted model can never loop on the guard alone.
- **A human prompt is a new intent.** A `user/message` whose source is `{kind: 'user'}` clears both records, so the next cap of that turn resumes once more.
- **Queue from idle, not from the event.** The `turn/end` listener runs inside the `turn/end` append publication, where `agent.followup()` reenters the session append and fails. The `agent/status` idle notification is published after that publication and after the phase is idle, so the follow-up wakes a fresh driver that claims it.
- **Prepend the idle listener.** The listener runs before every other `agent/status` listener, so the follow-up's synchronous wake re-enters `running` before the session-controller reads the live phase. The controller forwards that live phase rather than the event's stale `idle` payload, so the Client never observes the false idle and the sidebar keeps the running spinner for the whole resume.

### Streak tracking

Two `WeakSet<Session>` records live in `apply`: `owed` marks a capped turn that still owes one resume prompt, and `streak` marks a session whose current cap streak already drew one prompt. A `turn/end` event with reason `{kind: 'max-tokens'}` adds the session to both unless `streak` already holds it; any other `turn/end` reason deletes `streak`, so a later cap is a fresh episode. A delegated session (`session.header.delegationDepth > 0`) is skipped: it settles through its subagent manager, which waits for the child to be idle with no pending inbox, so a queued resume would disrupt that settlement. WeakSet membership lets object lifetime bound the records' lifetime, so no dispose listener is needed.

### Resume delivery

The `agent/status` listener watches for `status: 'idle'`. When the idle session is in `owed`, the listener deletes it and calls `agent.followup()` with a `continue` user message whose source is `{kind: 'max-tokens-continue'}`. The message is a durable session event, so the resume survives restarts and is attributable in the session log. The listener is prepended so it runs before the session-controller's: the follow-up re-enters `running` synchronously, and the controller — which forwards the agent's live phase rather than the event's stale `idle` payload — reports `running` for the whole resume, so the sidebar keeps the running spinner.

### Source map

| File | Responsibility |
|---|---|
| [`src/index.ts`](src/index.ts) | Plugin entry: streak listeners and the idle resume queue |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read these pages when the package-level contract is not enough. They go from the turn lifecycle to the event vocabulary and the guard family map.

- [Agent turn and step lifecycle](../../../docs/agent-lifecycle.md) — the `followup` and `agent/status` mechanics the resume rides on.
- [Session subsystem reference](../../../docs/subsystems/session.md) — the `SessionEventMap` variants and the `TurnEndReason` vocabulary this guard reads.
- [guard group map](../README.md) — the sibling loop-hygiene guards and the family overview.

-----

<a id="model-experience"></a>
## Model Experience

### Continue prompt after an output-cap turn

#### What the model sees

When a turn ends at the output token limit, the next request carries one `continue` user message attributed to the guard. The model reads it as a user asking it to pick the cut-off reply back up. No tool schema or system prompt is added.

##### The continue prompt

```markdown
continue
```

#### Token effect

One small user message per capped turn, retained in history. A turn that does not cap adds nothing.

#### KV Cache effect

Append-only; the new content follows the reusable request prefix and does not invalidate existing KV Cache entries.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

These limitations name where the guard is the wrong tool. They are current package constraints, not task backlog.

- **Fires only on the `max-tokens` reason** — a turn that ends for any other reason is never resumed, even if the reply looks cut off.
- **One prompt per cap streak** — a resumed turn that caps again is not resumed a second time; the streak ends instead.
- **Skips delegated sessions** — a subagent child that hits the cap is not resumed; it settles through its subagent manager, and the guard resumes only the user's own cut-off reply.
- **Text and streak semantics are fixed** — the prompt is the literal `continue` and the streak rules are not configurable; removing the row from the composition is the only off-switch.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

This Dev Note is working context for maintainers: open questions and directions that are not decided. It is explicitly non-authoritative — shipped behavior, limits, and accepted rationale live in the sections above, the package code, and the linked Agent Notes.

None.

</details>