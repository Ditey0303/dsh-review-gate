/**
 * review-gate engine — pure Node, no DSH dependency.
 * 从 02-Tools 的 review-gate.mjs + receipt.mjs 提取核心，作为插件后端。
 *
 * API：
 *   baseline({task, files, dataDir, force})  -> {task, files:[{path,sha256}], at}
 *   drift({task, dataDir})                   -> {drifted:[...], count}
 *   add({task, reviewer, reportPath, bugs, concerns, verdict, dataDir}) -> entry
 *   list({dataDir, limit})                   -> {entries, badLines, total}
 *   hashFile / readBack / writeWithReceipt    -> 回读回执原语
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  readFileSync, writeFileSync, appendFileSync, mkdirSync, existsSync,
  openSync, closeSync, unlinkSync, statSync, fsyncSync, renameSync, utimesSync,
} from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';

export const sha256Buffer = (buf) => createHash('sha256').update(buf).digest('hex');

export function hashFile(file) {
  try { return sha256Buffer(readFileSync(file)); } catch { return null; }
}
export function readBack(file, expected) {
  const actual = hashFile(file);
  const exp = typeof expected === 'string' ? expected.trim().toLowerCase() : expected;
  const ok = exp === undefined || exp === null ? null : (actual !== null && actual === exp);
  return { ok, actual, expected: exp ?? null };
}

function defaultDataDir() {
  return process.env.REVIEW_GATE_DATA_DIR || path.join(homedir(), '.dsh', 'review-gate');
}
function paths(dataDir = defaultDataDir()) {
  return {
    base: dataDir,
    baselines: path.join(dataDir, 'baselines'),
    ledger: path.join(dataDir, 'reviews.jsonl'),
    receipts: path.join(dataDir, 'receipts.jsonl'),
  };
}

// ---- lock: O_EXCL + ownership token + heartbeat + stale takeover ----
// Linux USER_HZ 固定为 100，/proc/<pid>/stat 的 starttime 以 tick 计。
const USER_HZ = 100;

// 进程启动时刻（epoch ms）。拿不到（非 Linux / 进程已消失）返回 null。
function processStartMs(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (pid === process.pid) return Date.now() - Math.round(process.uptime() * 1000);
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const end = raw.lastIndexOf(')');
    if (end < 0) return null;
    // 去掉 "pid (comm) " 后从第 3 字段 state 开始，starttime 是第 22 字段。
    const ticks = Number(raw.slice(end + 2).split(' ')[19]);
    const uptimeSec = Number(readFileSync('/proc/uptime', 'utf8').split(' ')[0]);
    if (!Number.isFinite(ticks) || !Number.isFinite(uptimeSec)) return null;
    const at = Date.now() - uptimeSec * 1000 + (ticks / USER_HZ) * 1000;
    if (!Number.isFinite(at) || at > Date.now() + 60000) return null;
    return at;
  } catch { return null; }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return !!(e && e.code === 'EPERM'); }
}

// 持锁者是否仍是当初那个进程。PID 可能被系统复用，所以：
// - 有 /proc 时按进程启动时间比对，启动时间晚于持锁时间即判定为复用后的新进程；
// - 拿不到时保守认为还活着，交给超时兜底（避免误抢）。
function sameHolderAlive(holder) {
  if (!holder || !pidAlive(holder.pid)) return false;
  const started = processStartMs(holder.pid);
  if (started === null) return true;
  if (typeof holder.at !== 'number') return true;
  return started <= holder.at + 2000;
}

export function acquireLock(target, { timeoutMs = 5000, pollMs = 50, staleMs = 30000 } = {}) {
  const lockPath = target + '.lock';
  const start = Date.now();
  const token = randomUUID();
  const beatMs = Math.max(20, Math.floor(staleMs / 3));
  for (;;) {
    try {
      const fd = openSync(lockPath, 'wx');
      try { writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now(), token })); }
      catch (we) { try { closeSync(fd); } catch {} try { unlinkSync(lockPath); } catch {} throw we; }
      closeSync(fd);
      let released = false;
      // 长持有期间刷新 mtime，避免被别的进程按陈旧锁接管（同步临界区很短，正常不会触发）。
      const beat = setInterval(() => {
        try {
          const cur = JSON.parse(readFileSync(lockPath, 'utf8'));
          if (!cur || cur.token !== token) { clearInterval(beat); return; }
          const now = new Date();
          utimesSync(lockPath, now, now);
        } catch { clearInterval(beat); }
      }, beatMs);
      if (typeof beat.unref === 'function') beat.unref();
      return () => {
        if (released) return;
        released = true;
        clearInterval(beat);
        try {
          const cur = JSON.parse(readFileSync(lockPath, 'utf8'));
          if (cur && cur.token === token) unlinkSync(lockPath);
        } catch {}
      };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    // 锁被占用：先判超时，再判陈旧接管，最后休眠；任一步失败都不会跳过超时。
    if (Date.now() - start > timeoutMs) throw new Error(`等待文件锁超时：${lockPath}`);
    let st = null;
    try { st = statSync(lockPath); } catch { st = null; }
    if (st && Date.now() - st.mtimeMs > staleMs) {
      let holder = null;
      try { holder = JSON.parse(readFileSync(lockPath, 'utf8')); } catch {}
      if (!sameHolderAlive(holder)) {
        const grave = `${lockPath}.stale-${process.pid}-${randomUUID().slice(0, 8)}`;
        try { renameSync(lockPath, grave); try { unlinkSync(grave); } catch {} } catch {}
      }
    }
    if (Date.now() - start > timeoutMs) throw new Error(`等待文件锁超时：${lockPath}`);
    const left = Math.max(1, Math.min(pollMs, timeoutMs - (Date.now() - start)));
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, left);
  }
}
export function withFileLock(target, fn, options = {}) {
  const release = acquireLock(target, options);
  try { return fn(); } finally { release(); }
}

function appendReceipt(receipt, logPath) {
  try {
    mkdirSync(path.dirname(logPath), { recursive: true });
    const { logged, logError, ...onDisk } = receipt;
    const release = acquireLock(logPath, { timeoutMs: 2000, pollMs: 20, staleMs: 15000 });
    try { appendFileSync(logPath, JSON.stringify(onDisk) + '\n', 'utf8'); } finally { release(); }
    return { logged: true, logError: null };
  } catch (e) { return { logged: false, logError: String(e?.message || e) }; }
}
export function writeWithReceipt(file, content, options = {}) {
  const { log = true, logPath, expectedBefore, lock = true } = options;
  mkdirSync(path.dirname(file), { recursive: true });
  const release = lock ? acquireLock(file) : null;
  try {
    const data = Buffer.isBuffer(content) ? Buffer.from(content) : Buffer.from(content, 'utf8');
    const want = sha256Buffer(data);
    const before = hashFile(file);
    const exp = typeof expectedBefore === 'string' ? expectedBefore.trim().toLowerCase() : expectedBefore;
    if (exp !== undefined && before !== exp) throw new Error(`写前内容已变：${file} 期望 ${String(exp).slice(0,12)}… 实际 ${String(before).slice(0,12)}…`);
    const originalBuf = before === null ? null : readFileSync(file);
    const tmp = `${file}.${process.pid}.${randomUUID().slice(0,8)}.tmp`;
    const tfd = openSync(tmp, 'w');
    try { writeFileSync(tfd, data); fsyncSync(tfd); } finally { closeSync(tfd); }
    renameSync(tmp, file);
    const fd = openSync(file, 'r+');
    try { fsyncSync(fd); } finally { closeSync(fd); }
    let after = hashFile(file);
    if (after !== want) {
      if (originalBuf !== null) {
        const rb = `${file}.${process.pid}.${randomUUID().slice(0,8)}.rollback`;
        const rfd = openSync(rb, 'w');
        try { writeFileSync(rfd, originalBuf); fsyncSync(rfd); } finally { closeSync(rfd); }
        try { renameSync(rb, file); } catch {}
      } else {
        try { unlinkSync(file); } catch {}
      }
      after = hashFile(file);
    }
    const receipt = { at: new Date().toISOString(), file, bytes: data.length, before, after, verified: after === want, logged: false, logError: null };
    if (log) {
      const res = appendReceipt(receipt, logPath || paths().receipts);
      receipt.logged = res.logged; receipt.logError = res.logError;
    }
    if (!receipt.verified) throw new Error(`回读不一致：${file} 写入 ${want.slice(0,12)}…，读回 ${String(after).slice(0,12)}…`);
    return receipt;
  } finally { if (release) release(); }
}

// 回执里只透出调用方需要核对的部分，避免把整份 before/after 哈希塞进工具输出。
function receiptInfo(receipt) {
  if (!receipt) return null;
  return { verified: receipt.verified, logged: receipt.logged, logError: receipt.logError, bytes: receipt.bytes };
}

function safeTask(task) {
  if (!task || /[\/\\:*?"<>|]/.test(task) || task === '.' || task === '..' || task.includes('..')) throw new Error(`非法任务名：${task}`);
  return encodeURIComponent(task);
}

// ---- baseline / drift ----
export function baseline({ task, files, dataDir, force = false }) {
  if (!Array.isArray(files) || !files.length) throw new Error('缺 files');
  const p = paths(dataDir);
  const fp = path.join(p.baselines, `${safeTask(task)}.json`);
  mkdirSync(p.baselines, { recursive: true });
  const rows = files.map((f) => {
    const h = hashFile(f);
    if (!h) throw new Error(`基线失败：读不到或不存在 ${f}`);
    return { path: f, abs: path.resolve(f), sha256: h };
  });
  const snapshot = { schemaVersion: 1, task, at: new Date().toISOString(), files: rows };
  let refusal = null;
  let receipt = null;
  withFileLock(fp, () => {
    if (existsSync(fp) && !force) { refusal = `基线已存在：${task}（要覆盖加 force）`; return; }
    receipt = writeWithReceipt(fp, JSON.stringify(snapshot, null, 2) + '\n', { lock: false, logPath: p.receipts });
  });
  if (refusal) throw new Error(refusal);
  return { ...snapshot, receipt: receiptInfo(receipt) };
}
export function drift({ task, dataDir }) {
  const p = paths(dataDir);
  const bp = path.join(p.baselines, `${safeTask(task)}.json`);
  if (!existsSync(bp)) throw new Error(`无基线：${task}`);
  let base;
  try { base = JSON.parse(readFileSync(bp, 'utf8')); } catch (e) { throw new Error(`基线文件损坏：${bp} — ${e.message}`); }
  if (!base || !Array.isArray(base.files)) throw new Error(`基线文件格式不对：${bp}`);
  const legacy = base.schemaVersion === undefined;
  const drifted = [];
  for (const f of base.files) {
    // 新基线带 abs，跨会话/跨工作目录都不受影响；旧基线只能按调用时 cwd 解析。
    const target = typeof f.abs === 'string' && f.abs ? f.abs : path.resolve(f.path);
    const now = hashFile(target);
    if (now !== f.sha256) drifted.push({ path: f.path, before: f.sha256, after: now });
  }
  return { task, count: drifted.length, drifted, legacy };
}

// ---- report structure validation (从 review-gate v5 移植) ----
function getSection(text, name) {
  const re = new RegExp(`^${name}(?![A-Za-z])`, 'i');
  const out = [];
  let on = false, found = false, fence = null;
  for (const l of text.split(/\r?\n/)) {
    const fm = l.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (fm) { const mark = fm[1][0]; if (!fence) fence = mark; else if (fence === mark) fence = null; continue; }
    if (!fence && /^ {0,3}##\s+/.test(l)) { on = re.test(l.replace(/^ {0,3}##\s+/, '').trim()); if (on) found = true; continue; }
    if (on && !fence && /^ {0,3}(?:#{1,6}\s+)?\*{0,2}结论\*{0,2}\s*[:：]/.test(l)) { on = false; continue; }
    if (on && !fence) out.push(l);
  }
  return found ? out.join('\n') : null;
}
const NO_BUG = /^[-*•]\s*(?:无|没有|none|n\/a|na|无\s*BUG|无\s*bugs?|无\s*问题|没有\s*BUG|未发现\s*BUG|没有发现|未发现)[\s。.．]*\s*(?:[（(][^）)]*[）)])?\s*$/i;
const EVIDENCE = /(?:[A-Za-z]:)?(?:[A-Za-z0-9_./\\-]|[\u4e00-\u9fff])+\.(?:m?js|cjs|ts|tsx|jsx|py|md|json|ya?ml|ps1|sh|txt|html|css|toml):[1-9]\d*/i;
const MAX_EVIDENCE_BYTES = 8 * 1024 * 1024;

function verifyEvidence(bullet, reportPath, { root = null, maxBytes = MAX_EVIDENCE_BYTES } = {}) {
  const all = [...bullet.matchAll(new RegExp(EVIDENCE.source, 'gi'))].map((m) => m[0]);
  if (!all.length) return ['缺少 路径.扩展名:行号'];
  const errors = [];
  for (const raw of all) {
    const idx = raw.lastIndexOf(':');
    const rel = raw.slice(0, idx);
    const lineNo = Number(raw.slice(idx + 1));
    // 解析顺序：绝对路径 → root（可选）→ 报告所在目录；不再回退到服务 cwd。
    const bases = [];
    if (path.isAbsolute(rel)) bases.push(null);
    else { if (root) bases.push(root); bases.push(path.dirname(reportPath)); }
    let hit = null, size = 0, notFile = false;
    for (const base of bases) {
      const cand = base === null ? rel : path.resolve(base, rel);
      let st;
      try { st = statSync(cand); } catch { continue; }
      if (!st.isFile()) { notFile = true; break; }
      hit = cand; size = st.size; break;
    }
    if (notFile) { errors.push(`证据不是普通文件：${rel}`); continue; }
    if (!hit) { errors.push(`引用的文件不存在：${rel}`); continue; }
    if (size > maxBytes) { errors.push(`证据文件过大（超过 ${maxBytes} 字节），跳过行号校验：${rel}`); continue; }
    try {
      const st = readFileSync(hit, 'utf8');
      const trimmed = st.endsWith('\n') ? st.slice(0, -1) : st;
      const lines = trimmed === '' ? 0 : trimmed.split(/\r?\n/).length;
      if (lineNo < 1 || lineNo > lines) errors.push(`行号越界：${rel}:${lineNo}（文件共 ${lines} 行）`);
    } catch { errors.push(`证据文件读不了：${rel}`); }
  }
  return errors;
}

export function add({ task, reviewer, reportPath, bugs, concerns, verdict, dataDir, root }) {
  const p = paths(dataDir);
  if (!task || !reviewer || !reportPath) throw new Error('缺 task / reviewer / reportPath');
  if (!Number.isInteger(bugs) || bugs < 0) throw new Error('bugs 必须是非负整数');
  if (!Number.isInteger(concerns) || concerns < 0) throw new Error('concerns 必须是非负整数');
  if (!['converged', 'not-converged'].includes(verdict)) throw new Error('verdict 只接受 converged | not-converged');
  const absReport = path.resolve(reportPath);
  let reportStat;
  try { reportStat = statSync(absReport); } catch { throw new Error(`报告不存在：${reportPath}`); }
  if (!reportStat.isFile()) throw new Error(`报告不是普通文件：${reportPath}`);
  if (reportStat.size > MAX_EVIDENCE_BYTES) throw new Error(`报告过大（超过 ${MAX_EVIDENCE_BYTES} 字节）：${reportPath}`);
  const reportBuf = readFileSync(absReport);
  const text = reportBuf.toString('utf8');

  const conclusions = [];
  { let fence = null; for (const l of text.split(/\r?\n/)) {
      const fm = l.match(/^\s{0,3}(`{3,}|~{3,})/); if (fm) { const mk=fm[1][0]; fence = !fence ? mk : (fence===mk?null:fence); continue; }
      if (fence) continue;
      const m = l.match(/^\s{0,3}(?:#{1,6}\s+)?(?:[-*]\s*)?\*{0,2}结论\*{0,2}\s*[:：]\s*\*{0,2}\s*(not-converged|converged)\b/i);
      if (m) conclusions.push(m[1].toLowerCase());
  } }
  if (!conclusions.length) throw new Error('报告缺少行首「结论: converged|not-converged」');
  if (new Set(conclusions).size !== 1) throw new Error('报告出现多个互相矛盾的结论');
  if (conclusions[0] !== verdict) throw new Error(`报告结论(${conclusions[0]}) 与 verdict(${verdict}) 不一致`);

  const bugSection = getSection(text, 'BUG');
  if (bugSection === null) throw new Error('报告缺少「## BUG」区块');
  const bullets = [];
  for (const rawLine of bugSection.split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    const t = rawLine.trim();
    if (/^[-*•]\s+/.test(t)) { if (!NO_BUG.test(t)) bullets.push(t); continue; }
    if (/^\s+/.test(rawLine)) { if (!NO_BUG.test(t)) bullets.push(t); continue; }
    throw new Error(`BUG 区块出现非条目正文：${t.slice(0,50)}`);
  }
  const evErrors = [];
  for (const b of bullets) {
    if (!EVIDENCE.test(b)) evErrors.push(`BUG 条目缺证据：${b.slice(0,50)}`);
    else evErrors.push(...verifyEvidence(b, absReport, { root }));
  }
  if (evErrors.length) throw new Error(`BUG 证据核验失败 ${evErrors.length} 条：${evErrors[0]}`);
  if (bullets.length !== bugs) throw new Error(`报告 BUG 条目数(${bullets.length}) 与 bugs(${bugs}) 不一致`);
  if (verdict === 'converged' && bullets.length > 0) throw new Error('converged 的报告不允许存在 BUG 条目');

  const cSection = getSection(text, 'CONCERN');
  if (cSection !== null) {
    const cBullets = cSection.split(/\r?\n/).map((l)=>l.trim()).filter((t)=>/^[-*•]\s+/.test(t) && !/^[-*•]\s*(无|没有|none|n\/a|na)[\s。.．]*$/i.test(t));
    if (cBullets.length !== concerns) throw new Error(`报告 CONCERN 条目数(${cBullets.length}) 与 concerns(${concerns}) 不一致`);
  }

  const entry = { at: new Date().toISOString(), task, reviewer, bugs, concerns, verdict, reportPath: absReport, reportSha256: sha256Buffer(reportBuf) };
  const line = JSON.stringify(entry) + '\n';
  mkdirSync(path.dirname(p.ledger), { recursive: true });
  let receipt = null;
  withFileLock(p.ledger, () => {
    const before = hashFile(p.ledger);
    const existing = existsSync(p.ledger) ? readFileSync(p.ledger, 'utf8') : '';
    const sep = existing && !existing.endsWith('\n') ? '\n' : '';
    receipt = writeWithReceipt(p.ledger, existing + sep + line, { expectedBefore: before, lock: false, logPath: p.receipts });
  });
  return { ...entry, receipt: receiptInfo(receipt) };
}

export function list({ dataDir, limit = 10 } = {}) {
  const p = paths(dataDir);
  if (!existsSync(p.ledger)) return { total: 0, entries: [], badLines: 0 };
  if (!Number.isInteger(limit) || limit < 1) throw new Error('limit 必须是正整数');
  const ledgerText = withFileLock(p.ledger, () => readFileSync(p.ledger, 'utf8'), { timeoutMs: 3000 });
  const entries = []; let badLines = 0;
  for (const l of ledgerText.split('\n').filter(Boolean)) { try { entries.push(JSON.parse(l)); } catch { badLines++; } }
  return { total: entries.length, entries: entries.slice(-limit), badLines };
}

// ---- 复核分级（成本闸门，2026-12-15 加）----
// 病根：不分大小一律开 reviewer 烧 token。按改动规模 + 风险路径定档：
//   T0 仅文档/资源 → 不过门（0 调用）
//   T1 小改动（≤30 行且 ≤2 文件）→ 免费档 1 轮
//   T2 中等改动（≤200 行且 ≤6 文件）→ 免费档 1 轮
//   T3 大改动或命中风险路径（鉴权/权限/支付/迁移/安全/补丁/回执/发布）→ 付费强模型 1 轮
const DOC_EXT = /\.(md|markdown|txt|rst|adoc|log|svg|png|jpe?g|webp|gif)$/i;
const RISK_RE = /(^|[\/\\])(auth|authn|authz|permission|security|payment|billing|credential|secret|migrat|deploy|release)([\/\\._-]|$)|review-gate|purge|patch\.mjs|receipt\.mjs|cordis\.patch\.yml|schedule|\.env/i;

export function classify({ files = [], linesAdded = 0, linesRemoved = 0, riskPaths } = {}) {
  const norm = files.map((f) => typeof f === 'string' ? { path: f, added: 0, removed: 0 } : { path: f.path || '', added: Number(f.added) || 0, removed: Number(f.removed) || 0 });
  if (!norm.length) throw new Error('classify 需要 files');
  const added = Number(linesAdded) || 0;
  const removed = Number(linesRemoved) || 0;
  const total = added + removed || norm.reduce((s, f) => s + f.added + f.removed, 0);
  const riskRe = Array.isArray(riskPaths) && riskPaths.length ? new RegExp(riskPaths.join('|'), 'i') : RISK_RE;
  const riskHits = norm.filter((f) => riskRe.test(f.path)).map((f) => f.path);
  const codeFiles = norm.filter((f) => !DOC_EXT.test(f.path));
  if (!codeFiles.length) {
    return { tier: 'T0', review: false, maxRounds: 0, reviewer: null, free: true, totalLines: total, files: norm.length, riskHits, reasons: ['仅文档/资源变更，不过门'] };
  }
  let tier;
  const reasons = [];
  if (riskHits.length) {
    tier = total > 100 || norm.length > 3 ? 'T3' : 'T2';
    reasons.push(`命中风险路径：${riskHits.slice(0, 3).join(', ')}`);
  } else if (total <= 30 && norm.length <= 2) {
    tier = 'T1';
    reasons.push('小改动（≤30 行且 ≤2 文件）');
  } else if (total <= 200 && norm.length <= 6) {
    tier = 'T2';
    reasons.push('中等改动');
  } else {
    tier = 'T3';
    reasons.push('大改动（>200 行或 >6 文件）');
  }
  const policy = {
    T1: { reviewer: 'workbuddy-global/deepseek-v4.1-flash', maxRounds: 1, free: true },
    T2: { reviewer: 'workbuddy-global/deepseek-v4.1-flash', maxRounds: 1, free: true },
    T3: { reviewer: 'workbuddy/deepseek-v4-pro', maxRounds: 1, free: false },
  }[tier];
  return { tier, review: true, maxRounds: policy.maxRounds, reviewer: policy.reviewer, free: policy.free, totalLines: total, files: norm.length, riskHits, reasons };
}

export const __test = { getSection, verifyEvidence, NO_BUG, EVIDENCE, paths, DOC_EXT, RISK_RE, processStartMs, MAX_EVIDENCE_BYTES };
