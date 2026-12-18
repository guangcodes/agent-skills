# Reusable Review-Fix Handoff Contract

本文件定义 `supervisor_handoff=available|required` 共用的自包含协议。默认 `available` 也必须严格输出这一 schema，不依赖调用方或 sibling Skill 补充字段。

## 需求快照与摘要

进入循环时从用户原文和明确接受的补充建立：

```json
{
  "original_request": "用户原始需求原文",
  "accepted_amendments": [],
  "required_outcomes": [],
  "allowed_scope": [],
  "non_goals": [],
  "acceptance_criteria": [],
  "authorization_boundary": [],
  "authorized_scope_extensions": [],
  "unresolved_decisions": []
}
```

只有用户明确指定退出验证模式时，才增加配对的 `test_mode` 与 `test_mode_reason=user:<mode>`；默认 light 不写入这两个字段。对该 object 使用 UTF-8、`ensure_ascii=true`、key 排序且无多余空白的 JSON 编码，再计算 lowercase SHA-256，得到 `requirement_digest`。后续用户要求变化时旧结果不得复用，必须产生新的需求快照。

仅补齐既定范围内的 reviewer 调用许可时，在主流程 restrictions 记录，保持需求摘要不变。若改变原授权边界、需求或范围，按上文重新冻结，不能以恢复为由沿用旧绑定。交接结果本身不授予外发权限。

## 父级审查输入

用冻结需求及摘要和当前规范快照核对 `begin-fix-window` 已验收的输入，区分两种来源。

- 父级初审仅适用于首个窗口。确认 `latest_review_result` 的 `review_complete=true`、`coverage_status=covered`，保留原 findings。用父级 `baseline_tree` 和本窗口 `fix_window_started.diff_files` 核对基线和完整路径，初审 `reviewed_diff_hash`、`active_fix_input_diff_hash` 和当前 v1 快照的 `diff_hash` 必须一致。初审对象无需重复携带子检查点字段。
- 后续窗口必须核对完整子检查点的 source、覆盖、snapshot contract、baseline、完整路径和含 HEAD 的 hash，不得退回初审规则。

## 累计覆盖证据

按 [覆盖清单](coverage.md) 在工作树外保留独立的 `coverage.json` 及原始批次结果。清单和限制记录随报告提供，保持下列 Supervisor schema 和 checkpoint 摘要算法不变。父级已验收的完整审查可按上节整体复用，按路径和层引用该绑定并注明证据粒度，不推造具体行或关联证据。缺少分项证据的整体结果在源码变化后不能拆分复用。

按覆盖清单验收后，将各批去重后的 findings 合入一个 `review_complete=true` 检查点。只复制最终规范快照字段，禁止拼接 hash。在途分配已收齐、调度未暂停且清单无停止原因后才核验交接。任何缺口、待补审或受限未读改动都不能交接为 covered。已有 findings 允许按独立调用入口先修；其本身不提供可交接证据。被禁止的验证只影响相应验证证据，不能使审查失效或补足审查。

## skill-result.json

```json
{
  "status": "complete",
  "exit_reason": "converged",
  "requirements_snapshot": {
    "original_request": "用户原始需求原文",
    "accepted_amendments": [],
    "required_outcomes": [],
    "allowed_scope": [],
    "non_goals": [],
    "acceptance_criteria": [],
    "authorization_boundary": [],
    "authorized_scope_extensions": [],
    "unresolved_decisions": []
  },
  "requirement_digest": "<lowercase-sha256>",
  "alignment_directive": null,
  "alignment_directive_status": "not_applicable",
  "alignment_resolution_evidence": null,
  "fix_rounds": 1,
  "unresolved_count": 0,
  "coverage_status": "covered",
  "review_checkpoint": {
    "source": "code-review-fix-loop",
    "snapshot_contract": "git-cumulative-diff-sha256-v1",
    "review_complete": true,
    "coverage_status": "covered",
    "review_baseline": "<tree-sha>",
    "reviewed_diff_hash": "<lowercase-sha256>",
    "changed_paths": ["src/example.ts"],
    "findings": []
  },
  "validation_status": "focused",
  "test_mode": "light",
  "test_mode_reason": "default",
  "exit_test_count": 1,
  "exit_test_status": "passed",
  "exit_test_skip_reason": null
}
```

字段规则：

- `status` 只能是 `complete`、`incomplete`、`blocked`；`exit_reason` 必须非空。
- 审查未完成时按实际阻塞源填写 `exit_reason`。外发预检未通过用 `review_transfer_blocked`，宿主拒绝用 `review_approval_denied`，wrapper 失败用本次 `failure_kind`，覆盖预算耗尽用清单的 `stop`。原因不明时报告已知事实。保留的中断状态只供原任务恢复，不能作为完整检查点交接。
- `requirements_snapshot` 必须逐字携带本次循环冻结并用于 review 的完整需求 object；`requirement_digest` 必须由该 object 按上一节规则重新计算得到。后续启动 Supervisor 时直接把这个 object 写为 `requirements.json`，不得从摘要或自然语言重新合成。
- 未收到上层纠偏指令时，`alignment_directive` 和 `alignment_resolution_evidence` 必须为 `null`，`alignment_directive_status` 必须为 `not_applicable`。收到指令时必须逐字回显，状态只能是 `resolved` 或 `unresolved`，并给出非空解决证据；`status=complete` 只允许与 `resolved` 配对。
- `fix_rounds` 为 `0`–`5`；`unresolved_count` 按去重后的台账统计待修复、需要决策、需要澄清和阻塞项。有检查点时必须等于其中 `actionable`、`needs_decision`、`needs_clarification`、`blocked` 的总数。
- `coverage_status` 使用 `covered`、`partial`、`uncovered`。增量结果最多为 `partial`，不得写入 checkpoint。完成和可续接的轮次耗尽都必须有当前完整累计审查的 `covered` 检查点；无法形成时使用 `status=blocked` 和 `review_checkpoint=null`，仍按台账计数，上层停止续接。
- `complete` 只和 `converged + unresolved_count=0` 配对；可续接的轮次耗尽只和 `incomplete + max_fix_rounds_reached + fix_rounds=5` 配对。
- 自行审查时用 `workspace-snapshot.py --baseline <review_baseline>` 在每个独立批次前后采集稳定快照。零修改复用父级审查时保留原始绑定，用同一助手复算一致后输出完整子检查点，不能用增量快照补齐。
- 退出验证字段遵守主 Skill 的一次性阶段规则；执行时 skip reason 为 null，跳过时使用标准原因。

## Finding 状态映射

`review_checkpoint.findings` 使用英文机器状态；中文台账到协议的唯一映射为：

| 中文台账状态 | 机器状态 |
| --- | --- |
| `待修复` | `actionable` |
| `不成立` | `not_actionable` |
| `非本次引入` | `not_introduced` |
| `范围外` | `out_of_scope` |
| `低信号不处理` | `low_signal` |
| `需要决策` | `needs_decision` |
| `需要澄清` | `needs_clarification` |
| `阻塞` | `blocked` |

`已修复`、`已修复-未验证` 保留在人类台账，不作为当前 checkpoint finding 输出。每个机器 finding 必须包含稳定 `fingerprint`、`severity=P0|P1|P2|P3`、非空 `location` 和 `summary`。零修改重分类时例外：必须保留输入 checkpoint 的完整 fingerprint 集合、severity/location，并使用上表中的适当终态，不能清空 findings。
