---
description: "输出 token 上限续写 guard：当一轮对话因达到模型输出上限而结束时排队一条继续提示，供选择、挂载或排查此插件的用户与维护者阅读。"
kind: "package-reference"
---

# @deepseek-ai/dsh-max-tokens-continue

[English](README.md) | 中文

## 概述

本包帮助恢复被模型输出 token 上限截断的回答。当一轮对话以 `max-tokens` 原因结束时，插件会为同一会话排队一条 `continue` 用户消息，模型无需任何用户操作即可接着输出被截断的回答。一条提示只覆盖一次上限连续段，因此耗尽的模型绝不会仅凭 guard 陷入循环。本插件没有配置，并在 `dsh` 基础组合包中默认启用；SDK 配置禁用了它，因为其客户端自行驱动续写。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

常见路径只有一行：把插件加入组合——`dsh` 基础组合包已经运行它。以输出 token 上限结束的轮次会自动续写；其他轮次不受影响。

### 何时选择

当模型经常在一轮回答中途超过输出上限，而你希望它把答案接回来、而不是留下半截回答时，选择它。当你要对每轮总输出设硬上限时，避免使用它，因为 guard 用更长的轮次换取有界回答：被截断的轮次一旦得到续写提示，就会一直生成，直到完成、再次触顶，或有用户提示结束连续段。

### 设置

以无配置方式挂载插件：

```yaml
- name: '@deepseek-ai/dsh-max-tokens-continue'
```

插件不声明 `Config`，因此没有字段可设，生成配置目录中除出现在 no-config 表内外没有别的条目。把该行从组合中移除是唯一的关闭开关；没有按会话或按模型的可选参数。

### 你会得到什么

当一轮对话以原因 `{kind: 'max-tokens'}` 结束时，插件会排队一条归属于 guard 的 `continue` 用户消息，下一次请求会带着它，让模型接着输出被截断的回答。被续写的轮次再次触顶不会排队另一条提示，完成的轮次会结束连续段，用户提示会重置它，因此该轮次下一次触顶会再续写一次。这条提示是带有自身 `{kind: 'max-tokens-continue'}` 来源的持久化会话事件，因此续写可像任何其他模型可见输入一样从会话日志重建。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

本节解释 guard 如何跟踪上限连续段并排队续写，并指出实现它的代码位置；可观察行为已在[使用本包](#use-this-package)中完整说明。

### 设计理念

guard 建立在四项承诺之上：

- **每个连续段一条提示。** 被截断的轮次最多得到一条续写提示。被续写的轮次再次触顶会结束连续段，而不是排队另一条，因此耗尽的模型绝不会仅凭 guard 陷入循环。
- **用户提示是新意图。** 来源为 `{kind: 'user'}` 的 `user/message` 会清除两条记录，因此该轮次下一次触顶会再续写一次。
- **从 idle 排队，而非从事件。** `turn/end` 监听器运行在 `turn/end` 追加发布内部，那里 `agent.followup()` 会重入会话追加并失败。`agent/status` 的 idle 通知在该发布之后、且在阶段为 idle 之后发布，因此续写会唤醒一个认领它的新驱动器。
- **前置 idle 监听器。** 该监听器在所有其他 `agent/status` 监听器之前运行，因此 followup 的同步唤醒会在 session-controller 读取实时阶段之前重新进入 `running`。controller 转发的是实时阶段而非事件里的过期 `idle` 载荷，因此客户端绝不会观察到虚假的 idle，侧边栏在整个续写期间保持运行中的 spinner。

### 连续段跟踪

`apply` 中有两个 `WeakSet<Session>` 记录：`owed` 标记仍欠一条续写提示的被截断轮次，`streak` 标记当前上限连续段已得到一条提示的会话。带有原因 `{kind: 'max-tokens'}` 的 `turn/end` 事件会把会话加入两者，除非 `streak` 已持有它；任何其他 `turn/end` 原因会删除 `streak`，因此之后的触顶是全新片段。被委托的会话（`session.header.delegationDepth > 0`）会被跳过：它通过其 subagent 管理器结算，该管理器等待子级 idle 且无待处理收件箱，因此排队的续写会干扰该结算。WeakSet 成员关系让对象生命周期限制记录的寿命，因此无需 dispose 监听器。

### 续写投递

`agent/status` 监听器观察 `status: 'idle'`。当 idle 会话在 `owed` 中时，监听器删除它并用来源为 `{kind: 'max-tokens-continue'}` 的 `continue` 用户消息调用 `agent.followup()`。这条消息是持久化会话事件，因此续写在重启后仍然保留，并在会话日志中可归属。该监听器被前置，因此它在 session-controller 的监听器之前运行：followup 会同步重新进入 `running`，而转发实时阶段（而非事件里过期的 `idle` 载荷）的 controller 会在整个续写期间报告 `running`，因此侧边栏保持运行中的 spinner。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 插件入口：连续段监听器与 idle 续写排队 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

当包级约定不够用时阅读以下页面。它们从轮次生命周期进入事件词汇与 guard 组映射。

- [Agent 轮次与步骤生命周期](../../../docs/agent-lifecycle.zh.md)——续写所依赖的 `followup` 与 `agent/status` 机制。
- [Session 子系统参考](../../../docs/subsystems/session.zh.md)——本 guard 读取的 `SessionEventMap` 变体与 `TurnEndReason` 词汇。
- [guard 组映射](../README.zh.md)——同组的循环卫生 guard 与家族概览。

-----

<a id="model-experience"></a>
## 模型体验

### 输出上限轮次后的继续提示

#### 模型看到什么

当一轮对话在输出 token 上限结束时，下一次请求会带着一条归属于 guard 的 `continue` 用户消息。模型把它读作用户要求它接回被截断的回答。不会添加工具 schema 或系统提示词。

##### 继续提示

```markdown
continue
```

#### Token 影响

每个被截断的轮次一条小用户消息，保留在历史中。未触顶的轮次不添加任何内容。

#### KV Cache 影响

仅追加；新出现的内容位于可复用请求前缀之后，不会使现有 KV Cache 条目失效。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

这些限制说明 guard 何时不合适。它们是当前包约束，不是任务积压。

- **仅在 `max-tokens` 原因上触发**——以任何其他原因结束的轮次绝不会续写，即使回答看起来被截断。
- **每个上限连续段一条提示**——被续写的轮次再次触顶不会被第二次续写；连续段会改为结束。
- **跳过被委托的会话**——触顶的 subagent 子级不会被续写；它通过其 subagent 管理器结算，guard 只恢复用户自己的被截断回答。
- **文本与连续段语义固定**——提示是字面量 `continue`，连续段规则不可配置；把该行从组合中移除是唯一的关闭开关。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

本开发备注是维护者的工作上下文：开放问题与尚未决定的探索方向。它明确不具权威性——已交付的行为、限制与既定理由以上文、包代码和相关 Agent Note 为准。

无。

</details>