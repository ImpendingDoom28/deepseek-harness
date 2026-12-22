---
description: "The model-facing ast_grep structural code search tool for users and maintainers composing or debugging structural search for agents."
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-ast-grep

English | [中文](README.zh.md)

## Summary

Use `dsh-tool-ast-grep` to give models the `ast_grep` tool, which searches code by AST pattern with the packaged ast-grep binary: a pattern like `console.log($MSG)` finds every call regardless of formatting. Searches need no host ast-grep installation or filesystem provider and return workdir-relative results. Configurable caps bound inline output; with an optional spill store, capped results remain fully recoverable. Choose the sibling `dsh-tool-fs-search` package for plain-text `grep` and filename `glob`.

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

Searches use the Session's current working directory, including a directory entered through a Host operation such as worktree creation.

Mount the tool after a `ctx.subprocess` backend; no host ast-grep install is needed, and no filesystem provider is required. The model then gets structural code search, bounded and timeout-guarded.

### Minimal composition

A subprocess backend, then the tool; the spill backend is optional and makes capped results fully recoverable.

```yaml
- name: '@deepseek-ai/dsh-subprocess-local'
- name: '@deepseek-ai/dsh-tool-ast-grep'
- name: '@deepseek-ai/dsh-spill-local'
```

### The tool

| Tool | Arguments | Behavior |
|---|---|---|
| `ast_grep` | `pattern?`, `kind?`, `selector?`, `lang?`, `path?`, `include?` | Matches code structure through ast-grep and returns matches grouped by file as `Line N: <matched node text>`; at least one of `pattern`, `kind`, or `selector` is required; omitted or exact empty `include` applies no file filter; otherwise `include` is one positive glob, with whitespace-only values, comma-separated lists, and negated values rejected up front |

Routine budgets stay out of the model-facing schema: a model that needs surrounding context reads the matched file with `read`, and one that needs later results follows the returned spill locator's retrieval hint.

The tool opts into concurrent scheduling with sibling parallel-safe calls. A search records no file observation, over-cap spilling runs in the model-ordered post-execute phase, and working-directory recovery is serialized per Session by the working-directory service.

### Configuration

Every key is optional; the defaults below bound one search's output.

| Key | Default | Meaning |
|---|---|---|
| `maxMatches` | `250` | Max flat matches one `ast_grep` call retains inline; later matches go to the formatted spill artifact |
| `maxLineBytes` | `2000` | Byte cap per matched-node preview, preserving UTF-8 boundaries |
| `rawOutputMaxBytes` | `20000000` | Max complete raw ast-grep stdout a search will parse; larger raw output fails with `SEARCH_RAW_OUTPUT_OVERFLOW` |
| `timeoutMs` | `30000` | Cooperative tool-call budget on the tool, enforced through `exec.signal` |
| `graceMs` | `3000` | Terminate-escalation grace the subprocess seam grants past `timeoutMs` |
| `stderrMaxBytes` | `65536` | Diagnostic-tail budget for ast-grep stderr, shown in `SEARCH_*` errors and in a partial result |
| `searchMetaMaxBytes` | `65536` | Max bytes of one search's serialized `presentationMeta`; trailing groups/paths drop past it |

The generated [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-tool-ast-grep) is the exhaustive source for every accepted field and its JSDoc.

### Deployment requirement

Node deployments receive the `@ast-grep/cli` platform package on supported macOS, Linux, and Windows targets; the binary resolves from the platform package's manifest directory, so no host ast-grep install is needed. An unsupported platform or a corrupted installation fails with `SEARCH_FAILED`. Returned paths are displayed relative to the resolved workdir (the calling session's cwd when present) and are follow-up-readable with `read` only when that workdir and the filesystem root are the same workspace.

### Failures and recovery

Search failures carry the package-owned codes `SEARCH_INVALID_PATTERN` (ast-grep reported an error and found no results), `SEARCH_FAILED` (a failed launch, a signal kill, an unclassified exit code, or malformed `--json=compact` output), `SEARCH_RAW_OUTPUT_OVERFLOW` (raw output over the cap), and `SEARCH_ABORTED` (cooperative timeout or caller cancellation). Exit 0 is success with matches. Exit 1 is a successful empty search: ast-grep prints the same empty result array and no diagnostics for both "no matches" and "pattern could not be parsed", so a silent exit-1 run with no results is the honest "No matches found" answer. Exit 1 with diagnostics is a partial search when matches were found (the diagnostics say what could not be searched) or `SEARCH_INVALID_PATTERN` when none were. Exit codes above 1 are unclassified and fatal. Model argument mistakes throw `ToolArgsError` with `INVALID_ARGS`.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains the design decisions behind the search tool and points at the code that realizes them; the observable behavior is fully covered in [Use this package](#use-this-package).

### Design concept

Structural code search is naturally a process-backed ast-grep workflow, and putting search on `ctx.fs` would force every filesystem backend to grow a search API. The subprocess seam owns spawn execution, process-tree termination, environment scrubbing, and bounded output capture; this package owns schemas, argument validation, argv construction, parsing, retention, formatted-result spill, and timeout declaration. The tool never exposes a background job — the call returns only after ast-grep exits, is terminated by the cooperative timeout, is aborted, or fails.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Plugin entry: `Config`, tool composition, cap validation |
| [`src/ast-grep.ts`](src/ast-grep.ts) | `ast_grep` schema, argv, `--json=compact` parsing, inline retention, formatting |
| [`src/search-core.ts`](src/search-core.ts) | Shared spawn helper, ast-grep outcome interpretation, `SEARCH_*` errors, spill handoff, workdir-relative display |
| [`src/presentation.ts`](src/presentation.ts) | Search-card metadata projection |
| [`src/direct-call.ts`](src/direct-call.ts) | Direct-call result acceptance for spill post-processing |

### How a search runs

Each call resolves and starts the packaged binary through the shared [ast-grep library](../../util/ast-grep/README.md). Model-controlled values remain plain argv elements without shell quoting: the pattern is passed with `--pattern=`, the kind with `--kind=`, the selector with `--selector=`, the language with `--lang=`, and the include glob with `--globs=`, followed by `--` and the optional path. Collect-mode budgets bound complete stdout and a stderr tail; a lossy stdout read fails as `SEARCH_RAW_OUTPUT_OVERFLOW` rather than parsing a silently-partial stream. The tool never reads a raw spill path.

### Two budgets, two artifacts

Raw stdout and stderr are internal transport details; the tool always collects the complete result in memory, and only the inline page is capped. When a call yields more matches than the inline cap, a best-effort spill saves the complete formatted preview to the spill store and the page carries its locator, while dispatches whose full value never enters model context skip the spill. Missing or failed spill keeps the inline page and reports that the complete result could not be saved — never an error. The collection and spill handoff live in `src/search-core.ts` and `src/presentation.ts`.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read these pages when the package-level contract is not enough. They move from the tool to the subprocess seam, the spill store, and the filesystem family.

- [Filesystem subsystem](../../../docs/subsystems/filesystem.md) — exhaustive provider contract, policy events, and error taxonomy.
- [tool-fs-search](../tool-fs-search/README.md) — the sibling `glob`/`grep` tools for plain-text and filename search.
- [Subprocess capability](../../../docs/subsystems/subprocess.md) — the spawn seam this tool executes through.
- [Spill store](../../spill/spill/README.md) — the optional backend that makes capped results fully recoverable.
- [Timeout utility](../../util/timeout/README.md) — the `MAX_TIMER_DELAY_MS` bound on the terminate grace.
- [Generated tool catalog](../../../docs/tool-catalog.md#deepseek-aidsh-tool-ast-grep) — the exhaustive schemas this package registers.

-----

<a id="model-experience"></a>
## Model Experience

### System prompt

#### What the model sees

The section is the tool's `guidance`, so it renders in every scope that can call the tool, including PTC capabilities behind `run_code`; a scope that restricts the tool omits its section. The guidance names the structural-search advantage and points at `read` for surrounding context. Tool schema descriptions remain registration-time text and do not name other tools.

##### ast_grep guidance

```markdown
Use the ast_grep tool — not shell grep — to search code by AST pattern: it matches code structure, so a pattern like `console.log($MSG)` finds every call regardless of formatting. Use grep for plain text and read on a matched file when you need surrounding context.
```

#### Token effect

Guidance cost follows the tools the scope can call, so a restriction removes the restricted tool's paragraph.

#### KV Cache effect

Prefix-stable while the registered tools, plugin scope, and guidance text are unchanged. Activation, disposal, or changing the guidance may invalidate reuse from the first changed section.

### Tool schemas

#### What the model sees

The description states the configured inline match cap. The generated [`ast_grep` schema](../../../docs/tool-catalog.md#deepseek-aidsh-tool-ast-grep) uses `maxMatches: 250`; the tool is registered unconditionally.

#### Token effect

Fixed schema cost on every request where the tool is visible.

#### KV Cache effect

Prefix-stable while tool visibility and definitions are unchanged. Registration lifecycle or scoped restrictions may invalidate reuse from the first changed schema token.

### Results and spill notices

#### What the model sees

`ast_grep` groups `Line <line>: <matched node text>` matches beneath each path. Empty searches return `No matches found`. A search that could not cover all of its target ends with ast-grep's diagnostics for what it could not search and a note that the result is incomplete. A capped result ends with its omission count plus the spill locator and backend retrieval hint, or says the complete result could not be saved.

#### Token effect

Inline matches are bounded by `maxMatches` and `maxLineBytes`; the call and retained result remain in history until compaction.

#### KV Cache effect

Append-only; newly visible content follows the reusable request prefix and does not invalidate existing KV-cache entries.

### Tool errors

#### What the model sees

Failures are normalized as `Error: <message>` with structured `SEARCH_INVALID_PATTERN`, `SEARCH_FAILED`, `SEARCH_RAW_OUTPUT_OVERFLOW`, or `SEARCH_ABORTED` metadata for callers.

#### Token effect

Only a failing call adds these retained tokens.

#### KV Cache effect

Append-only; newly visible content follows the reusable request prefix and does not invalidate existing KV-cache entries.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>


These limits define when the search tool is a poor fit or need special operational care. They are current package constraints, not a general search comparison or a task backlog.

- **An unparseable pattern reads as no matches** — ast-grep exits 1 with the same empty result array and no diagnostics for both "no matches" and "pattern could not be parsed", so the tool cannot distinguish them; a syntactically invalid pattern surfaces as `No matches found`.
- **Search and file access have no shared-workspace proof** — returned paths are follow-up-readable only when the workdir and filesystem root denote the same workspace; the package performs no runtime cross-service validation.
- **The packaged binary is fixed at dependency version** — Node deployments use the version selected by `@ast-grep/cli`. An unsupported platform or a corrupted installation fails with `SEARCH_FAILED`. Virtual filesystems need a co-located workspace or another search consumer.
- **One include glob per call** — negated or comma-separated include lists are rejected up front; multiple patterns require separate calls.
- **The schemas expose one bounded page** — offset pagination, case-mode switches, alternate output modes, and provider-backed discovery remain outside this package; capped complete output requires a spill backend.
- **The search card does not mark a partial search** — the model-facing text names what could not be searched and marks the result incomplete, while the search card projected from `presentationMeta` renders a partial result like a complete one.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>