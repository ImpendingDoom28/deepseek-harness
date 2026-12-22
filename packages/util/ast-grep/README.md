---
description: "Resolve the packaged ast-grep binary and spawn it through the composed subprocess provider, with the platform-package resolution ast-grep consumers need."
kind: "package-library"
---

# @deepseek-ai/dsh-util-ast-grep

English | [中文](README.zh.md)

## Summary

Use this library to start the packaged ast-grep binary without a shell or a system ast-grep installation. `tool-ast-grep` consumes its collected output. Callers supply the working directory, arguments, stream modes, termination grace and cancellation signal, and own exit-code interpretation.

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

Import `spawnAstGrep` from this package and pass the composed subprocess service plus an explicit `SubprocessSpawnSpec`; its `argv` contains only ast-grep arguments. The returned handle exposes collected output as requested. It awaits stdout and the process outcome before returning. Callback, stream and provider failures reject after cleanup. Callers classify exit codes and cancellation using their own signal.

`resolveSgPath` is available independently for consumers that only need the executable path. Resolution and spawn failures reject the call; they do not prevent importing the package. This library is a dependency, not a profile plugin.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The resolver selects the binary from the `@ast-grep/cli` platform package's manifest directory, resolving the platform package through the cli package's own node_modules so pnpm's isolated layout finds it. Electron paths replace `app.asar` with `app.asar.unpacked`. On Linux the libc family is detected with `detect-libc` so the musl or gnu platform package is chosen. The subprocess provider owns environment scrubbing and termination; the caller owns deadlines and result budgets. See [the implementation](src/index.ts).

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Subprocess provider contract](../../subprocess/subprocess/README.md) — explicit spawn specifications and managed process ranges.
- [Structural search tool](../../fs/tool-ast-grep/README.md) — collected output, tool errors and result retention.

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through the search tools that consume the subprocess output.

#### KV Cache effect

None directly; consumers own model-visible results and request assembly.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Co-located executable required** — resolution uses the Host's packaged binary path. A remote subprocess provider without that binary fails; there is no system-ast-grep lookup or filesystem-traversal fallback.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>