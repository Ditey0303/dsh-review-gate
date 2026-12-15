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
- `op=drift, task=xxx, files=[...]` — 比对漂移；`files` 可选，传本次申报改动的清单
- `op=status, task=xxx` — 组合判定：基线时间 + 复核快照 + 最近一次复核记录 → `gate.allowed`
- `op=add, task=xxx, reviewer=provider/model, reportPath=..., bugs=N, concerns=N, verdict=converged|not-converged` — 记账复核报告
- `op=list, limit=10, task=xxx` — 查复核账本（可按任务过滤，坏行返回 `badLineNumbers`）
- `op=verify, task=xxx, limit=50` — 复核历史：重算报告哈希、检查复核后文件是否又变过，并用入账时的 `root` 重放证据解析

## 交付前判定（status）

`op=status` 把三件事合成一个结论，任一条不满足就 `gate.allowed=false` 并给出理由：

1. 有基线；
2. 有复核记录，且记录时间不早于基线；
3. 最近一次复核结论是 `converged`；
4. 复核之后文件没有再改过——`op=add` 会记录基线文件当时的哈希快照，`status` 用当前文件与快照比对。

「先基线 → 改动 → 复核」是正常流程，所以基线漂移本身不会拒绝；真正拦的是复核之后又动过文件。旧复核记录没有快照时，退回比对基线漂移。

`op=drift` 的每条记录带 `status`（`modified` / `deleted`）。传入 `files` 时额外返回 `unexpected`（漂移但没申报）和 `untracked`（申报了但基线没覆盖）。

## 成本闸门（先 classify，不要什么都审）

| 档 | 条件 | 审不审 | 用谁 | 轮数 |
|---|---|---|---|---|
| **T0** | 只有 `.md/.txt/.svg` 等文档/资源 | **不过门** | — | 0 调用 |
| **T1** | ≤30 行 且 ≤2 文件 | 审 | 免费档 `deepseek-v4.1-flash` | 1 轮 |
| **T2** | ≤200 行 且 ≤6 文件，或命中风险路径 | 审 | 免费档 | 1 轮 |
| **T3** | >200 行 或 >6 文件，或风险路径+大改 | 审 | 付费强模型 `deepseek-v4-pro` | 1 轮 |

- 风险路径：`auth / permission / payment / security / secret / migrate / deploy / release`、`review-gate`、`purge`、`patch.mjs`、`receipt.mjs`、`cordis.patch.yml`、`schedule`、`.env` 等（可用 `riskPaths` 追加）。自定义模式单条 ≤200 字符、最多 50 条，疑似嵌套量词（如 `(a+)+`）会被拒绝，避免灾难性回溯。
- **每项改动最多 1 轮 reviewer**；一轮后剩余 CONCERN 记进账本即可，不为追求 `converged` 反复开审。
- 小活/文档改动不过门，避免无谓的 token 消耗。

## 复核报告格式

```markdown
## BUG
- 问题 — src/a.js:12 — 复现方式
## CONCERN
- 风险说明
## 未覆盖
- 未验到的路径
结论: not-converged
```

- `## BUG` 区块必须存在；每条 BUG 带 `文件.扩展名:行号`，且文件真实存在、行号在范围内。扩展名覆盖常见语言（js/ts/py/go/rs/java/php/vue/sql/md/yaml…），带空格的路径用反引号或引号包起来，例如 `` `src/my file.js:9` ``。
- `## CONCERN` 区块可选；`concerns>0` 时必须写，条目数要等于 `--concerns`（`- 无`、`- 没有发现问题`、`- none found` 等视为 0 条）。
- 报告里的 BUG 条目数必须等于 `--bugs`；`converged` 时不允许任何 BUG 条目。
- 「结论:」行必须与 `verdict` 一致，且全文结论不能互相矛盾。
- 证据路径按「绝对路径 → `root`（可选）→ 报告所在目录」解析，不依赖当前工作目录；只校验普通文件，超过 8MB 的证据跳过行号检查。

## 数据

默认写在 `~/.dsh/review-gate/`：`baselines/*.json` + `reviews.jsonl` + `receipts.jsonl`。可用 `dataDir` 覆盖；装配补丁里的 `config.dataDir` 作为默认值（留空则忽略，相对路径按插件加载时的工作目录解析，建议写绝对路径），`config.reviewer` 作为 `op=add` 的默认复核者。

账本只追加：每条记录写入口追加一次并回读校验该段，不再整文件重写；`op=list` 默认精确统计（分块扫描，内存只留最后 `limit` 条），传 `exact=false` 时只倒读尾部，返回 `partial: true` 且 `total`/`badLines` 为 `null`（适合只看最近几条）。`op=verify` 一律走尾部快读。

基线同时记录文件的原始路径与绝对路径（`schemaVersion: 1`），`op=drift` 因此不依赖当前工作目录；`op=add` 也把 `reportPath` 记成绝对路径。旧格式基线仍可读取，`op=drift` 会返回 `legacy: true`，建议重新抓一次基线。

`op=baseline` 与 `op=add` 会返回 `receipt: { verified, logged, bytes }`：`verified` 表示写入后回读哈希一致，`logged` 表示回执日志是否落盘。回执日志写失败不影响本次写入，但结果里会附 `warning`。

失败结果统一带 `code`：`E_INPUT`（参数/输入非法）、`E_TASK`（任务名非法）、`E_BASELINE`（无基线或基线损坏）、`E_REPORT`（报告缺失或结构不符）、`E_EVIDENCE`（证据核验失败）、`E_LEDGER`（账本写入/回读失败）、`E_LOCK`（等待文件锁超时）、`E_INTERNAL`（其它）。

## 适用

- DSH 0.2.2-rc.5 及以上（测试于 0.3.0-rc.1）；Node 18 及以上。
- 无外部依赖，纯 Node；不联网、不上传任何数据。
