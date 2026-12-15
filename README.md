# 独立复核门 · review gate

给 DeepSeek Harness 的 `review_gate` 工具：重大改动交付前，把「复核」从一句话变成一个**有证据、可核对、可记账**的动作。

## 为什么

AI 说「已完成」「已复核」不等于真做完了。这个插件把三件事变成硬约束：

1. **动手前抓基线**（baseline）：记录待改文件的 sha256。
2. **交付后查漂移**（drift）：确认改动落在预期文件上。
3. **复核结果入账**（add）：换模型的复核报告必须通过结构校验——BUG 必须引用真实存在的文件:行号、BUG 数必须与报告一致、`converged` 不允许有 BUG——才写进账本，写入用回读回执 + 跨进程锁保证不丢记录。

## 安装

```sh
dsh plugin --profile web add github:Ditey0303/dsh-review-gate
```

安装后在「插件」页启用，重开会话即可用 `review_gate` 工具。

## 用法

在会话里直接让 Agent 调用 `review_gate`：

- `op=classify, files=[...], linesAdded=N, linesRemoved=N` — **先定档**（见下）
- `op=baseline, task=xxx, files=[...]` — 抓基线
- `op=drift, task=xxx` — 比对漂移
- `op=add, task=xxx, reviewer=provider/model, reportPath=..., bugs=N, concerns=N, verdict=converged|not-converged` — 记账复核报告
- `op=list, limit=10` — 查复核账本

## 成本闸门（先 classify，不要什么都审）

| 档 | 条件 | 审不审 | 用谁 | 轮数 |
|---|---|---|---|---|
| **T0** | 只有 `.md/.txt/.svg` 等文档/资源 | **不过门** | — | 0 调用 |
| **T1** | ≤30 行 且 ≤2 文件 | 审 | 免费档 `deepseek-v4.1-flash` | 1 轮 |
| **T2** | ≤200 行 且 ≤6 文件，或命中风险路径 | 审 | 免费档 | 1 轮 |
| **T3** | >200 行 或 >6 文件，或风险路径+大改 | 审 | 付费强模型 `deepseek-v4-pro` | 1 轮 |

- 风险路径：`auth / permission / payment / security / secret / migrate / deploy / release`、`review-gate`、`purge`、`patch.mjs`、`receipt.mjs`、`cordis.patch.yml`、`schedule`、`.env` 等（可用 `riskPaths` 追加）。
- **每项改动最多 1 轮 reviewer**；一轮后剩余 CONCERN 记进账本即可，不为追求 `converged` 反复开审。
- 小活/文档改动不过门，避免无谓的 token 消耗。

## 复核报告格式（必须）

```markdown
## BUG
- 问题 — src/a.js:12 — 复现方式
## CONCERN
- 风险说明
## 未覆盖
- 未验到的路径
结论: not-converged
```

- `## BUG` 区块必须存在；每条 BUG 带 `文件.扩展名:行号`，且文件真实存在、行号在范围内。
- 报告里的 BUG 条目数必须等于 `--bugs`；`converged` 时不允许任何 BUG 条目。
- 报告里的 CONCERN 条目数必须等于 `--concerns`。
- 「结论:」行必须与 `verdict` 一致，且全文结论不能互相矛盾。
- 证据路径按「绝对路径 → `root`（可选）→ 报告所在目录」解析，不依赖当前工作目录；只校验普通文件，超过 8MB 的证据跳过行号检查。

## 数据

默认写在 `~/.dsh/review-gate/`：`baselines/*.json` + `reviews.jsonl` + `receipts.jsonl`。可用 `dataDir` 覆盖。

基线同时记录文件的原始路径与绝对路径（`schemaVersion: 1`），`op=drift` 因此不依赖当前工作目录；`op=add` 也把 `reportPath` 记成绝对路径。旧格式基线仍可读取，`op=drift` 会返回 `legacy: true`，建议重新抓一次基线。

`op=baseline` 与 `op=add` 会返回 `receipt: { verified, logged, bytes }`：`verified` 表示写入后回读哈希一致，`logged` 表示回执日志是否落盘。回执日志写失败不影响本次写入，但结果里会附 `warning`。

## 适用

- DSH 0.2.2-rc.5 及以上（测试于 0.3.0-rc.1）。
- 无外部依赖，纯 Node；不联网、不上传任何数据。
