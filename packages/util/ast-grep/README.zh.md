---
description: "解析打包的 ast-grep 二进制并通过组合的 subprocess provider 启动它，提供 ast-grep 消费者所需的平台包解析。"
kind: "package-library"
---

# @deepseek-ai/dsh-util-ast-grep

[English](README.md) | 中文

## 概述

使用本库在不依赖 shell 或系统 ast-grep 安装的情况下启动打包的 ast-grep 二进制。`tool-ast-grep` 消费其收集的输出。调用方提供工作目录、参数、流模式、终止宽限期和取消信号，并自行解释退出码。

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

从本包导入 `spawnAstGrep`，传入组合的 subprocess 服务和显式的 `SubprocessSpawnSpec`；其 `argv` 只包含 ast-grep 参数。返回的句柄按要求暴露收集的输出。它在返回前等待 stdout 和进程结果。回调、流和 provider 失败在清理后拒绝。调用方使用自己的信号归类退出码和取消。

`resolveSgPath` 可独立使用，供只需要可执行文件路径的消费者使用。解析和 spawn 失败会使调用拒绝；它们不会阻止导入本包。本库是一个依赖，不是 profile 插件。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现内部细节 — 点击展开</summary>

解析器从 `@ast-grep/cli` 平台包的 manifest 目录选择二进制，通过 cli 包自身的 node_modules 解析平台包，以便 pnpm 的隔离布局能找到它。Electron 路径将 `app.asar` 替换为 `app.asar.unpacked`。在 Linux 上，libc 家族用 `detect-libc` 检测，以便选择 musl 或 gnu 平台包。subprocess provider 拥有环境清理和终止；调用方拥有最后期限和结果预算。见[实现](src/index.ts)。

</details>

-----

<a id="further-exploration"></a>
## 延伸阅读

- [Subprocess provider 契约](../../subprocess/subprocess/README.zh.md) — 显式 spawn 规范和受管理的进程范围。
- [结构化搜索工具](../../fs/tool-ast-grep/README.zh.md) — 收集的输出、工具错误和结果保留。

-----

<a id="model-experience"></a>
## 模型体验

间接地，通过消费 subprocess 输出的搜索工具。

#### KV Cache 影响

不直接影响；消费者拥有模型可见的结果和请求组装。

## 已知限制与待办工作

<a id="known-limitations-and-deferred-work"></a>

- **需要共置的可执行文件** — 解析使用 Host 的打包二进制路径。没有该二进制的远程 subprocess provider 会失败；没有系统 ast-grep 查找或文件系统遍历回退。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文 — 点击展开</summary>

无。

</details>
