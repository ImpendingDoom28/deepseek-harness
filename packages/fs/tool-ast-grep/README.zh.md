---
description: "面向模型的结构化代码搜索工具 ast_grep，供用户和维护者组合或调试 agent 的结构化搜索。"
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-ast-grep

[English](README.md) | 中文

## 概述

使用 `dsh-tool-ast-grep` 为模型提供 `ast_grep` 工具，通过打包的 ast-grep 二进制按 AST 模式搜索代码：形如 `console.log($MSG)` 的模式可以找到所有调用，不受格式影响。搜索无需在主机上安装 ast-grep，也不需要文件系统 provider，并返回相对于工作目录的结果。可配置的容量限制约束内联输出；配合可选的 spill 存储，超出容量的结果仍可完整恢复。纯文本 `grep` 和文件名 `glob` 请选择同级的 `dsh-tool-fs-search` 包。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [延伸阅读](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与待办工作](#known-limitations-and-deferred-work)
- [开发者备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

搜索使用 Session 的当前工作目录，包括通过 Host 操作（如创建 worktree）进入的目录。

在 `ctx.subprocess` 后端之后挂载该工具；无需在主机上安装 ast-grep，也不需要文件系统 provider。模型由此获得结构化代码搜索，受容量约束并有超时保护。

### 最简组合

一个 subprocess 后端，然后是工具；spill 后端是可选的，可使超出容量的结果完整恢复。

```yaml
- name: '@deepseek-ai/dsh-subprocess-local'
- name: '@deepseek-ai/dsh-tool-ast-grep'
- name: '@deepseek-ai/dsh-spill-local'
```

### 工具

| 工具 | 参数 | 行为 |
|---|---|---|
| `ast_grep` | `pattern?`、`kind?`、`selector?`、`lang?`、`path?`、`include?` | 通过 ast-grep 匹配代码结构，按文件分组返回匹配，格式为 `Line N: <匹配节点文本>`；`pattern`、`kind`、`selector` 至少提供一个；省略或精确为空的 `include` 不应用文件过滤；否则 `include` 为单个正向 glob，仅含空白的值、逗号分隔列表和取反值会被预先拒绝 |

常规预算不进入面向模型的 schema：需要上下文的模型用 `read` 读取匹配文件，需要后续结果的模型跟随返回的 spill 定位符的检索提示。

该工具允许与同级并行安全调用并发调度。搜索不记录文件观察，超出容量的 spill 在模型有序的 post-execute 阶段运行，工作目录恢复由 working-directory 服务按 Session 串行化。

### 配置

所有键都是可选的；下面的默认值约束一次搜索的输出。

| 键 | 默认值 | 含义 |
|---|---|---|
| `maxMatches` | `250` | 一次 `ast_grep` 调用内联保留的最大扁平匹配数；后续匹配进入格式化 spill 工件 |
| `maxLineBytes` | `2000` | 每个匹配节点预览的字节上限，保留 UTF-8 边界 |
| `rawOutputMaxBytes` | `20000000` | 一次搜索会解析的最大完整 ast-grep stdout；更大的原始输出以 `SEARCH_RAW_OUTPUT_OVERFLOW` 失败 |
| `timeoutMs` | `30000` | 工具的协作式调用预算，通过 `exec.signal` 强制执行 |
| `graceMs` | `3000` | subprocess seam 在 `timeoutMs` 之外授予的终止升级宽限期 |
| `stderrMaxBytes` | `65536` | ast-grep stderr 的诊断尾部预算，显示在 `SEARCH_*` 错误和部分结果中 |
| `searchMetaMaxBytes` | `65536` | 一次搜索序列化的 `presentationMeta` 的最大字节数；超出时丢弃尾部的分组/路径 |

生成的[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-tool-ast-grep)是每个接受字段及其 JSDoc 的完整来源。

### 部署要求

Node 部署在受支持的 macOS、Linux 和 Windows 目标上收到 `@ast-grep/cli` 平台包；二进制从平台包的 manifest 目录解析，因此无需在主机上安装 ast-grep。不受支持的平台或损坏的安装以 `SEARCH_FAILED` 失败。返回的路径相对于解析后的工作目录（存在时即调用 session 的 cwd）显示，仅当该工作目录与文件系统根是同一工作区时才能用 `read` 继续读取。

### 失败与恢复

搜索失败携带包自有代码 `SEARCH_INVALID_PATTERN`（ast-grep 报告错误且未找到结果）、`SEARCH_FAILED`（启动失败、信号终止、无法归类的退出码或 `--json=compact` 输出格式错误）、`SEARCH_RAW_OUTPUT_OVERFLOW`（原始输出超出上限）和 `SEARCH_ABORTED`（协作式超时或调用方取消）。退出码 0 表示有匹配的成功。退出码 1 是成功的空搜索：ast-grep 对"无匹配"和"模式无法解析"都打印相同的空结果数组且无诊断信息，因此静默的退出码 1 且无结果的运行就是诚实的"No matches found"答案。退出码 1 且有诊断信息时，找到匹配则是部分搜索（诊断信息说明哪些部分无法搜索），未找到匹配则是 `SEARCH_INVALID_PATTERN`。大于 1 的退出码无法归类且为致命错误。模型参数错误抛出带 `INVALID_ARGS` 的 `ToolArgsError`。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现内部细节 — 点击展开</summary>

本节解释搜索工具的设计决策，并指向实现它们的代码；可观察的行为在[使用本包](#use-this-package)中完整覆盖。

### 设计理念

结构化代码搜索自然是进程后端的 ast-grep 工作流，把搜索放在 `ctx.fs` 上会迫使每个文件系统后端都增加搜索 API。subprocess seam 拥有 spawn 执行、进程树终止、环境清理和有界输出捕获；本包拥有 schema、参数校验、argv 构造、解析、保留、格式化结果 spill 和超时声明。该工具从不暴露后台作业 — 调用只在 ast-grep 退出、被协作式超时终止、被中止或失败后返回。

### 源码地图

| 文件 | 角色 |
|---|---|
| [`src/index.ts`](src/index.ts) | 插件入口：`Config`、工具组合、容量校验 |
| [`src/ast-grep.ts`](src/ast-grep.ts) | `ast_grep` schema、argv、`--json=compact` 解析、内联保留、格式化 |
| [`src/search-core.ts`](src/search-core.ts) | 共享 spawn 辅助、ast-grep 结果解释、`SEARCH_*` 错误、spill 交接、相对工作目录的显示 |
| [`src/presentation.ts`](src/presentation.ts) | 搜索卡片元数据投影 |
| [`src/direct-call.ts`](src/direct-call.ts) | spill 后处理的直接调用结果接受 |

### 搜索如何运行

每次调用通过共享的 [ast-grep 库](../../util/ast-grep/README.zh.md)解析并启动打包的二进制。模型controlled的值保持为不带 shell 引号的普通 argv 元素：模式用 `--pattern=` 传递，种类用 `--kind=`，选择器用 `--selector=`，语言用 `--lang=`，include glob 用 `--globs=`，后跟 `--` 和可选路径。收集模式预算约束完整 stdout 和 stderr 尾部；有损的 stdout 读取以 `SEARCH_RAW_OUTPUT_OVERFLOW` 失败，而不是解析静默部分缺失的流。该工具从不读取原始 spill 路径。

### 两个预算，两个工件

原始 stdout 和 stderr 是内部传输细节；该工具总是把完整结果收集在内存中，只有内联页受到容量约束。当一次调用产生的匹配超过内联上限时，尽力 spill 把完整的格式化预览保存到 spill 存储，页面携带其定位符，而完整值从不进入模型上下文的调度跳过 spill。缺失或失败的 spill 保留内联页并报告完整结果无法保存 — 绝不是错误。收集和 spill 交接位于 `src/search-core.ts` 和 `src/presentation.ts`。

</details>

-----

<a id="further-exploration"></a>
## 延伸阅读

当包级契约不够时阅读这些页面。它们从工具转向 subprocess seam、spill 存储和文件系统家族。

- [文件系统子系统](../../../docs/subsystems/filesystem.zh.md) — 完整的 provider 契约、策略事件和错误分类。
- [tool-fs-search](../tool-fs-search/README.zh.md) — 用于纯文本和文件名搜索的同级 `glob`/`grep` 工具。
- [Subprocess 能力](../../../docs/subsystems/subprocess.zh.md) — 该工具执行的 spawn seam。
- [Spill 存储](../../spill/spill/README.zh.md) — 使超出容量的结果完整恢复的可选后端。
- [超时工具](../../util/timeout/README.zh.md) — 终止宽限期的 `MAX_TIMER_DELAY_MS` 上限。
- [生成的工具目录](../../../docs/tool-catalog.zh.md#deepseek-aidsh-tool-ast-grep) — 本包注册的完整 schema。

-----

<a id="model-experience"></a>
## 模型体验

### 系统提示

#### 模型看到什么

该节是工具的 `guidance`，因此它在能调用该工具的每个作用域中渲染，包括 `run_code` 背后的 PTC 能力；限制该工具的作用域会省略其节。guidance 指出结构化搜索的优势，并指向 `read` 获取周围上下文。工具 schema 描述保持为注册时文本，不命名其他工具。

##### ast_grep guidance

```markdown
Use the ast_grep tool — not shell grep — to search code by AST pattern: it matches code structure, so a pattern like `console.log($MSG)` finds every call regardless of formatting. Use grep for plain text and read on a matched file when you need surrounding context.
```

#### Token 影响

Guidance 成本跟随作用域能调用的工具，因此限制会移除被限制工具的段落。

#### KV Cache 影响

只要注册的工具、插件作用域和 guidance 文本不变，就保持前缀稳定。激活、处置或更改 guidance 可能从第一个变化的节开始使复用失效。

### 工具 schema

#### 模型看到什么

描述说明配置的内联匹配上限。生成的[`ast_grep` schema](../../../docs/tool-catalog.zh.md#deepseek-aidsh-tool-ast-grep)使用 `maxMatches: 250`；该工具无条件注册。

#### Token 影响

在工具可见的每个请求上固定 schema 成本。

#### KV Cache 影响

只要工具可见性和定义不变，就保持前缀稳定。注册生命周期或作用域限制可能从第一个变化的 schema token 开始使复用失效。

### 结果与 spill 通知

#### 模型看到什么

`ast_grep` 在每个路径下分组 `Line <line>: <匹配节点文本>` 匹配。空搜索返回 `No matches found`。未能覆盖全部目标的搜索以 ast-grep 对无法搜索部分的诊断信息和"结果不完整"的说明结束。超出容量的结果以其遗漏计数加 spill 定位符和后端检索提示结束，或说明完整结果无法保存。

#### Token 影响

内联匹配受 `maxMatches` 和 `maxLineBytes` 约束；调用和保留的结果在历史中保留到压缩。

#### KV Cache 影响

仅追加；新可见内容跟随可复用的请求前缀，不会使现有 KV-cache 条目失效。

### 工具错误

#### 模型看到什么

失败规范化为 `Error: <message>`，带结构化 `SEARCH_INVALID_PATTERN`、`SEARCH_FAILED`、`SEARCH_RAW_OUTPUT_OVERFLOW` 或 `SEARCH_ABORTED` 元数据供调用方使用。

#### Token 影响

只有失败的调用添加这些保留 token。

#### KV Cache 影响

仅追加；新可见内容跟随可复用的请求前缀，不会使现有 KV-cache 条目失效。

## 已知限制与待办工作

<a id="known-limitations-and-deferred-work"></a>


这些限制界定了搜索工具何时不适合或需要特殊运维关注。它们是当前包约束，不是通用搜索比较或任务清单。

- **无法解析的模式读作无匹配** — ast-grep 对"无匹配"和"模式无法解析"都以退出码 1 打印相同的空结果数组且无诊断信息，因此工具无法区分二者；语法无效的模式表现为 `No matches found`。
- **搜索与文件访问没有共享工作区证明** — 返回的路径仅当工作目录与文件系统根表示同一工作区时才能继续读取；包不执行运行时跨服务校验。
- **打包的二进制固定在依赖版本** — Node 部署使用 `@ast-grep/cli` 选择的版本。不受支持的平台或损坏的安装以 `SEARCH_FAILED` 失败。虚拟文件系统需要共置工作区或其他搜索消费者。
- **每次调用一个 include glob** — 取反或逗号分隔的 include 列表会被预先拒绝；多个模式需要多次调用。
- **schema 只暴露一个有界页** — 偏移分页、大小写模式切换、备用输出模式和 provider 支持的发现留在本包之外；超出容量的完整输出需要 spill 后端。
- **搜索卡片不标记部分搜索** — 面向模型的文本命名了无法搜索的部分并标记结果不完整，而从 `presentationMeta` 投影的搜索卡片把部分结果渲染得与完整结果一样。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文 — 点击展开</summary>

无。

</details>
