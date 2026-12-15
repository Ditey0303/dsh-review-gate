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
  readSync, truncateSync,
} from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import path from 'node:path';
import { homedir } from 'node:os';

// 统一带 code 的错误，便于 Agent 按类型自纠错。
function fail(code, message) { const e = new Error(message); e.code = code; return e; }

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
function paths(dataDir) {
  // null / 空串（例如装配补丁里留空的 config.dataDir）一律回落到默认目录。
  const base = typeof dataDir === 'string' && dataDir.trim() ? dataDir : defaultDataDir();
  return {
    base,
    baselines: path.join(base, 'baselines'),
    ledger: path.join(base, 'reviews.jsonl'),
    receipts: path.join(base, 'receipts.jsonl'),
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
    if (Date.now() - start > timeoutMs) throw fail('E_LOCK', `等待文件锁超时：${lockPath}`);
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
    if (Date.now() - start > timeoutMs) throw fail('E_LOCK', `等待文件锁超时：${lockPath}`);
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
    if (exp !== undefined && before !== exp) throw fail('E_LEDGER', `写前内容已变：${file} 期望 ${String(exp).slice(0,12)}… 实际 ${String(before).slice(0,12)}…`);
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
    if (!receipt.verified) throw fail('E_LEDGER', `回读不一致：${file} 写入 ${want.slice(0,12)}…，读回 ${String(after).slice(0,12)}…`);
    return receipt;
  } finally { if (release) release(); }
}

// 回执里只透出调用方需要核对的部分，避免把整份 before/after 哈希塞进工具输出。
function receiptInfo(receipt) {
  if (!receipt) return null;
  return { mode: receipt.mode || 'write', verified: receipt.verified, logged: receipt.logged, logError: receipt.logError, bytes: receipt.bytes };
}

// 追加一行并回读校验：账本只追加，不再整文件读改写。
// 回读不一致时把文件截回追加前长度，避免留下半行。
export function appendLine(file, line, { logPath } = {}) {
  mkdirSync(path.dirname(file), { recursive: true });
  const release = acquireLock(file);
  try {
    const sizeBefore = existsSync(file) ? statSync(file).size : 0;
    let lead = '';
    if (sizeBefore > 0) {
      const rfd0 = openSync(file, 'r');
      try {
        const b = Buffer.alloc(1);
        if (readSync(rfd0, b, 0, 1, sizeBefore - 1) === 1 && b[0] !== 0x0a) lead = '\n';
      } finally { closeSync(rfd0); }
    }
    const data = Buffer.from(lead + line, 'utf8');
    const fd = openSync(file, 'a');
    try { writeFileSync(fd, data); fsyncSync(fd); } finally { closeSync(fd); }
    const want = sha256Buffer(data);
    const expectedSize = sizeBefore + data.length;
    let actual = null;
    const sizeAfter = existsSync(file) ? statSync(file).size : 0;
    if (sizeAfter >= expectedSize) {
      const rfd = openSync(file, 'r');
      try {
        const buf = Buffer.alloc(data.length);
        readSync(rfd, buf, 0, data.length, sizeBefore);
        actual = sha256Buffer(buf);
      } finally { closeSync(rfd); }
    }
    const verified = actual === want;
    const receipt = { at: new Date().toISOString(), file, mode: 'append', offset: sizeBefore, bytes: data.length, after: actual, verified, logged: false, logError: null };
    // 只有确认文件没有超出本次追加范围时才回滚，避免误删别的写入者追加的内容。
    if (!verified && sizeAfter <= expectedSize) { try { truncateSync(file, sizeBefore); } catch {} }
    if (logPath !== null) {
      const res = appendReceipt(receipt, logPath || paths().receipts);
      receipt.logged = res.logged; receipt.logError = res.logError;
    }
    if (!verified) throw fail('E_LEDGER', `回读不一致：${file} 追加 ${want.slice(0,12)}…，读回 ${String(actual).slice(0,12)}…`);
    return receipt;
  } finally { release(); }
}

function safeTask(task) {
  if (!task || /[\/\\:*?"<>|]/.test(task) || task === '.' || task === '..' || task.includes('..')) throw fail('E_TASK', `非法任务名：${task}`);
  return encodeURIComponent(task);
}

// ---- baseline / drift ----
export function baseline({ task, files, dataDir, force = false }) {
  if (!Array.isArray(files) || !files.length) throw fail('E_INPUT', '缺 files');
  const p = paths(dataDir);
  const fp = path.join(p.baselines, `${safeTask(task)}.json`);
  mkdirSync(p.baselines, { recursive: true });
  const rows = files.map((f) => {
    const h = hashFile(f);
    if (!h) throw fail('E_BASELINE', `基线失败：读不到或不存在 ${f}`);
    return { path: f, abs: path.resolve(f), sha256: h };
  });
  const snapshot = { schemaVersion: 1, task, at: new Date().toISOString(), files: rows };
  let refusal = null;
  let receipt = null;
  withFileLock(fp, () => {
    if (existsSync(fp) && !force) { refusal = `基线已存在：${task}（要覆盖加 force）`; return; }
    receipt = writeWithReceipt(fp, JSON.stringify(snapshot, null, 2) + '\n', { lock: false, logPath: p.receipts });
  });
  if (refusal) throw fail('E_BASELINE', refusal);
  return { ...snapshot, receipt: receiptInfo(receipt) };
}
export function drift({ task, dataDir, files: declared } = {}) {
  const p = paths(dataDir);
  const bp = path.join(p.baselines, `${safeTask(task)}.json`);
  if (!existsSync(bp)) throw fail('E_BASELINE', `无基线：${task}`);
  let base;
  try { base = JSON.parse(readFileSync(bp, 'utf8')); } catch (e) { throw fail('E_BASELINE', `基线文件损坏：${bp} — ${e.message}`); }
  if (!base || !Array.isArray(base.files)) throw fail('E_BASELINE', `基线文件格式不对：${bp}`);
  const legacy = base.schemaVersion === undefined;
  const declaredNorm = Array.isArray(declared) ? declared.map((f) => String(f)) : null;
  const declaredSet = declaredNorm ? new Set(declaredNorm.map((f) => path.resolve(f))) : null;
  const seen = new Set();
  const rows = [];
  for (const f of base.files) {
    // 新基线带 abs，跨会话/跨工作目录都不受影响；旧基线只能按调用时 cwd 解析。
    const target = typeof f.abs === 'string' && f.abs ? f.abs : path.resolve(f.path);
    seen.add(target);
    const now = hashFile(target);
    if (now !== f.sha256) {
      rows.push({ path: f.path, status: existsSync(target) ? 'modified' : 'deleted', before: f.sha256, after: now, target });
    }
  }
  const drifted = rows.map(({ target, ...row }) => row);
  // 申报了本次改动时，额外给出「漂移但未申报」和「申报了但基线没有」两份清单。
  const unexpected = declaredSet ? rows.filter((r) => !declaredSet.has(r.target)).map((r) => r.path) : null;
  const untracked = declaredSet ? declaredNorm.filter((f) => !seen.has(path.resolve(f))) : null;
  return { task, at: base.at, count: drifted.length, drifted, legacy, unexpected, untracked };
}

// ---- report structure validation (从 review-gate v5 移植) ----
function getSection(text, name) {
  // 容忍复数标题（## BUGS / ## Concerns）与标题后的补充说明。
  const re = new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}S?(?![A-Za-z])`, 'i');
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
const NO_BUG = /^[-*•]\s*(?:(?:无|没有|没发现|未发现|未见|未见到|不存在)(?:发现)?(?:任何)?\s*(?:bugs?|问题|缺陷|风险|异常)?|(?:none|n\/a|na)(?:\s+found)?|no\s+(?:bugs?|issues?|problems?|findings?)(?:\s+found)?)[\s。.．]*\s*(?:[（(][^）)]*[）)])?\s*$/i;

// 证据：`路径.扩展名:行号`。扩展名覆盖常见语言；带空格的路径用反引号/引号包起来。
const EVIDENCE_EXT = 'm?js|cjs|ts|tsx|jsx|py|go|rs|java|kt|kts|rb|php|c|cc|cpp|cxx|h|hpp|cs|swift|sql|md|markdown|txt|rst|adoc|json|jsonl|ya?ml|toml|ini|conf|cfg|xml|html|css|scss|less|vue|svelte|gradle|ps1|sh|bash|zsh|lock|proto|lua|dart|scala|ex|exs|erl|hs|ml|clj';
const EVIDENCE_PATH = '[A-Za-z0-9_./\\\\@+~\\u4e00-\\u9fff-]+';
const EVIDENCE_QUOTED = new RegExp(
  `\`([^\`\\n]+?\\.(?:${EVIDENCE_EXT})):([1-9]\\d*)\`|"([^"\\n]+?\\.(?:${EVIDENCE_EXT})):([1-9]\\d*)"|'([^'\\n]+?\\.(?:${EVIDENCE_EXT})):([1-9]\\d*)'`,
  'i',
);
const EVIDENCE_BARE = new RegExp(`((?:[A-Za-z]:)?${EVIDENCE_PATH}\\.(?:${EVIDENCE_EXT})):([1-9]\\d*)`, 'i');
const EVIDENCE = new RegExp(`${EVIDENCE_QUOTED.source}|${EVIDENCE_BARE.source}`, 'i');

function findEvidence(text) {
  const re = new RegExp(EVIDENCE.source, 'gi');
  const out = [];
  for (const m of text.matchAll(re)) {
    if (m[1] !== undefined) out.push({ path: m[1], line: Number(m[2]) });
    else if (m[3] !== undefined) out.push({ path: m[3], line: Number(m[4]) });
    else if (m[5] !== undefined) out.push({ path: m[5], line: Number(m[6]) });
    else out.push({ path: m[7], line: Number(m[8]) });
  }
  return out;
}
const MAX_EVIDENCE_BYTES = 8 * 1024 * 1024;

function verifyEvidence(bullet, reportPath, { root = null, maxBytes = MAX_EVIDENCE_BYTES } = {}) {
  const all = findEvidence(bullet);
  if (!all.length) return ['缺少 路径.扩展名:行号'];
  const errors = [];
  for (const { path: rel, line: lineNo } of all) {
    // 解析顺序：绝对路径 → root（可选）→ 报告所在目录；不再回退到服务 cwd。
    // 裸路径前面可能黏了中文正文（如「这说明a.js:2」），解析失败时去掉前导中文再试。
    const variants = [rel];
    const trimmed = rel.replace(/^[\u4e00-\u9fff]+/, '');
    if (trimmed && trimmed !== rel) variants.push(trimmed);
    let hit = null, size = 0, notFile = false;
    for (const v of variants) {
      const bases = path.isAbsolute(v) ? [null] : (root ? [root, path.dirname(reportPath)] : [path.dirname(reportPath)]);
      for (const base of bases) {
        const cand = base === null ? v : path.resolve(base, v);
        let st;
        try { st = statSync(cand); } catch { continue; }
        if (!st.isFile()) { notFile = true; break; }
        hit = cand; size = st.size; break;
      }
      if (hit || notFile) break;
    }
    if (notFile) { errors.push(`证据不是普通文件：${rel}`); continue; }
    if (!hit) { errors.push(`引用的文件不存在：${rel}`); continue; }
    if (size > maxBytes) { errors.push(`证据文件过大（超过 ${maxBytes} 字节），跳过行号校验：${rel}`); continue; }
    try {
      const body = readFileSync(hit, 'utf8');
      const stripped = body.endsWith('\n') ? body.slice(0, -1) : body;
      const lines = stripped === '' ? 0 : stripped.split(/\r?\n/).length;
      if (lineNo < 1 || lineNo > lines) errors.push(`行号越界：${rel}:${lineNo}（文件共 ${lines} 行）`);
    } catch { errors.push(`证据文件读不了：${rel}`); }
  }
  return errors;
}

// 抽出 BUG 区块的条目解析，add 与 verify 共用同一套规则。
function bugBullets(text) {
  const section = getSection(text, 'BUG');
  if (section === null) return null;
  const bullets = [];
  for (const rawLine of section.split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    const t = rawLine.trim();
    if (/^[-*•]\s+/.test(t)) { if (!NO_BUG.test(t)) bullets.push(t); continue; }
    if (/^\s+/.test(rawLine)) { if (!NO_BUG.test(t)) bullets.push(t); continue; }
    return { error: `BUG 区块出现非条目正文：${t.slice(0,50)}` };
  }
  return { bullets };
}

export function add({ task, reviewer, reportPath, bugs, concerns, verdict, dataDir, root }) {
  const p = paths(dataDir);
  if (!task || !reviewer || !reportPath) throw fail('E_INPUT', '缺 task / reviewer / reportPath');
  if (!Number.isInteger(bugs) || bugs < 0) throw fail('E_INPUT', 'bugs 必须是非负整数');
  if (!Number.isInteger(concerns) || concerns < 0) throw fail('E_INPUT', 'concerns 必须是非负整数');
  if (!['converged', 'not-converged'].includes(verdict)) throw fail('E_INPUT', 'verdict 只接受 converged | not-converged');
  const absReport = path.resolve(reportPath);
  let reportStat;
  try { reportStat = statSync(absReport); } catch { throw fail('E_REPORT', `报告不存在：${reportPath}`); }
  if (!reportStat.isFile()) throw fail('E_REPORT', `报告不是普通文件：${reportPath}`);
  if (reportStat.size > MAX_EVIDENCE_BYTES) throw fail('E_REPORT', `报告过大（超过 ${MAX_EVIDENCE_BYTES} 字节）：${reportPath}`);
  const reportBuf = readFileSync(absReport);
  const text = reportBuf.toString('utf8');

  const conclusions = [];
  { let fence = null; for (const l of text.split(/\r?\n/)) {
      const fm = l.match(/^\s{0,3}(`{3,}|~{3,})/); if (fm) { const mk=fm[1][0]; fence = !fence ? mk : (fence===mk?null:fence); continue; }
      if (fence) continue;
      const m = l.match(/^\s{0,3}(?:#{1,6}\s+)?(?:[-*]\s*)?\*{0,2}结论\*{0,2}\s*[:：]\s*\*{0,2}\s*(not-converged|converged)\b/i);
      if (m) conclusions.push(m[1].toLowerCase());
  } }
  if (!conclusions.length) throw fail('E_REPORT', '报告缺少行首「结论: converged|not-converged」');
  if (new Set(conclusions).size !== 1) throw fail('E_REPORT', '报告出现多个互相矛盾的结论');
  if (conclusions[0] !== verdict) throw fail('E_REPORT', `报告结论(${conclusions[0]}) 与 verdict(${verdict}) 不一致`);

  const absRoot = root ? path.resolve(root) : null;
  const parsedBugs = bugBullets(text);
  if (parsedBugs === null) throw fail('E_REPORT', '报告缺少「## BUG」区块');
  if (parsedBugs.error) throw fail('E_REPORT', parsedBugs.error);
  const bullets = parsedBugs.bullets;
  const evErrors = [];
  for (const b of bullets) {
    if (!findEvidence(b).length) evErrors.push(`BUG 条目缺证据：${b.slice(0,50)}`);
    else evErrors.push(...verifyEvidence(b, absReport, { root: absRoot }));
  }
  if (evErrors.length) throw fail('E_EVIDENCE', `BUG 证据核验失败 ${evErrors.length} 条：${evErrors[0]}`);
  if (bullets.length !== bugs) throw fail('E_REPORT', `报告 BUG 条目数(${bullets.length}) 与 bugs(${bugs}) 不一致`);
  if (verdict === 'converged' && bullets.length > 0) throw fail('E_REPORT', 'converged 的报告不允许存在 BUG 条目');

  const cSection = getSection(text, 'CONCERN');
  if (concerns > 0 && cSection === null) throw fail('E_REPORT', `报告缺少「## CONCERN」区块，但 concerns=${concerns}`);
  if (cSection !== null) {
    const cBullets = cSection.split(/\r?\n/).map((l)=>l.trim()).filter((t)=>/^[-*•]\s+/.test(t) && !NO_BUG.test(t));
    if (cBullets.length !== concerns) throw fail('E_REPORT', `报告 CONCERN 条目数(${cBullets.length}) 与 concerns(${concerns}) 不一致`);
  }

  // 复核时快照基线文件当前哈希：status 用它判断「复核之后是否又改过」。
  let state = null;
  const bp = path.join(p.baselines, `${safeTask(task)}.json`);
  if (existsSync(bp)) {
    try {
      const base = JSON.parse(readFileSync(bp, 'utf8'));
      if (base && Array.isArray(base.files)) {
        state = base.files.map((f) => {
          const abs = typeof f.abs === 'string' && f.abs ? f.abs : path.resolve(f.path);
          return { path: f.path, abs, sha256: hashFile(abs) };
        });
      }
    } catch { state = null; }
  }

  const entry = { at: new Date().toISOString(), task, reviewer, bugs, concerns, verdict, reportPath: absReport, reportSha256: sha256Buffer(reportBuf) };
  if (absRoot) entry.root = absRoot;
  if (state) entry.state = state;
  const receipt = appendLine(p.ledger, JSON.stringify(entry) + '\n', { logPath: p.receipts });
  return { ...entry, receipt: receiptInfo(receipt) };
}

// 分块顺序扫描账本：内存只保留最后 limit 条，不再整文件读成一个大字符串。
function scanLedger(file, { limit = Infinity, task = null } = {}) {
  let total = 0, badLines = 0, lineNo = 0;
  const badLineNumbers = [];
  const ring = [];
  const decoder = new StringDecoder('utf8');
  let carry = '';
  const consume = (line) => {
    lineNo += 1;
    if (!line.trim()) return;
    let obj;
    try { obj = JSON.parse(line); } catch { badLines += 1; badLineNumbers.push(lineNo); return; }
    if (task && obj.task !== task) return;
    total += 1;
    ring.push(obj);
    if (ring.length > limit) ring.shift();
  };
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.alloc(64 * 1024);
    let pos = 0;
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, pos);
      if (!n) break;
      pos += n;
      carry += decoder.write(buf.subarray(0, n));
      const parts = carry.split('\n');
      carry = parts.pop();
      for (const l of parts) consume(l);
    }
    carry += decoder.end();
    if (carry) consume(carry);
  } finally { closeSync(fd); }
  return { total, badLines, badLineNumbers, entries: ring };
}

// 从文件尾部倒读，只取最后 limit 条匹配记录；不需要 total / 坏行行号，成本与 limit 相关。
function readTailEntries(file, { limit, task = null } = {}) {
  const fd = openSync(file, 'r');
  try {
    const size = statSync(file).size;
    let pos = size;
    let carry = Buffer.alloc(0);
    const matches = [];
    while (pos > 0 && matches.length < limit) {
      const len = Math.min(64 * 1024, pos);
      pos -= len;
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, pos);
      // carry 保存更早位置被截断的半行；按字节拼接后再解码，避免多字节字符被切断。
      const merged = Buffer.concat([buf, carry]);
      const parts = merged.toString('utf8').split('\n');
      // 只有当本块不是从文件头开始时，首段才是被截断的半行。
      carry = pos > 0 ? Buffer.from(parts.shift(), 'utf8') : Buffer.alloc(0);
      const block = [];
      for (const l of parts) {
        if (!l.trim()) continue;
        let obj;
        try { obj = JSON.parse(l); } catch { continue; }
        if (task && obj.task !== task) continue;
        block.push(obj);
      }
      if (block.length) matches.unshift(...block);
    }
    return { entries: matches.slice(-limit), partial: pos > 0 };
  } finally { closeSync(fd); }
}

export function list({ dataDir, limit = 10, task = null, exact = true } = {}) {
  const p = paths(dataDir);
  if (!Number.isInteger(limit) || limit < 1) throw fail('E_INPUT', 'limit 必须是正整数');
  if (task !== null && typeof task !== 'string') throw fail('E_INPUT', 'task 过滤只接受字符串');
  if (!existsSync(p.ledger)) return { total: 0, entries: [], badLines: 0, badLineNumbers: [], partial: false };
  if (!exact) {
    // 快速路径：只回读尾部，total / badLines 不再精确（返回 null）。
    const tail = withFileLock(p.ledger, () => readTailEntries(p.ledger, { limit, task }), { timeoutMs: 3000 });
    return { total: null, entries: tail.entries, badLines: null, badLineNumbers: [], partial: tail.partial };
  }
  const res = withFileLock(p.ledger, () => scanLedger(p.ledger, { limit, task }), { timeoutMs: 3000 });
  return { total: res.total, entries: res.entries, badLines: res.badLines, badLineNumbers: res.badLineNumbers, partial: false };
}

// 复核历史：重新核对每条记录的「报告是否还在、内容是否被换、复核后文件是否又变了」，
// 并用入账时保存的 root 重放一次证据解析，确认引用的文件:行号现在仍然成立。
export function verifyHistory({ task = null, dataDir, limit = 50 } = {}) {
  if (!Number.isInteger(limit) || limit < 1) throw fail('E_INPUT', 'limit 必须是正整数');
  const rows = list({ dataDir, limit, task, exact: false }).entries;
  const issues = [];
  const entries = rows.map((e) => {
    let reportExists = false, reportHashOk = false;
    try {
      const st = statSync(e.reportPath);
      reportExists = st.isFile();
      if (reportExists) reportHashOk = hashFile(e.reportPath) === e.reportSha256;
    } catch { reportExists = false; }
    const stateChanged = Array.isArray(e.state)
      ? e.state.filter((s) => hashFile(typeof s.abs === 'string' && s.abs ? s.abs : path.resolve(s.path)) !== s.sha256).map((s) => s.path)
      : [];
    let evidenceIssues = [];
    if (reportExists && reportHashOk) {
      try {
        const parsed = bugBullets(readFileSync(e.reportPath, 'utf8'));
        if (parsed === null) evidenceIssues.push('报告缺少「## BUG」区块');
        else if (parsed.error) evidenceIssues.push(parsed.error);
        else {
          for (const b of parsed.bullets) {
            if (!findEvidence(b).length) { evidenceIssues.push(`BUG 条目缺证据：${b.slice(0, 50)}`); continue; }
            evidenceIssues.push(...verifyEvidence(b, e.reportPath, { root: e.root || null }));
          }
        }
      } catch { evidenceIssues.push('报告重新解析失败'); }
    }
    if (!reportExists) issues.push(`${e.task}@${e.at}：报告文件已不存在（${e.reportPath}）`);
    else if (!reportHashOk) issues.push(`${e.task}@${e.at}：报告内容与入账哈希不一致`);
    if (stateChanged.length) issues.push(`${e.task}@${e.at}：复核后文件又发生变化（${stateChanged.slice(0, 3).join(', ')}）`);
    for (const ev of evidenceIssues) issues.push(`${e.task}@${e.at}：证据失效 — ${ev}`);
    return { at: e.at, task: e.task, reviewer: e.reviewer, verdict: e.verdict, reportExists, reportHashOk, stateChanged, evidenceOk: evidenceIssues.length === 0, evidenceIssues };
  });
  return { checked: entries.length, ok: issues.length === 0, entries, issues };
}

// 组合判定：把基线、复核快照与最近一次复核记录串成一个可核对的结论。
// 注意：正常流程是「先基线 → 改动 → 复核」，所以基线漂移本身不是问题；
// 真正要看的是复核之后文件有没有再变（复核时快照）。
export function status({ task, dataDir } = {}) {
  if (!task) throw fail('E_INPUT', '缺 task');
  const p = paths(dataDir);
  const bp = path.join(p.baselines, `${safeTask(task)}.json`);
  if (!existsSync(bp)) {
    return { task, gate: { allowed: false, reasons: ['无基线：先 op=baseline'] }, baselineAt: null, drift: null, review: null };
  }
  const d = drift({ task, dataDir });
  const review = list({ dataDir, limit: 1, task }).entries[0] ?? null;
  const reasons = [];
  if (!review) reasons.push('无复核记录：先 op=add');
  else {
    if (review.at < d.at) reasons.push('复核记录早于基线：复核没有覆盖当前改动');
    if (review.verdict !== 'converged') reasons.push(`复核结论为 ${review.verdict}`);
    const state = Array.isArray(review.state) ? review.state : null;
    if (state) {
      const changed = state
        .filter((s) => hashFile(typeof s.abs === 'string' && s.abs ? s.abs : path.resolve(s.path)) !== s.sha256)
        .map((s) => s.path);
      if (changed.length) reasons.push(`复核后文件又发生变化：${changed.slice(0, 3).join(', ')}`);
    } else if (d.count > 0) {
      // 旧记录没有快照，只能退回比对基线漂移。
      reasons.push(`存在漂移：${d.count} 个文件在基线后发生变化`);
    }
  }
  return {
    task,
    baselineAt: d.at,
    drift: { count: d.count, drifted: d.drifted, legacy: d.legacy },
    review,
    gate: { allowed: reasons.length === 0, reasons },
  };
}

// ---- 复核分级（成本闸门，2026-12-15 加）----
// 病根：不分大小一律开 reviewer 烧 token。按改动规模 + 风险路径定档：
//   T0 仅文档/资源 → 不过门（0 调用）
//   T1 小改动（≤30 行且 ≤2 文件）→ 免费档 1 轮
//   T2 中等改动（≤200 行且 ≤6 文件）→ 免费档 1 轮
//   T3 大改动或命中风险路径（鉴权/权限/支付/迁移/安全/补丁/回执/发布）→ 付费强模型 1 轮
const DOC_EXT = /\.(md|markdown|txt|rst|adoc|log|svg|png|jpe?g|webp|gif)$/i;
const RISK_RE = /(^|[\/\\])(auth|authn|authz|permission|security|payment|billing|credential|secret|migrat|deploy|release)([\/\\._-]|$)|review-gate|purge|patch\.mjs|receipt\.mjs|cordis\.patch\.yml|schedule|\.env/i;
const MAX_RISK_PATTERN = 200;
const MAX_RISK_PATTERNS = 50;
// 形如 (a+)+、(a*)*、(a{1,3})+ 的嵌套量词是灾难性回溯的典型来源，直接拒掉。
const NESTED_QUANT = /\((?:[^()\\]|\\.)*[+*{][^()]*\)[+*{]/;

export function classify({ files = [], linesAdded, linesRemoved, riskPaths } = {}) {
  if (!Array.isArray(files) || !files.length) throw fail('E_INPUT', 'classify 需要 files');
  const norm = files.map((f) => {
    const raw = typeof f === 'string' ? f : (f && typeof f === 'object' ? f.path : '');
    if (typeof raw !== 'string' || !raw.trim()) throw fail('E_INPUT', 'classify 的 files 含空路径');
    const added = f && typeof f === 'object' ? Math.max(0, Number(f.added) || 0) : 0;
    const removed = f && typeof f === 'object' ? Math.max(0, Number(f.removed) || 0) : 0;
    return { path: raw.trim(), added, removed };
  });
  const lineCount = (v, name) => {
    if (v === undefined) return undefined;
    if (!Number.isInteger(v) || v < 0) throw fail('E_INPUT', `${name} 必须是非负整数`);
    return v;
  };
  const added = lineCount(linesAdded, 'linesAdded');
  const removed = lineCount(linesRemoved, 'linesRemoved');
  // 显式传了行数就按传入值算；完全没传才回退到按文件求和。
  const total = added === undefined && removed === undefined
    ? norm.reduce((s, f) => s + f.added + f.removed, 0)
    : (added || 0) + (removed || 0);
  // riskPaths 逐个编译：坏正则直接报 E_INPUT，不会拼成大正则后一处出错全盘失效。
  // 另加长度与嵌套量词上限，避免自定义模式把 classify 拖进灾难性回溯。
  let riskMatchers;
  if (Array.isArray(riskPaths) && riskPaths.length) {
    if (riskPaths.length > MAX_RISK_PATTERNS) throw fail('E_INPUT', `riskPaths 最多 ${MAX_RISK_PATTERNS} 条`);
    riskMatchers = riskPaths.map((p) => {
      if (typeof p !== 'string' || !p) throw fail('E_INPUT', 'riskPaths 只接受非空字符串');
      if (p.length > MAX_RISK_PATTERN) throw fail('E_INPUT', `riskPaths 单条正则过长（>${MAX_RISK_PATTERN}）：${p.slice(0, 40)}…`);
      if (NESTED_QUANT.test(p)) throw fail('E_INPUT', `riskPaths 疑似嵌套量词（可能灾难性回溯）：${p}`);
      try { return new RegExp(p, 'i'); } catch (e) { throw fail('E_INPUT', `riskPaths 正则编译失败：${p} — ${e.message}`); }
    });
  } else {
    riskMatchers = [RISK_RE];
  }
  const riskHits = norm.filter((f) => riskMatchers.some((re) => re.test(f.path))).map((f) => f.path);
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

export const __test = { getSection, verifyEvidence, NO_BUG, EVIDENCE, findEvidence, paths, DOC_EXT, RISK_RE, processStartMs, MAX_EVIDENCE_BYTES };
