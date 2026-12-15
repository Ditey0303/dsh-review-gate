/**
 * dsh-review-gate — Host plugin.
 * Registers the `review_gate` tool: classify / baseline / drift / status / add / list,
 * backed by engine.mjs (pure Node, read-back receipts + cross-process lock).
 *
 * 注意：本插件通过本地目录链接安装（pnpm link），Node 从源码目录解析依赖，
 * 拿不到宿主 profile 的 @deepseek-ai/dsh-tools，因此不 import defineTool，
 * 直接返回宿主断言接受的纯对象工具定义（含 output.render）。
 */
import path from 'node:path';
import { baseline, drift, status, add, list, verifyHistory, classify } from './engine.mjs';

export const inject = ['tools'];

const OP = ['classify', 'baseline', 'drift', 'status', 'add', 'list', 'verify'];

// 回执日志写失败不影响本次写入，但必须让调用方看到，而不是静默成功。
function withReceipt(result, receipt) {
  if (receipt && !receipt.logged) result.warning = `回执日志写入失败：${receipt.logError}`;
  return result;
}

// 装配补丁里的 config 作为默认值：dataDir 绝对化后生效，reviewer 作为 add 的默认复核者。
function resolveConfig(config = {}) {
  const dataDir = typeof config.dataDir === 'string' && config.dataDir.trim() ? path.resolve(config.dataDir) : null;
  const reviewer = typeof config.reviewer === 'string' && config.reviewer.trim() ? config.reviewer : null;
  return { dataDir, reviewer };
}

async function execute(args, exec, cfg = {}) {
  const { op, task, files, reviewer, reportPath, bugs, concerns, verdict, limit, exact, root, linesAdded, linesRemoved, riskPaths } = args ?? {};
  if (!OP.includes(op)) return { ok: false, error: `op 只接受 ${OP.join(' / ')}` };
  const dataDir = args && args.dataDir ? args.dataDir : cfg.dataDir;
  try {
    if (op === 'classify') {
      const r = classify({ files, linesAdded, linesRemoved, riskPaths });
      return { ok: true, op, ...r };
    }
    if (op === 'baseline') {
      const r = baseline({ task, files, dataDir, force: !!(args && args.force) });
      return withReceipt({ ok: true, op, task: r.task, files: r.files.length, at: r.at, receipt: r.receipt }, r.receipt);
    }
    if (op === 'drift') {
      const r = drift({ task, dataDir, files });
      return {
        ok: true, op, task: r.task, at: r.at, count: r.count, drifted: r.drifted,
        legacy: r.legacy, unexpected: r.unexpected, untracked: r.untracked,
      };
    }
    if (op === 'status') {
      const r = status({ task, dataDir });
      return { ok: true, op, task: r.task, baselineAt: r.baselineAt, drift: r.drift, review: r.review, gate: r.gate };
    }
    if (op === 'add') {
      const r = add({ task, reviewer: reviewer || cfg.reviewer, reportPath, bugs, concerns, verdict, dataDir, root });
      return withReceipt({ ok: true, op, task: r.task, verdict: r.verdict, at: r.at, receipt: r.receipt }, r.receipt);
    }
    if (op === 'list') {
      const r = list({ dataDir, limit: limit ?? 10, task: task || null, exact: exact !== false });
      return { ok: true, op, total: r.total, badLines: r.badLines, badLineNumbers: r.badLineNumbers, partial: r.partial, entries: r.entries };
    }
    if (op === 'verify') {
      const r = verifyHistory({ dataDir, limit: limit ?? 50, task: task || null });
      return { ok: true, op, checked: r.checked, historyOk: r.ok, entries: r.entries, issues: r.issues };
    }
    return { ok: false, error: 'unreachable' };
  } catch (e) {
    return { ok: false, op, code: e?.code || 'E_INTERNAL', error: String(e?.message || e) };
  }
}

export async function apply(ctx, config = {}) {
  const cfg = resolveConfig(config);
  const tool = {
    name: 'review_gate',
    host: 'independent',
    description: '独立复核门（带成本闸门）：先 op=classify 按改动行数/文件数/风险路径定档，T0 文档改动不过门（0 调用）；T1 小改 ≤30 行且 ≤2 文件 → 免费档 1 轮；T2 中等 ≤200 行且 ≤6 文件 → 免费档 1 轮；T3 大改或命中鉴权/支付/安全/补丁/回执/发布路径 → 付费强模型 1 轮。禁止不分大小一律复审；每项改动最多 1 轮 reviewer，不再为追求 converged 反复开审。op=baseline 抓文件哈希基线；op=drift 比对漂移（可选 files 作本次申报清单，返回未申报漂移 unexpected 与基线未覆盖 untracked）；op=status 把基线时间、复核快照与最近一次复核记录合成 gate.allowed 判定；op=add 校验并记账复核报告（报告须含 BUG 区块与「结论: converged|not-converged」，CONCERN 区块在 concerns>0 时必填；每条 BUG 必带真实存在的文件:行号，证据按「绝对路径 → root → 报告所在目录」解析且只校验普通文件，BUG 数必须与 bugs 一致，converged 不允许 BUG）；op=list 查复核账本（可按 task 过滤，坏行返回行号；exact=false 时只倒读尾部）；op=verify 重新核对历史记录的报告哈希、复核后状态，并用入账时的 root 重放证据解析。baseline/add 会返回 receipt（回读 verified、回执 logged），回执日志写失败时附 warning。失败结果带 code（E_INPUT/E_TASK/E_BASELINE/E_REPORT/E_EVIDENCE/E_LEDGER/E_LOCK/E_INTERNAL）。',
    parameters: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: OP, description: 'classify | baseline | drift | status | add | list | verify' },
        task: { type: 'string', description: '任务名（baseline/drift/status/add 必填；list/verify 可选作过滤条件；非法字符会被拒绝）' },
        files: { type: 'array', items: { type: 'string' }, description: 'classify 必填：改动文件路径列表；baseline 必填：要抓基线的文件路径列表；drift 可选：本次申报改动的文件清单' },
        linesAdded: { type: 'integer', description: 'classify 可选：新增行数（与 linesRemoved 合计为改动行数）' },
        linesRemoved: { type: 'integer', description: 'classify 可选：删除行数' },
        riskPaths: { type: 'array', items: { type: 'string' }, description: 'classify 可选：额外的风险路径正则列表' },
        force: { type: 'boolean', description: 'baseline 覆盖已有基线' },
        reviewer: { type: 'string', description: 'add 必填（或由装配 config.reviewer 提供）：复核者 provider/model' },
        reportPath: { type: 'string', description: 'add 必填：复核报告文件路径' },
        root: { type: 'string', description: 'add 可选：证据相对路径的解析根目录；缺省按报告所在目录解析，均不依赖当前工作目录' },
        bugs: { type: 'integer', description: 'add 必填：报告里的 BUG 条目数' },
        concerns: { type: 'integer', description: 'add 必填：报告里的 CONCERN 条目数' },
        verdict: { type: 'string', enum: ['converged', 'not-converged'], description: 'add 必填：结论' },
        limit: { type: 'integer', description: 'list 可选：最近 N 条，默认 10；verify 可选：核对最近 N 条，默认 50' },
        exact: { type: 'boolean', description: 'list 可选：默认 true 精确统计 total/坏行；传 false 只倒读尾部，返回 partial 且 total/badLines 为 null' },
        dataDir: { type: 'string', description: '可选：数据目录，默认装配 config.dataDir 或 ~/.dsh/review-gate' },
      },
      required: ['op'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        return [{ type: 'text', text: JSON.stringify(value, null, 2) }];
      },
    },
    execute: (args, exec) => execute(args, exec, cfg),
  };
  ctx.tools.register(tool);
}
