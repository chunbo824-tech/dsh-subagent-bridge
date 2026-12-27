# DART integration in Bridge / Bridge 中的 DART 集成

> **实验流程不用于运行。 / The experimental workflow is not for runtime use.**
>
> This document records the retired P7 experiment and the normal-install
> boundary. It is not a setup, deployment or operating guide. /
> 本文记录已停用的 P7 实验与普通安装边界，不是安装、部署或操作指南。

## 中文

### 当前结论

- 最后一次带预检实验中，模型成功打开空白草稿，随后结束了自己的回合，等待下一条指令。观察、准备和提交均未执行。该路径已停用。
- 独立的原生操作测试中，普通 DSH 会话通过电脑操作在该空白草稿里输入和发送各一次。桌面按线程 ID 查回，项目和文件签收内容匹配。原始消息末尾有一个额外换行。
- 这项结果仅覆盖一次有人授权的交接。独立从零建窗、自动撤权、防重复和无人值守恢复都没有通过该项验证。

### 普通安装的边界

- 正常插件入口 `server/index.ts` **不创建、不提供** `codexWindowObserver`
  或 `codexP7Verifier` 服务，也不注册以下 P7 专属模型工具：
  `start_codex_desktop`、`observe_codex_desktop`、`prepare_codex_handoff`、
  `submit_codex_handoff`。普通安装没有可用的 P7 预检路径。
- `p7-local.json` 不是普通安装的功能开关，也不是后门。它只保留在隔离的
  P7 源码与模拟测试的解析器契约中；正常插件入口不会用它启用实验能力。
- 已有通用 Bridge 行为保持不变，包括 MCP、工作流、Codex hooks，以及需要
  显式配置才启用的既有 Codex 桌面授权/执行器路径。
- 失败的独立观察路径不会重新启用。P7 相关模块仅作为归档源码与离线审计
  对象保留，不作为普通安装的服务或模型工具接入，也不构成可运行的产品功能。

### 脱敏与隔离

- `locale/codex-p7.json` 与 `locale/codex-receipt.json` 使用虚构示例值，
  例如项目路径 `C:\example\dart-project`、占位 UUID
  `00000000-0000-4000-8000-000000000001`、示例签收文本
  `EXAMPLE-P7-RECEIPT-0001：仅回复 ACK。不要使用工具或修改文件。`。
  这些值不是任何真实机器、项目、会话或测试运行的记录，也不应当作可运行配置。
- 文档、测试夹具和测试断言已改用同样的虚构示例；不要向发行代码、文档或
  测试重新写入本机路径、项目/会话标识、真实签收码或私有会话内容。
- `.gitignore` 排除 `isolated-p7/`、`output/`、真实运行配置和报告
  （`p7-local.json`、`dart-handoff.json`、`p7-observation.json`、
  `p7-verify.json`）以及本地 `.dart/` 交接包。

### 相关历史说明

- [P7 单次核验实验](codex-p7-single-verify.md)（归档，不用于运行）
- [只读窗口观察实验](codex-window-observation.md)（归档，不用于运行）
- [交接包格式](codex-handoff.md) 与
  [Codex 桌面授权](codex-window-authorization.md) 是设计背景；其中旧的
  操作步骤不代表当前允许的运行流程。

### 验证边界

本次验证仅包括本地构建和模拟测试。模拟测试通过只说明这些隔离模块的行为
符合断言，不等于真实模型、真实桌面或真实建窗已经验证或可用。

## English

### Current status

- In the final preflight experiment the model opened a blank draft, then ended its turn while waiting for another instruction. It never reached observation, preparation or submission. This path is retired.
- In a separate native UI test, the model in a regular DSH conversation entered the handoff into that draft once and sent it once. Desktop lookup by thread ID confirmed the expected project and file receipt. The raw message ended in one additional newline.
- This was one authorized handoff. Opening a fresh draft independently, revocation, replay protection and unattended recovery remain unverified on this path.

### Ordinary-installation boundary

- The normal plugin entry point, `server/index.ts`, does **not** create or
  provide the `codexWindowObserver` or `codexP7Verifier` services, and does not
  register the four P7-specific model tools:
  `start_codex_desktop`, `observe_codex_desktop`, `prepare_codex_handoff` and
  `submit_codex_handoff`. An ordinary installation has no usable P7 preflight
  path.
- `p7-local.json` is not a feature switch for an ordinary installation and is
  not a backdoor. It remains only as a parser fixture for isolated P7 source
  and simulation tests; the normal plugin entry point does not use it to enable
  the experiment.
- Existing general Bridge behavior is unchanged, including MCP, workflows,
  Codex hooks and the pre-existing Codex desktop authorization/executor path
  that still requires explicit configuration.
- The failed standalone observation path is not re-enabled. P7 modules remain
  archived source and offline review material only; they are not wired into
  ordinary installations as services or model tools and are not a runnable
  product feature.

### Sanitization and isolation

- `locale/codex-p7.json` and `locale/codex-receipt.json` use clearly fictional
  examples, including the project path `C:\example\dart-project`, placeholder
  UUID `00000000-0000-4000-8000-000000000001` and example receipt
  `EXAMPLE-P7-RECEIPT-0001：仅回复 ACK。不要使用工具或修改文件。`. These are not
  records of any real machine, project, session or test run, and they must not
  be treated as a runnable configuration.
- Documentation, test fixtures and assertions use the same fictional examples.
  Do not put local paths, project/session identifiers, real sign-off receipts
  or private conversation content back into release code, documentation or
  tests.
- `.gitignore` excludes `isolated-p7/`, `output/`, real local configuration and
  reports (`p7-local.json`, `dart-handoff.json`, `p7-observation.json`,
  `p7-verify.json`) and local `.dart/` handoff packages.

### Related historical notes

- [P7 single-verification experiment](codex-p7-single-verify.md) (archived, not
  for runtime use)
- [Read-only window observation experiment](codex-window-observation.md)
  (archived, not for runtime use)
- [Handoff bundle format](codex-handoff.md) and
  [Codex desktop authorization](codex-window-authorization.md) provide design
  background; any older operator steps in those notes are not an allowed
  runtime procedure.

### Verification boundary

Verification in this pass is limited to the local build and simulated tests.
Passing simulations only means the isolated modules meet their assertions; it
does not prove that a real model, real desktop or real window creation is
verified or usable.
