---
name: code-review-fix-loop
description: Use when Codex needs to resolve actionable findings from a local code review, repeat review after fixes, or coordinate a review-fix-review cycle for staged, unstaged, untracked, branch, or commit changes; not for read-only review requests, GitHub review threads, CI-only failures, deployment, or production operations.
---

# Code Review Fix Loop

## 核心职责

冻结范围和需求，核实 findings，按根因批量修复。已核实的明确 findings 可先修，其他情况先全量初审。中间批次独立增量复审，收尾用独立全量累计审查。每批持久化修复都必须复审。所有 reviewer 只读。轮内不自行测试，收敛或达到五轮上限时至多执行一次退出验证。

## 入口边界

使用本流程：

- 用户要求修复已有本地 review findings、修完复审或持续处理直到收敛。
- 当前目标是 staged、unstaged、untracked、branch 或 commit diff。
- 本地 working-tree review 所在的 Git 仓库已有至少一个 commit 和有效 `HEAD`；尚无初始 commit 时必须先停止并提示建立基线，本流程不把 unborn `HEAD` 隐式解释为空树。

改用专门流程：

- 只读审查：使用原生 `/review` 或 `codex exec review`。
- GitHub review threads：使用 `gh-address-comments`。
- GitHub Actions：使用 `gh-fix-ci`。
- 部署、迁移、生产数据、队列、Redis：退出本循环，明确影响范围、授权边界、停止条件、验证和回滚方案后等待用户确认。

## 状态与台账

初始化：

```text
fix_round = 0
max_fix_rounds = 5
initial_review_count = 0
cumulative_review_count = 0
coverage_status = uncovered
coverage_manifest = unset
restrictions = []
validation_status = unverified
round_test_mode = none
test_mode = light
test_mode_reason = default
exit_test_count = 0
exit_test_status = not_run
exit_test_skip_reason = unset
initial_scope_files = []
review_baseline = unset
current_diff_paths = []
last_cumulative_review_diff_hash = unset
snapshot_contract = git-cumulative-diff-sha256-v1
round_paths = []
cumulative_changed_paths = []
external_validation_evidence = []
supervisor_handoff = available
requirements_snapshot = unset
requirement_digest = unset
alignment_directive = unset
alignment_directive_status = not_applicable
alignment_resolution_evidence = unset
ledger = []
```

台账字段：

```text
| ID | 来源轮次 | 严重度 | 文件位置 | 场景/影响 | 状态 | 执行 Skill | 证据/下一步 |
```

状态只使用：`待判断`、`待修复`、`已修复`、`已修复-未验证`、`不成立`、`非本次引入`、`范围外`、`低信号不处理`、`需要决策`、`需要澄清`、`阻塞`。

`coverage_status` 只表示 reviewer 覆盖，使用 `covered`、`partial`、`uncovered`。`validation_status` 单独表示本 Skill 的退出验证证据，使用 `unverified`、`focused`、`complete`、`failed`、`blocked`。`exit_test_status` 使用 `not_run`、`passed`、`failed`、`blocked`、`skipped`。不得用测试结果替代 review 覆盖，也不得用 review 通过替代行为验证。只有 `coverage_status=covered` 且检查点有效才允许声明完成。

`round_test_mode` 固定为 `none`，不得改变。`test_mode` 只控制退出验证，使用 `none`、`light`、`deep`；`test_mode_reason` 使用 `default`、`user:none`、`user:light` 或 `user:deep`。`exit_test_count` 统计退出验证阶段，不统计阶段内的命令数，且不得超过 `1`。执行退出验证时 `exit_test_skip_reason=null`；跳过时必须记录标准原因 `user_disabled`、`no_persistent_change`、`no_applicable_automated_test` 或 `blocked_before_exit_validation`，不能只写 `not_run` 或笼统的 `skipped`。

`supervisor_handoff` 默认是 `available`：最终除人类可读报告外，还按 [references/handoff-contract.md](references/handoff-contract.md) 输出可复用的结构化结果，使本次调用达到五轮上限后可以被 `bounded-review-fix-supervisor` 直接接管。开始循环时按该文件固定完整 `requirements_snapshot` 并计算 `requirement_digest`；被上层 Supervisor 调用时改为 `required`，逐字采用父级提供的完整 snapshot 和 digest，并核对二者匹配。若父级还提供 `alignment_directive`，必须把它作为本窗口约束，并在最终结果逐字回显，同时返回 `alignment_directive_status=resolved|unresolved` 和非空 `alignment_resolution_evidence`；没有指令时保持 `null + not_applicable + null`。带指令的结果只有证明 `resolved` 才能声明 `complete`。两种模式使用同一 schema，不改变本 Skill 的五轮上限、review 范围或测试归属，也不依赖 sibling Skill；不得由调用方补造缺失的需求、纠偏状态或 review 证据。

开始修复前冻结 `initial_scope_files` 和 `review_baseline`。独立调用时，`uncommitted` 用启动时 HEAD tree，`base` 用 merge-base tree，`commit` 用目标提交的比较基线 tree。上层调用沿用其冻结 tree 和已登记范围。每次从该 tree 计算完整 `current_diff_paths`。只允许原范围和明确纳入的直接依赖，读取关联代码不扩大写权限。若目标无法准确表示为原改动加当前修复，先在授权范围内隔离，否则阻塞。范围外漂移必须熔断。

`round_paths` 记录本批实际修改，含删除、重命名两端和恢复至基线的路径。取各批并集为 `cumulative_changed_paths`，用于退出验证。

先用各层 `git diff --name-only --no-renames --ignore-submodules=none -z`（冻结 tree 到 HEAD、--cached HEAD、工作区，含重命名两端）及 `git ls-files --others --exclude-standard -z` 清单筛查安全限制，禁止读取的改动按下文单列，禁止先读内容再筛查。需要冻结或交接工作区快照时，始终使用本 Skill 自带的规范助手，不依赖任何 sibling Skill：

```bash
python3 <skill-dir>/scripts/workspace-snapshot.py \
  --project-root <git-root> --baseline <review-baseline-tree>
```

助手输出 `snapshot_contract=git-cumulative-diff-sha256-v1`、baseline、HEAD、完整 changed paths 和 `diff_hash`；changed paths 与 hash 都覆盖 `baseline → HEAD` committed diff、staged、unstaged 和 untracked，并显式覆盖仓库或 submodule 配置中的 ignore 选项。每次 reviewer 前后各采集一次；只有 contract、baseline、HEAD、paths 和 hash 全部相同才接受该 review。上层可以用同版本算法独立复算，但不得替子 Skill 补造旧快照。changed gitlink 或 dirty submodule 无法形成该规范快照，必须阻塞。

## 调度矩阵

| 任务 | 执行规则 |
|---|---|
| 独立只读审查 | `scripts/run-review.sh`，底层为 `codex exec review` |
| 判断 finding 是否成立 | 对照当前代码、触发场景和可复现证据独立核对；reviewer 结论不是事实本身 |
| 根因未知、已有测试失败或行为异常 | 先检查调用方提供的证据并定位根因；本 Skill 不为修复轮次自行启动测试，其他流程要求的诊断由其要求方管理 |
| 修复 bug 或改变行为 | 只做符合现有模式的最小修复，记录为 `已修复-未验证`，等待复审和退出验证 |
| 仓库开发流程、用户或上层 Skill 要求 TDD、preflight 或其他测试 | 由提出要求的流程调度、记录和解释；保留证据来源，不计入 `exit_test_count`，不得冒充为本 Skill 的退出验证 |
| 本 Skill 的自动化验证 | 只在符合条件的退出阶段执行一次；默认 `light`，用户明确要求时才使用 `deep` |
| 完成声明与证据核对 | 逐项记录实际命令、结果与未验证边界；不得把静态推理、review 通过、外部证据或未执行的测试写成本 Skill 的验证成功 |
| 权限、数据口径、schema 或架构决策 | 标记 `需要决策` 并停止自动修复；列出必须由用户确认的决策、约束与验收标准 |
| UI 交互或视觉链路 | 若由其他流程要求验证，则由该流程管理；本 Skill 只有在用户明确选择适用的 `deep` 退出验证时才自行运行 Playwright |
| PR review threads | `gh-address-comments` |
| GitHub Actions 失败 | `gh-fix-ci` |
| 生产或远程状态变更 | 退出本循环，报告影响范围、所需授权、停止条件和回滚入口 |

## 测试归属与退出授权

### 修复轮次内零测试

本 Skill 在所有修复轮次中保持 `round_test_mode=none`，不得因为用户选择了 `light/deep`、代码风险较高、finding 数量较多或为了获得更强完成声明而自行运行 test、lint、typecheck、build、integration、E2E、smoke、Docker、网络检查或其他自动化验证，也不得把模式自动升级为 `light` 或 `deep`。

这不是整个任务期间的全局禁测令。仓库开发流程、用户要求或上层 Skill 要求的 RED/GREEN、TDD、preflight 或其他测试，由提出要求的流程负责调度和管理；本 Skill 可以引用其明确绑定当前 diff 的结果，但必须记录为 `external_validation_evidence`，不得增加 `exit_test_count`、改变 `test_mode`、替代本 Skill 按契约需要执行的退出验证，或声称这些命令由本 Skill 执行。

### 退出验证模式

初始化时固定退出验证模式：

- 用户未提及自动化测试：使用 `light`，记录 `test_mode_reason=default`。
- 用户要求“自动化测试”“测试一下”“运行测试”或“轻量测试”：使用 `light`，记录 `test_mode_reason=user:light`。
- 只有用户明确要求“深度测试”“完整测试”“全量测试”或“所有自动化测试”时，才使用 `deep`，记录 `test_mode_reason=user:deep`。
- 用户明确禁止自动化测试时使用 `none`，记录 `test_mode_reason=user:none`。
- 要求含糊时选择 `light`。任何风险判断、reviewer finding、仓库规模或调用方默认值都不得把 `none/light` 自动升级为 `deep`。

这里的“用户明确”只指当前任务中的用户原始要求及用户明确接受的补充。被上层 Skill
调用时，应接收原始用户要求、用户明确接受的补充和现成 findings。调用方只能原样透传
用户明确指定的 `test_mode` 与配套 `test_mode_reason=user:<mode>`；用户未指定时必须省略
这两个字段，由本 Skill 使用 `light/default`。调用方不得默认、推断、建议、升级或降级
测试模式。调用方生成的摘要、风险建议或与用户原文不一致的模式字段都不构成用户授权；
本 Skill 必须对照用户原文核验透传值，不匹配时不得采用。

模式边界：

- `none`：本 Skill 不运行退出验证，`exit_test_status=skipped`、`exit_test_skip_reason=user_disabled`、`validation_status=unverified`。
- `light`：退出时只运行覆盖全部 `cumulative_changed_paths` 的最小直接相关自动化测试；禁止全工作区 test、完整 lint/typecheck/build、integration、E2E、smoke、Docker、网络或远程检查。全部通过后 `validation_status=focused`。
- `deep`：退出时运行一次与仓库规则和累计修改风险相称的完整本地验证矩阵，包括适用的 test、lint、typecheck、build、integration、E2E 和本地 smoke；仍不得连接生产、修改远程状态或执行不可逆操作。全部通过后 `validation_status=complete`。

“一次退出验证”表示一个冻结的验证阶段；该阶段可以包含一组与模式相符的命令，但每条命令只执行一次，不得把阶段拆开后重复运行。测试计划必须依据全部累计修改路径和适用的仓库规则形成，不能只覆盖最后一个修复批次。

### 高风险但未授权 deep

若修复实际改变以下高风险行为，而用户未明确选择 `deep`，不得自动升级；应把 `deep_not_requested`、具体文件或模块、风险边界和可能影响写入对应 finding 的 `证据/下一步`，并汇总到最终“未验证边界”：

- 身份认证、权限、密钥或安全边界；
- 计费、额度、账户归属或资金相关规则；
- schema、持久化格式、数据兼容性或迁移路径；
- 事务、并发、幂等、重试或任务状态机；
- 公共 API、跨服务契约或广泛复用的核心基础设施。

该警告不是新的 bug、`待决策` 或自动修复项。即使 `light` 退出验证通过，涉及此类警告时也只能报告 `validation_status=focused`，不得宣称完整验证。

## 退出验证阶段

只在以下条件全部满足时运行本 Skill 的退出验证：

- 至少一个修复批次产生了持久化修改，`cumulative_changed_paths` 非空；
- 主循环因 findings 收敛完成或 `fix_round >= max_fix_rounds` 而准备退出；
- `test_mode` 不是 `none`。

跳过退出验证时，按以下顺序取首个匹配的 `exit_test_skip_reason`。

1. 用户明确禁测（`test_mode=none`）时必须跳过验证，使用 `0 + skipped + unverified + user_disabled`。
2. 退出验证前已阻塞（`status=blocked`）使用 `blocked_before_exit_validation`，即使修复轮次为零。
3. 未阻塞且没有产生持久化修改（零轮修复）使用 `no_persistent_change`。
4. 有持久化修改但确实没有适用自动化测试时使用 `no_applicable_automated_test`，并在台账中说明依据。

跳过时记录 `exit_test_count=0`、`exit_test_status=skipped`、`validation_status=unverified` 和未验证边界。若存在适用测试但因本地环境无法启动，则启动一次退出验证阶段并记录 `exit_test_count=1`、`exit_test_status=blocked`、`exit_test_skip_reason=null`、`validation_status=blocked` 和最小阻塞证据。

符合条件时：

1. 按 `test_mode` 和全部 `cumulative_changed_paths` 冻结测试计划。
2. 执行该验证阶段一次并令 `exit_test_count=1`；不得在本次调用中启动第二次退出验证。
3. 全部通过时，设置 `exit_test_status=passed`，按模式把 `validation_status` 设为 `focused` 或 `complete`，并把被该证据覆盖的 finding 从 `已修复-未验证` 更新为 `已修复`。
4. 任一命令失败时，保存失败命令和最小错误证据，区分本次回归、基线失败、环境失败与原因未知，把问题随台账输出：本次引入且范围内的问题记为 `待修复`，基线问题记为 `非本次引入`，环境问题记为 `阻塞`，无法判断时记为 `需要澄清`。
5. 失败后设置 `exit_test_status=failed`、`validation_status=failed`，本次调用不得修改代码，也不得返回修复循环、重新启动 reviewer 或再次运行测试；最终结果不得声明完成。环境导致验证无法执行时使用 `blocked` 而不是 `failed`。

达到修复轮次上限时，即使台账仍有未终结 finding，也按上述条件执行至多一次退出验证，并把既有未终结项与测试新增项一起输出；验证通过不能把轮次耗尽或未解决问题转换为成功。

## Reviewer 分层

### 全量与复用

先核对已有独立只读结果。仅当需求快照及摘要一致、原始范围与冻结 tree 一致、审查前后规范快照稳定且仍匹配当前工作区、确实覆盖完整累计 diff、没有后续持久化写入且证据仍有效时，直接复用初审、回退或收尾全量结果。复用不增加审查次数，仍须核实 findings 和纠偏指令。父级初审按[交接契约](references/handoff-contract.md#父级审查输入)核对窗口状态，后续窗口严格核对子检查点。绑定缺失或不符时阻塞，不能补造或用重复初审掩盖。

独立调用缺少有效全量结果时，在冻结需求、基线、当前快照和允许修改的范围后，按下表选择入口。用户指定先审时优先遵照。父级已验收输入继续按交接契约核对。

| 入口条件 | 下一步 |
|---|---|
| 用户明确要求先审、没有可核实 findings、或首批根因或影响范围不清 | 全量初审 |
| 已逐项确认首批 findings 的触发条件、当前代码根因、累计差异归属和影响边界，且修复可独立落在授权范围内 | 可先修首批，再独立审查修复后的完整累计差异 |

先修时把依据、选择及冻结快照写入台账，首批计入五轮上限。已有 findings 本身不计入覆盖。其他线索继续入账并由首批修复后的累计审查独立核对；不能确认首批边界时使用全量初审。先修分支保持 `initial_review_count=0`，首次成功全量计入 `cumulative_review_count`。初审、回退、预计收尾和第五批统一按 [覆盖清单与调度](references/coverage.md) 执行。先筛查并生成带 inventory 的清单，按清单的 `assigned` 入口启动。单批一次累计，多批局部补位后做 cross。禁止用原始 scope 命令绕过清单。
完整累计 diff 包括冻结基线到 HEAD 的 committed 变化及 staged、unstaged、untracked 各层，即使净变化相消也分别检查。覆盖原触发场景和潜在回归，按需读取关联代码，禁止全仓扫描。只有独立证据覆盖全部差异及跨模块关联，快照稳定并复核原始证据后，才记录 `last_cumulative_review_diff_hash` 并把 `coverage_status` 设为 `covered`。实际成功初审计入 `initial_review_count`，修复后全量计入 `cumulative_review_count`。一次完整累计审查只计一次。分批、补审和关联审查均不单独计数。结果有缺口，立即复用有效部分并只补审缺口，不得整轮重跑或直接熔断。所有批次的 findings 随到随记，完整初审通过后进入核实和修复。

### 增量复审与回退

```bash
<skill-dir>/scripts/run-review.sh --quiet-events --output <temp-result> --context "$facts" incremental <review-baseline>
```

两种审查都用简短脱敏的 `facts` 传递需求、已确认决策和范围边界、相关历史指纹与触发条件、本批变更及影响线索。参数会进入命令行，只提供事实，不附修复结论、期望裁决或原始日志。reviewer 独立核对范围、严重度和代码证据。

- 复用上一份稳定快照、批前后 Git diff 和实际编辑记录，定位各层新增、修改及消失的片段。同路径再改、撤销和未跟踪内容变化不能靠路径集合差或总 hash 还原。增量上下文给出相关路径、符号和前后行为差异。若批前内容已在 Git 中，编辑前记录已筛查路径的确切 blob（如暂存层的 `git rev-parse ":$path"`），连同批后版本供 reviewer 独立比对。只引用已核对且允许读取的对象，不为取证暂存、提交或改写工作区。其余情况留存批前后差异，按授权附最小脱敏片段，不能仅凭口述变化认定可复核。
- 不得只审 `round_paths` 或使用 `paths` 模式代替增量。沿变化追到直接依赖和调用方、同一业务规则的其他入口、独立实现及对应测试，包括未修改的关联代码。复核原问题、边界场景、同根因遗漏与可能引入的回归。
- 相关实现、依赖、配置、测试、需求及业务规则未变且能证明仍适用时，复用未受影响的审查和外部验证证据，不因换轮或换 reviewer 重跑。输入变化则撤销受影响的结论并重新核验，外部测试仍由原流程管理。需求变化按交接契约重新冻结，不能沿用旧摘要。
- 轮间差异或影响范围无法可靠确定、所依赖的审查证据失效、业务规则大范围变化时直接改做全量累计审查。增量 reviewer 返回 `FULL_REVIEW_REQUIRED` 或指出同类不确定性时，保留问题线索，立即对稳定快照回退全量。增量遗漏时仍用 incremental，在 facts 中以 outstanding IDs 标明缺口，仅补审这些项及其关联影响。主流程按本次增量逐项记录次数和进展，执行[同一补审上限](references/coverage.md#驱动-next)，耗尽则停止。无法界定影响时回退累计调度。增量回执不传给 review_coverage.py。启动失败、越权和范围外漂移不得用回退绕过。
- 每次持久化修改立即撤销当前检查点，清空全量 hash，按覆盖清单撤销受影响证据，余下有效证据最多记 partial。接受增量结果只记 `partial` 和实际覆盖范围，不更新全量计数或 hash，不生成检查点。

## Reviewer 与验证职责

- 每次实际调用 reviewer 前先核对下方外发授权，再按“Reviewer 启动权限”处理宿主权限。只读限制写操作，源码仍可能发往模型服务。
- 所有 review 只允许只读分析。reviewer 和主流程在 review 阶段都不得运行 test、lint、typecheck、build、integration、E2E、smoke、Docker、网络或远程检查。
- reviewer 只做代码审查；本 Skill 的自动化验证只发生在符合条件的退出阶段。外部流程要求的测试保持其原始归属并单独记录。
- reviewer 没有修改代码时，已有且仍绑定当前 diff 的外部证据不会因 review 本身失效，不得为 reviewer 重复执行。
- reviewer 不得读取 `.env.local`、`.env.*.local`、credential、token、cookie、私钥或其他被 Git 忽略的凭据文件。
- 若 reviewer 无法通过仓库规则遵守上述边界，先使用可自动恢复的隔离方式让本地凭据对 reviewer 不可见；无法安全隔离时标记 `阻塞`，不得直接暴露凭据。
- wrapper 必须保持只读、使用 `--ephemeral --json`，并在 Git 根目录解析路径和启动 reviewer。由于当前 CLI 的 `--uncommitted`、`--base`、`--commit` 与自定义 review 指令互斥，wrapper 应把 scope 解析为明确的工作树范围或 commit SHA，再通过自定义只读指令调用 reviewer；不得退回无法携带禁测规则的 scope flag。仅当本轮生成新的非空结果且 reviewer 成功时才报告成功；reviewer 失败、结果缺失或原始授权范围不明确均视为 `阻塞`。
- 调用 reviewer 时默认使用 `--quiet-events --output`：详细 JSONL 写入结果旁的 `.events.jsonl`，CLI stderr 写入 `.stderr.log`，耗时、事件/错误/结果字节数和退出状态写入 `.metrics`，主流程只读取最终结果与必要指标。等待 reviewer 时每次等待 30–60 秒，不要高频轮询、重复读取事件流或把完整事件历史送回模型。
- `--output` 必须位于 Git worktree 外的系统临时目录；wrapper 对结果及三个 sidecar 路径执行 fail-closed 检查并拒绝 symlink。不得让 reviewer 产物进入被冻结的 diff，也不得用仓库内相对路径作为输出。

### 外发授权与宿主审批

先复用有效审查结果，无需启动就不请求外发授权。首次启动前核对实际接收服务（含自定义提供方）、仓库、拟发送的差异、必要关联代码和脱敏 facts，含未跟踪内容及审查阶段。目的地不明、无法隔离禁发数据或策略禁止时阻塞，不用用户确认覆盖禁令。

按适用策略核对授权依据，需要明示同意时只认当前任务可核验的用户原文。调用 Skill、仓库指令、历史命令获批或交接摘要均不能代替同意。在现有 restrictions 中记授权来源引用、范围和限制，不保存凭据。后续批次、补审、跨模块、增量和最终复审在同一任务、仓库、服务且仍在有效授权范围内时直接复用，不重复询问。逐次检查撤销、期限、阶段和内容边界，单次或指定快照授权不得扩大。仅对缺少授权且策略允许的部分请求确认。用户明确拒绝或撤销时停止，不再追问。

缺少必要同意时暂停，说明外发风险，按实际缺口替换占位符后提供可复制文本，不预选同意或扩大已有授权：

> 我授权仅在本次〈任务〉中，将〈仓库及范围〉的非敏感差异、必要关联代码和脱敏上下文发送至〈实际服务〉，仅用于〈审查阶段〉的独立只读审查。排除凭据、真实敏感数据及其他禁发内容。

每次调用仍须遵守宿主自动审批。宿主拒绝立即停止，保留脱敏原因，不换命令、服务、沙箱或执行入口重试。仅当拒绝明确因缺少可补充的外发授权时提示上述缺口。已有充分授权仍被拒时报告实际策略阻塞，不循环索要同意。宿主可能在 wrapper 启动前拒绝，不能从缺失或旧的 metrics 推断拒绝原因。

### Reviewer 启动权限

`run-review.sh` 的 CLI 进程需要使用原有 `CODEX_HOME` 中的认证、日志、SQLite 和运行状态。
`--sandbox read-only` 限制 reviewer 生成的命令；外层工具沙盒仍会约束整个 CLI 的启动。
在宿主已知不允许该运行时访问的环境中，由调用方使用宿主的单次命令授权启动这个
wrapper（Codex exec 工具为 `sandbox_permissions="require_escalated"`），并说明只读审查范围和
输出路径。普通脚本不能自行解除父进程的沙盒；不要在脚本里实现提权或自动改权限。
外层授权必须限定到已检查的启动命令，不设置通用命令永久放行规则，不要求 Full access。
授权会放行该启动命令的外层限制，并非只给日志目录增加写权限；子 reviewer 的只读约束仍须生效。

自带 `scripts/review_runtime.py` 固定 `approval_policy="never"`，忽略用户/项目 execpolicy
规则，关闭 reviewer 的应用、插件、钩子、通知回调、浏览器/电脑操作、多代理及 memory；保留
模型配置与原有认证位置。启动前仅枚举 MCP 配置元数据，逐个禁用并再次确认，无法确认就阻塞。
不以空 MCP 配置表、提示词或 shell 只读作为其他工具只读的证明。要求当前 CLI 支持这些
参数和配置；管理策略冲突或版本不兼容时保留阻塞，不移除限制重跑。不复制认证、不改
`CODEX_HOME`、不删除数据库、不扩大整个会话的可写目录。

默认 quiet 模式的 `.metrics` 包含 `failure_kind`。`startup_permission_denied` 只表示
app-server 初始化遭遇权限拒绝，是外层授权候选；日志数据库的 readonly 警告本身不充分。
尚未授权的启动失败可由宿主审核后重试一次；授权被拒绝或已授权后仍失败则停止并保留证据。
`authentication_failed`、`capability_check_failed`、`timeout`、`missing_result` 及其他失败
分别诊断，不盲目提权。执行最多 30 分钟，超时终止本轮进程组；需要调整时明确诊断后再修改策略。
能力检查失败时，stderr 中的 `capability_diagnostics_path` 指向工作区外的私有原因日志；
只保存底层 stderr，不保存可能包含凭据的 MCP inventory JSON，读取后脱敏再报告。

### 恢复被阻塞的审查

预检暂停、审批拒绝和启动失败均保留当前步骤、台账、快照、清单及增量缺口，不提交回执，不消耗补审次数，不增加 `fix_round`。只有成功审查留下的覆盖缺口才走补审。按[交接契约](references/handoff-contract.md)报告阻塞，指出恢复所需的证据和清单位置。

仅在原阻塞原因已解除（如用户补齐所缺授权）且宿主允许重新申请时恢复，重新接受宿主审批。核对原任务、需求摘要、仓库、基线、范围及原始证据，重新筛查路径和外发边界并采集规范快照。绑定缺失或不符时阻塞。快照和依赖未变则沿用原清单的未结任务或原增量缺口，从中断处继续，不重置轮次、预算或启动重试上限。尚未建立清单时继续原初始化。

等待期间源码或证据依赖变化时立即撤销旧检查点，按[源码变化](references/coverage.md#源码变化)处理批间意外漂移，增量按原回退规则处理。重新核对实际发送范围。范围外或无法解释的变化仍熔断。使用新的输出路径，前后重新采集快照，成功后继续原循环，不切换 `/review` 或外部终端。

## 主循环

1. **初始化**。冻结用户目标、需求、授权范围、基线和测试模式，按入口条件复用全量、先修已核实批次或做全量初审。所有审查结果都回到第 2 步。
2. **核实与去重**。按下节更新同一台账，检查熔断。尚有可自动修复项且未满五轮则进入第 3 步。没有待修复项或已满五轮则进入第 5 步。其他熔断优先，不能用轮次耗尽掩盖阻塞。
3. **集中修复**。动手前按下节核齐根因和影响，按严重度处理。同根因集中修复。不同根因均满足自动修复条件、彼此独立、组合影响可核实且无需中间裁定时，合为一批，逐项保留触发和验收证据。后项依赖前项复审或合并影响不清时拆批。记录高风险边界及适用的 `deep_not_requested`。有持久化修改才更新路径、标记 `已修复-未验证` 并执行 `fix_round += 1`。无进展且仍有有效问题时阻塞。reviewer 调用、回退和测试都不计修复轮次。
4. **每批复审**。先修入口的首批、第五批、预计收尾（已处理全部已知待修复项且无待追查的影响）或命中回退条件时直接全量，一次兼作批后复审和最终审查。其余中间批次增量复审。复审完成回第 2 步，不得跳过第五批复审或开始第六批。
5. **最终全量累计审查**。已有满足复用条件的完整结果直接使用，否则执行独立全量累计审查并回第 2 步。增量通过不能结束任务。最终全量发现有效问题且未满五轮时继续修复和复审，不重置轮次。满五轮仍有可修复项时按耗尽交接，已收敛则按收敛退出。
6. **退出验证与报告**。按既定条件至多执行一次退出验证。交接前复核当前快照，验证期间或之后若有漂移，拒绝旧检查点并阻塞，不重启循环。

### 核实与去重

对照冻结需求、基线、当前代码和触发证据判断。累计 diff 引入、授权范围内且可复现的问题均入账，不要求由最后一批引入。用稳定的 `path|symbol|root-cause|trigger` 指纹关联历史，行号或措辞变化不另计。原问题未解决则重开原项，修复引入的回归、同根因遗漏、此前未发现的问题分别记录来源。独立触发场景保留各自指纹、严重度和证据，同根因只合批，不吞并。范围外、非本次引入或低信号项按事实分类并记录理由。reviewer 未再次提及不能证明问题已解决。

首次修复前从被破坏的规则出发，用符号引用和定向搜索一次核对各入口、公共与独立实现、调用链、边界及失败路径，把对应测试或验收证据记入原台账。批后对照实际编辑片段及 inventory，沿依赖重查受影响项和新增入口。原问题未解时重开原项并复核触发条件，同根因遗漏时扩查入口和独立实现，修复回归追到本批变化和调用方，新问题单独核实。连续两轮出现同一根因（含不同指纹）时，先说明上次遗漏原因并重新核对规则和影响范围，再决定修法。范围未缩小等熔断条件仍优先。

## 自动修复条件

仅在以下条件全部满足时自动修复：

- finding 有具体触发场景且经代码事实验证成立；
- 修法符合现有模式，不改变未确认的业务、权限、schema 或数据语义；
- 修改局限于 `initial_scope_files` 及直接依赖；
- 修法明确且可由代码事实和独立复审核实，退出验证前保持 `已修复-未验证`。

否则标记 `需要决策`、`需要澄清` 或 `阻塞`。若仓库开发流程、用户或上层 Skill 另外要求 TDD 或测试，仍由该要求方管理，不得把其工作转化为本 Skill 的轮内测试模式。

## 熔断与安全

以下任一条件成立即停止循环：

- `fix_round >= max_fix_rounds` 时停止新增修复，仍须完成第五批全量复审并按退出验证规则处理；
- 同类失败重复出现且范围没有缩小；
- 连续两次独立审查检查点的 finding 指纹与相关 diff hash 均未变化。同一快照的增量、回退和收尾全量只算一个检查点，以全量结果为准，不重复计入停滞或同根因复发；
- 修复持续扩大影响面；
- reviewer 确认技术阻塞、同一缺口已用完三次补审或连续两次补审无新增有效覆盖。补审期间只按覆盖进展判断停滞，不套用修复轮次、同类失败或 finding 重复条件；
- 需要生产、远程、凭据或不可逆操作；
- 需要用户决定产品或数据语义。

除达到修复轮次上限外，其他熔断条件默认不启动退出验证；只报告已有证据和未验证边界。不得回滚用户无关改动，不得执行破坏性 Git 操作，不得把 secret、生产连接串或未脱敏日志发送给 reviewer 或测试进程。

## 最终输出

始终输出：

```text
修复总结：
结果状态：complete | incomplete | blocked
修复轮次：fix_round/max_fix_rounds
首次全量 review：initial_review_count
修复后累计全量 review：cumulative_review_count
修复项摘要：
已修改：
累计修改范围：
现存问题：
待决策项：
待澄清项：
已验证：
外部验证证据：
未验证边界：
原生 reviewer：区分增量范围、全量与复用
覆盖清单：文件和差异范围、批次、复用、跨模块结论、缺口原因和解决建议
效率：按清单说明各模式次数、墙钟与累计耗时、补审、重复、停滞、环境与审批等待
安全限制：分别记录禁止读取和禁止验证的对象、依据与影响
coverage_status：
validation_status：
round_test_mode：
test_mode：
test_mode_reason：
requirement_digest：
exit_test_count：
exit_test_status：
exit_test_skip_reason：
退出原因：
```

`修复项摘要` 每项包含 ID、严重度、位置、最终状态、执行 Skill、修复摘要和验证证据；没有修复项时写 `无已修复项`。高风险但未明确选择 `deep` 的对应项必须包含 `deep_not_requested`。退出测试发现的问题必须进入同一台账并保留来源和分类。`coverage_status=partial/uncovered` 时只能声明台账内没有未终结 finding，不得声明完整审查范围没有新的 actionable finding；`validation_status=failed/blocked` 或台账仍有未终结项时，`结果状态` 不得为 `complete`。

### 可复用结构化结果

无论 `supervisor_handoff=available` 还是 `required`，都在上述人类可读报告之外严格按 [references/handoff-contract.md](references/handoff-contract.md) 生成机器可读结果。`available` 不等待 sibling Skill 提供 schema；`required` 必须与调用方给定的同版 schema、完整 `requirements_snapshot` 和 `requirement_digest` 一致。结果遵守：

- 仅在完整检查点有效、台账已收敛且退出验证未失败或阻塞时使用 `status=complete`、`exit_reason=converged`、`unresolved_count=0`。
- 第五个修复批次后的完整累计 review 仍有可修复 finding 且无其他熔断时，使用 `status=incomplete`、`exit_reason=max_fix_rounds_reached`、`fix_rounds=5`；不得把本 Skill 的轮次耗尽伪装成 blocked。
- 返回最后一次已接受的完整累计 review 检查点，包括 `source=code-review-fix-loop`、`snapshot_contract=git-cumulative-diff-sha256-v1`、`review_complete`、`coverage_status`、冻结的 `review_baseline`、`reviewed_diff_hash`、完整 `changed_paths` 和当前 findings。`reviewed_diff_hash` 与 `changed_paths` 必须逐字复制本 Skill 在最终 review 后由 `workspace-snapshot.py` 生成的当前快照字段；内部的 `last_cumulative_review_diff_hash` 与 `current_diff_paths` 只能作为来源状态，不能以不同字段名输出。
- 只有检查点确实绑定当前工作区、`coverage_status=covered` 且 review 后没有持久化写入时，才可将其作为可复用检查点返回。无法满足时返回 `status=blocked`、`review_checkpoint=null` 和真实阻塞原因，仍按台账统计未解决项。
- finding 必须保留稳定 fingerprint、状态、严重度、位置和摘要；`unresolved_count` 必须等于所有待修复、需要决策、需要澄清和阻塞项的数量。
- 顶层必须携带本次 review 实际使用的完整 `requirements_snapshot` 及其 `requirement_digest`，使后续 Supervisor 能原样恢复需求基线；不得只输出 digest 或重新概括需求。
- 顶层必须携带 `alignment_directive`、`alignment_directive_status` 和 `alignment_resolution_evidence`。未收到指令时只能是 `null + not_applicable + null`；收到指令时逐字回显，状态只能是 `resolved|unresolved` 且证据非空。存在未解决指令时不得返回 `status=complete`，即使最后累计 review 没有 actionable finding。
- 中文台账状态到机器 finding 状态只能使用 handoff contract 的固定映射；`已修复` 与 `已修复-未验证` 只留在人类台账，不得伪装成当前未终结 finding。
- 已核验父级初审或完整子检查点、但所有 finding 经独立核对均不成立且没有持久化修改时，复用该审查并按子检查点格式返回，必须保留其完整 fingerprint 集合、severity 和 location，只把对应状态改为 `not_actionable`、`not_introduced`、`out_of_scope` 或 `low_signal`；不得用空 findings 冒充重新 review 后的 clean 检查点。
- `test_mode`、`test_mode_reason`、`exit_test_count`、`exit_test_status`、`exit_test_skip_reason` 和 `validation_status` 仍只描述本次调用自己的退出验证，不得替上层汇总或改写。

这份交接允许上层在完全相同的 diff 状态下直接复用本 Skill 的累计 review；它不授权本 Skill 突破五轮上限。是否开启下一个五轮窗口由上层决定。
