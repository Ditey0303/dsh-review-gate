/**
 * 回归测试：P0-1（基线/报告路径绝对化、schemaVersion）与 P0-4（锁忙等与陈旧锁接管）。
 * 全部写到临时目录，不碰 ~/.dsh/review-gate。
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync,
  rmSync, utimesSync, symlinkSync, unlinkSync, statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  baseline, drift, status, add, list, verifyHistory, classify, acquireLock, hashFile, __test,
} from '../engine.mjs';
import { apply } from '../index.js';

const { processStartMs, verifyEvidence, MAX_EVIDENCE_BYTES, getSection, NO_BUG, findEvidence } = __test;

const ENGINE_URL = new URL('../engine.mjs', import.meta.url).href;
const ORIGIN_CWD = process.cwd();
const cleanup = [];

after(() => {
  process.chdir(ORIGIN_CWD);
  for (const d of cleanup) { try { rmSync(d, { recursive: true, force: true }); } catch {} }
});

function tmp(prefix = 'rg-') {
  const d = mkdtempSync(path.join(tmpdir(), prefix));
  cleanup.push(d);
  return d;
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function writeReport(dir, text, name = 'report.md') {
  const p = path.join(dir, name);
  writeFileSync(p, text);
  return p;
}

// ---------------- P0-1 ----------------

test('baseline 落盘绝对路径与 schemaVersion，drift 跨工作目录不误判', () => {
  const dataDir = tmp('rg-data-');
  const proj = tmp('rg-proj-');
  const other = tmp('rg-other-');
  const file = path.join(proj, 'a.js');
  writeFileSync(file, '1\n2\n');

  process.chdir(proj);
  const snap = baseline({ task: '跨目录', files: ['a.js'], dataDir });
  assert.equal(snap.schemaVersion, 1);
  assert.equal(snap.files[0].path, 'a.js');
  assert.equal(snap.files[0].abs, file);

  const onDisk = JSON.parse(readFileSync(path.join(dataDir, 'baselines', `${encodeURIComponent('跨目录')}.json`), 'utf8'));
  assert.equal(onDisk.schemaVersion, 1);
  assert.equal(onDisk.files[0].abs, file);

  process.chdir(other);
  const clean = drift({ task: '跨目录', dataDir });
  assert.equal(clean.count, 0);
  assert.equal(clean.legacy, false);

  writeFileSync(file, '1\n2\n3\n');
  const dirty = drift({ task: '跨目录', dataDir });
  assert.equal(dirty.count, 1);
  assert.equal(dirty.drifted[0].path, 'a.js');
  assert.notEqual(dirty.drifted[0].after, null);
});

test('旧基线（无 schemaVersion/abs）仍可 drift，但标记 legacy', () => {
  const dataDir = tmp('rg-data-');
  const proj = tmp('rg-proj-');
  const file = path.join(proj, 'a.js');
  writeFileSync(file, 'x\n');
  mkdirSync(path.join(dataDir, 'baselines'), { recursive: true });
  writeFileSync(
    path.join(dataDir, 'baselines', 'old.json'),
    JSON.stringify({ task: 'old', at: new Date().toISOString(), files: [{ path: 'a.js', sha256: hashFile(file) }] }),
  );

  process.chdir(proj);
  const r = drift({ task: 'old', dataDir });
  assert.equal(r.count, 0);
  assert.equal(r.legacy, true);
});

test('baseline 重名拒绝、force 覆盖、读不到文件报错', () => {
  const dataDir = tmp('rg-data-');
  const proj = tmp('rg-proj-');
  writeFileSync(path.join(proj, 'a.js'), '1\n');
  process.chdir(proj);

  baseline({ task: 'dup', files: ['a.js'], dataDir });
  assert.throws(() => baseline({ task: 'dup', files: ['a.js'], dataDir }), /基线已存在/);
  const forced = baseline({ task: 'dup', files: ['a.js'], dataDir, force: true });
  assert.equal(forced.files.length, 1);
  assert.throws(() => baseline({ task: 'missing', files: ['nope.js'], dataDir }), /基线失败/);
});

test('add 把 reportPath 记成绝对路径，证据按报告目录解析（与服务 cwd 无关）', () => {
  const dataDir = tmp('rg-data-');
  const proj = tmp('rg-proj-');
  const other = tmp('rg-other-');
  mkdirSync(path.join(proj, 'src'), { recursive: true });
  writeFileSync(path.join(proj, 'src', 'a.js'), 'a\nb\nc\n');
  const report = writeReport(proj, [
    '## BUG',
    '- 空指针 — src/a.js:2 — 复现：直接调用',
    '## CONCERN',
    '- 无',
    '结论: not-converged',
  ].join('\n'));

  process.chdir(proj);
  const entry = add({ task: 'abs-report', reviewer: 'x/y', reportPath: 'report.md', bugs: 1, concerns: 0, verdict: 'not-converged', dataDir });
  assert.equal(entry.reportPath, report);
  assert.ok(path.isAbsolute(entry.reportPath));

  process.chdir(other);
  const rows = list({ dataDir }).entries;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].reportPath, report);
  assert.equal(rows[0].reportSha256, hashFile(report));
});

test('add 接受绝对 reportPath 的相对证据，且从别的工作目录调用也成立', () => {
  const dataDir = tmp('rg-data-');
  const proj = tmp('rg-proj-');
  const other = tmp('rg-other-');
  mkdirSync(path.join(proj, 'src'), { recursive: true });
  writeFileSync(path.join(proj, 'src', 'a.js'), 'a\nb\n');
  const report = writeReport(proj, [
    '## BUG',
    '- 少判空 — src/a.js:2',
    '结论: not-converged',
  ].join('\n'));

  process.chdir(other);
  const entry = add({ task: 'abs-cwd', reviewer: 'x/y', reportPath: report, bugs: 1, concerns: 0, verdict: 'not-converged', dataDir });
  assert.equal(entry.reportPath, report);
});

// ---------------- P0-4 ----------------

test('锁被占用时按超时报错，释放后可以获取', () => {
  const dir = tmp('rg-lock-');
  const target = path.join(dir, 'ledger');
  const release = acquireLock(target, { timeoutMs: 1000 });
  const started = Date.now();
  assert.throws(() => acquireLock(target, { timeoutMs: 150, pollMs: 10 }), /等待文件锁超时/);
  assert.ok(Date.now() - started < 3000);
  release();
  const again = acquireLock(target, { timeoutMs: 500 });
  again();
});

test('死进程留下的陈旧锁会被接管', async () => {
  const dir = tmp('rg-lock-');
  const target = path.join(dir, 'ledger');
  const deadPid = await new Promise((resolve) => {
    const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    child.on('exit', () => resolve(child.pid));
  });
  const lockPath = `${target}.lock`;
  writeFileSync(lockPath, JSON.stringify({ pid: deadPid, at: Date.now() - 60000, token: 'dead' }));
  const old = new Date(Date.now() - 120000);
  utimesSync(lockPath, old, old);

  const started = Date.now();
  const release = acquireLock(target, { timeoutMs: 2000, staleMs: 30000 });
  assert.ok(Date.now() - started < 2000);
  release();
  assert.equal(existsSync(lockPath), false);
});

test('PID 被活进程复用（启动时间晚于持锁时间）也能接管', (t) => {
  if (process.platform !== 'linux') return t.skip('需要 /proc 读取进程启动时间');
  const dir = tmp('rg-lock-');
  const target = path.join(dir, 'ledger');
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'ignore' });
  try {
    const lockPath = `${target}.lock`;
    // 冒充「很久以前由这个 pid 持有」，而该 pid 现在是一个刚启动的新进程。
    writeFileSync(lockPath, JSON.stringify({ pid: child.pid, at: Date.now() - 600000, token: 'reused' }));
    const old = new Date(Date.now() - 120000);
    utimesSync(lockPath, old, old);

    const started = Date.now();
    const release = acquireLock(target, { timeoutMs: 2000, staleMs: 30000 });
    assert.ok(Date.now() - started < 2000, '应快速接管而不是等到超时');
    release();
  } finally {
    child.kill('SIGKILL');
  }
});

test('悬空符号链接形式的锁文件不会忙等，按超时退出', { timeout: 10000 }, (t) => {
  const dir = tmp('rg-lock-');
  const target = path.join(dir, 'ledger');
  const lockPath = `${target}.lock`;
  try {
    symlinkSync('missing-target', lockPath);
  } catch (e) {
    // Windows 无开发者模式/管理员权限时创建符号链接会 EPERM，属于环境限制
    if (e && (e.code === 'EPERM' || e.code === 'EACCES')) return t.skip('当前 Windows 环境不允许创建符号链接');
    throw e;
  }

  const started = Date.now();
  assert.throws(() => acquireLock(target, { timeoutMs: 200, pollMs: 10, staleMs: 60000 }), /等待文件锁超时/);
  assert.ok(Date.now() - started < 5000, '不应出现无休眠的紧循环');
  unlinkSync(lockPath);
});

test('release 不会删掉别人接管的锁', () => {
  const dir = tmp('rg-lock-');
  const target = path.join(dir, 'ledger');
  const lockPath = `${target}.lock`;
  const release = acquireLock(target, { timeoutMs: 500 });
  writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: Date.now(), token: 'someone-else' }));

  release();
  assert.equal(existsSync(lockPath), true);
  unlinkSync(lockPath);
});

test('心跳让长持有的锁不被他人按陈旧锁接管', async () => {
  const dir = tmp('rg-lock-');
  const target = path.join(dir, 'ledger');
  const lockPath = `${target}.lock`;
  const code = `
import { acquireLock } from ${JSON.stringify(ENGINE_URL)};
const release = acquireLock(${JSON.stringify(target)}, { timeoutMs: 3000, staleMs: 300 });
await new Promise((r) => setTimeout(r, 1200));
release();
`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: 'ignore' });
  try {
    const waitUntil = Date.now() + 3000;
    while (!existsSync(lockPath) && Date.now() < waitUntil) sleepSync(10);
    assert.equal(existsSync(lockPath), true, '子进程应已持锁');

    const started = Date.now();
    const release = acquireLock(target, { timeoutMs: 5000, pollMs: 10, staleMs: 300 });
    const waited = Date.now() - started;
    assert.ok(waited >= 800, `不应在持锁者释放前抢锁，实际等待 ${waited}ms`);
    release();
  } finally {
    child.kill('SIGKILL');
  }
});

test('processStartMs：自身接近启动时刻，异常 pid 返回 null', () => {
  const started = processStartMs(process.pid);
  assert.ok(Number.isFinite(started));
  assert.ok(Math.abs(Date.now() - started - process.uptime() * 1000) < 2000);
  assert.equal(processStartMs(0), null);
  assert.equal(processStartMs(-1), null);
  assert.equal(processStartMs(2 ** 31 - 1), null);
  if (process.platform === 'linux') {
    // 子进程的启动时间应晚于父进程（同一秒内也允许相等）。
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { stdio: 'ignore' });
    try {
      assert.ok(processStartMs(child.pid) >= started - 2000);
    } finally {
      child.kill('SIGKILL');
    }
  }
});

// ---------------- 自查修复 ----------------

test('损坏或格式不对的基线给出可读错误，而不是 TypeError', () => {
  const dataDir = tmp('rg-data-');
  const bdir = path.join(dataDir, 'baselines');
  mkdirSync(bdir, { recursive: true });
  writeFileSync(path.join(bdir, 'bad.json'), '{not json');
  assert.throws(() => drift({ task: 'bad', dataDir }), /基线文件损坏/);
  writeFileSync(path.join(bdir, 'shape.json'), JSON.stringify({ schemaVersion: 1, task: 'shape' }));
  assert.throws(() => drift({ task: 'shape', dataDir }), /基线文件格式不对/);
});

test('报告路径是目录时报清晰错误', () => {
  const dataDir = tmp('rg-data-');
  const proj = tmp('rg-proj-');
  const dirAsReport = path.join(proj, 'report.md');
  mkdirSync(dirAsReport);
  assert.throws(
    () => add({ task: 'd', reviewer: 'x/y', reportPath: dirAsReport, bugs: 0, concerns: 0, verdict: 'converged', dataDir }),
    /报告不是普通文件/,
  );
});

// ---------------- P0-2 ----------------

test('baseline/add 返回回执信息并写入 receipts.jsonl', () => {
  const dataDir = tmp('rg-data-');
  const proj = tmp('rg-proj-');
  writeFileSync(path.join(proj, 'a.js'), '1\n2\n');
  const report = writeReport(proj, '## BUG\n- 无\n结论: converged\n');

  process.chdir(proj);
  const snap = baseline({ task: 'rc', files: ['a.js'], dataDir });
  assert.deepEqual(snap.receipt && { verified: snap.receipt.verified, logged: snap.receipt.logged }, { verified: true, logged: true });
  assert.ok(snap.receipt.bytes > 0);

  const entry = add({ task: 'rc', reviewer: 'x/y', reportPath: report, bugs: 0, concerns: 0, verdict: 'converged', dataDir });
  assert.equal(entry.receipt.verified, true);
  assert.equal(entry.receipt.logged, true);

  const lines = readFileSync(path.join(dataDir, 'receipts.jsonl'), 'utf8').split('\n').filter(Boolean);
  assert.ok(lines.length >= 2);
  const last = JSON.parse(lines[lines.length - 1]);
  assert.equal(last.verified, true);
  assert.equal(last.file, path.join(dataDir, 'reviews.jsonl'));
});

test('回执日志写失败时上报 logged:false，写入本身仍然成功', () => {
  const dataDir = tmp('rg-data-');
  const proj = tmp('rg-proj-');
  const report = writeReport(proj, '## BUG\n- 无\n结论: converged\n');
  mkdirSync(path.join(dataDir, 'receipts.jsonl'), { recursive: true });

  process.chdir(proj);
  writeFileSync(path.join(proj, 'a.js'), '1\n');
  const snap = baseline({ task: 'no-receipt', files: ['a.js'], dataDir });
  assert.equal(snap.receipt.verified, true);
  assert.equal(snap.receipt.logged, false);
  assert.ok(snap.receipt.logError);
  assert.equal(drift({ task: 'no-receipt', dataDir }).count, 0);

  const entry = add({ task: 'no-receipt', reviewer: 'x/y', reportPath: report, bugs: 0, concerns: 0, verdict: 'converged', dataDir });
  assert.equal(entry.receipt.logged, false);
  assert.equal(list({ dataDir }).total, 1);
});

test('工具入口透出 receipt 与 warning，并暴露 root 参数', async () => {
  const tools = [];
  await apply({ tools: { register: (t) => tools.push(t) } }, {});
  assert.equal(tools.length, 1);
  const tool = tools[0];
  assert.ok(tool.parameters.properties.root);

  const proj = tmp('rg-proj-');
  writeFileSync(path.join(proj, 'a.js'), '1\n');
  process.chdir(proj);

  const dataDir = tmp('rg-data-');
  const ok = await tool.execute({ op: 'baseline', task: 'idx', files: ['a.js'], dataDir });
  assert.equal(ok.ok, true);
  assert.equal(ok.receipt.verified, true);
  assert.equal(ok.receipt.logged, true);
  assert.equal(ok.warning, undefined);

  const broken = tmp('rg-data-');
  mkdirSync(path.join(broken, 'receipts.jsonl'), { recursive: true });
  const degraded = await tool.execute({ op: 'baseline', task: 'idx2', files: ['a.js'], dataDir: broken });
  assert.equal(degraded.ok, true);
  assert.equal(degraded.receipt.logged, false);
  assert.match(degraded.warning, /回执日志写入失败/);
});

// ---------------- P0-3 ----------------

test('证据解析顺序：绝对路径 → root → 报告目录，不回退 cwd', () => {
  const reportDir = tmp('rg-report-');
  const rootDir = tmp('rg-root-');
  const cwdDir = tmp('rg-cwd-');
  for (const [dir, content] of [
    [path.join(reportDir, 'src'), 'a\nb\nc\n'],
    [path.join(rootDir, 'src'), 'only-one-line\n'],
    [path.join(cwdDir, 'src'), '1\n2\n3\n4\n5\n'],
  ]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'a.js'), content);
  }
  const report = writeReport(reportDir, '## BUG\n- 问题 — src/a.js:3\n结论: not-converged\n');
  process.chdir(cwdDir);

  // root 优先：root 里只有 1 行，第 3 行应越界。
  const withRoot = verifyEvidence('- 问题 — src/a.js:3', report, { root: rootDir });
  assert.match(withRoot[0], /行号越界/);

  // 无 root 时按报告目录解析，3 行文件第 3 行合法。
  assert.deepEqual(verifyEvidence('- 问题 — src/a.js:3', report), []);

  // 报告目录没有该文件时不再回退 cwd，直接判定不存在。
  const emptyReportDir = tmp('rg-report-');
  const missing = verifyEvidence('- 问题 — src/a.js:3', path.join(emptyReportDir, 'r.md'));
  assert.match(missing[0], /引用的文件不存在/);
});

test('证据指向目录时判定「不是普通文件」', () => {
  const dir = tmp('rg-proj-');
  mkdirSync(path.join(dir, 'foo.js'));
  const errors = verifyEvidence('- 问题 — foo.js:1', path.join(dir, 'r.md'), { root: dir });
  assert.match(errors[0], /证据不是普通文件/);
});

test('超大证据文件跳过行号校验', () => {
  const dir = tmp('rg-proj-');
  writeFileSync(path.join(dir, 'a.js'), '1\n2\n3\n');
  const errors = verifyEvidence('- 问题 — a.js:99', path.join(dir, 'r.md'), { root: dir, maxBytes: 5 });
  assert.match(errors[0], /证据文件过大/);
  assert.equal(MAX_EVIDENCE_BYTES, 8 * 1024 * 1024);
});

test('不存在的证据报错只回显报告里的相对引用，不含绝对路径', () => {
  const dir = tmp('rg-proj-');
  const errors = verifyEvidence('- 问题 — src/missing.js:1', path.join(dir, 'r.md'), { root: dir });
  assert.match(errors[0], /src\/missing\.js/);
  assert.ok(!errors[0].includes(dir));
});

test('add 端到端：root 生效，绝对路径证据可用', () => {
  const dataDir = tmp('rg-data-');
  const reportDir = tmp('rg-report-');
  const rootDir = tmp('rg-root-');
  process.chdir(tmp('rg-empty-'));
  mkdirSync(path.join(rootDir, 'src'), { recursive: true });
  writeFileSync(path.join(rootDir, 'src', 'a.js'), 'a\nb\nc\n');
  const abs = path.join(rootDir, 'src', 'a.js');

  const byRoot = writeReport(reportDir, '## BUG\n- 问题 — src/a.js:2\n结论: not-converged\n', 'by-root.md');
  const e1 = add({ task: 'r1', reviewer: 'x/y', reportPath: byRoot, bugs: 1, concerns: 0, verdict: 'not-converged', dataDir, root: rootDir });
  assert.equal(e1.bugs, 1);

  const byAbs = writeReport(reportDir, `## BUG\n- 问题 — ${abs}:3\n结论: not-converged\n`, 'by-abs.md');
  const e2 = add({ task: 'r2', reviewer: 'x/y', reportPath: byAbs, bugs: 1, concerns: 0, verdict: 'not-converged', dataDir });
  assert.equal(e2.bugs, 1);

  const overRoot = writeReport(reportDir, '## BUG\n- 问题 — src/a.js:99\n结论: not-converged\n', 'over.md');
  assert.throws(
    () => add({ task: 'r3', reviewer: 'x/y', reportPath: overRoot, bugs: 1, concerns: 0, verdict: 'not-converged', dataDir, root: rootDir }),
    /行号越界/,
  );
});

// ---------------- P1-5：status 组合判定 ----------------

test('status 无基线时拒绝并指出下一步', () => {
  const r = status({ task: 'nope', dataDir: tmp('rg-data-') });
  assert.equal(r.gate.allowed, false);
  assert.match(r.gate.reasons[0], /无基线/);
  assert.equal(r.review, null);
  assert.equal(r.drift, null);
});

test('status 串起基线、复核快照与复核记录', () => {
  const dataDir = tmp('rg-data-');
  const proj = tmp('rg-proj-');
  const file = path.join(proj, 'a.js');
  writeFileSync(file, '1\n2\n');
  const report = writeReport(proj, '## BUG\n- 无\n结论: converged\n');
  process.chdir(proj);
  const snapAt = baseline({ task: 'g', files: ['a.js'], dataDir }).at;

  let r = status({ task: 'g', dataDir });
  assert.equal(r.gate.allowed, false);
  assert.match(r.gate.reasons.join('|'), /无复核记录/);
  assert.equal(r.baselineAt, snapAt);

  // 基线后、复核前的改动属于正常流程，不应因为「漂移」被拒。
  writeFileSync(file, '1\n2\n3\n');
  r = status({ task: 'g', dataDir });
  assert.equal(r.gate.allowed, false);
  assert.match(r.gate.reasons.join('|'), /无复核记录/);
  assert.ok(!r.gate.reasons.join('|').includes('存在漂移'));

  add({ task: 'g', reviewer: 'x/y', reportPath: report, bugs: 0, concerns: 0, verdict: 'converged', dataDir });
  r = status({ task: 'g', dataDir });
  assert.equal(r.gate.allowed, true, JSON.stringify(r.gate.reasons));
  assert.equal(r.drift.count, 1);
  assert.equal(r.review.task, 'g');
  assert.ok(Array.isArray(r.review.state) && r.review.state.length === 1, '应记录复核快照');

  // 复核之后又改：状态快照不一致，必须拒绝。
  writeFileSync(file, '1\n2\n3\n4\n');
  r = status({ task: 'g', dataDir });
  assert.equal(r.gate.allowed, false);
  assert.match(r.gate.reasons.join('|'), /复核后文件又发生变化/);

  // 还原到复核时的内容 → 重新放行。
  writeFileSync(file, '1\n2\n3\n');
  assert.equal(status({ task: 'g', dataDir }).gate.allowed, true);

  // 基线时间晚于复核记录 → 拒绝。
  const bp = path.join(dataDir, 'baselines', 'g.json');
  const snap = JSON.parse(readFileSync(bp, 'utf8'));
  snap.at = new Date(Date.now() + 60000).toISOString();
  writeFileSync(bp, JSON.stringify(snap));
  r = status({ task: 'g', dataDir });
  assert.equal(r.gate.allowed, false);
  assert.match(r.gate.reasons.join('|'), /早于基线/);

  // 基线时间回到过去，再记一条 not-converged。
  snap.at = new Date(Date.now() - 60000).toISOString();
  writeFileSync(bp, JSON.stringify(snap));
  const rep2 = writeReport(proj, '## BUG\n- 问题 — a.js:1\n结论: not-converged\n', 'r2.md');
  add({ task: 'g', reviewer: 'x/y', reportPath: rep2, bugs: 1, concerns: 0, verdict: 'not-converged', dataDir });
  r = status({ task: 'g', dataDir });
  assert.equal(r.gate.allowed, false);
  assert.match(r.gate.reasons.join('|'), /not-converged/);
});

test('旧复核记录没有状态快照时退回比对基线漂移', () => {
  const dataDir = tmp('rg-data-');
  const proj = tmp('rg-proj-');
  const file = path.join(proj, 'a.js');
  writeFileSync(file, '1\n');
  process.chdir(proj);
  baseline({ task: 'legacy-review', files: ['a.js'], dataDir });
  const ledger = path.join(dataDir, 'reviews.jsonl');
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(ledger, JSON.stringify({
    at: new Date(Date.now() + 1000).toISOString(), task: 'legacy-review', reviewer: 'x/y',
    bugs: 0, concerns: 0, verdict: 'converged', reportPath: '/x', reportSha256: '0',
  }) + '\n');
  writeFileSync(file, '1\n2\n');

  const r = status({ task: 'legacy-review', dataDir });
  assert.equal(r.gate.allowed, false);
  assert.match(r.gate.reasons.join('|'), /存在漂移/);
});

test('list 支持按 task 过滤', () => {
  const dataDir = tmp('rg-data-');
  const proj = tmp('rg-proj-');
  const report = writeReport(proj, '## BUG\n- 无\n结论: converged\n');
  for (const task of ['a', 'b']) {
    add({ task, reviewer: 'x/y', reportPath: report, bugs: 0, concerns: 0, verdict: 'converged', dataDir });
  }
  assert.equal(list({ dataDir }).total, 2);
  const onlyA = list({ dataDir, task: 'a' });
  assert.equal(onlyA.total, 1);
  assert.equal(onlyA.entries.length, 1);
  assert.equal(onlyA.entries[0].task, 'a');
});

// ---------------- P1-6：drift 语义 ----------------

test('drift 区分 deleted 与 modified', () => {
  const dataDir = tmp('rg-data-');
  const proj = tmp('rg-proj-');
  writeFileSync(path.join(proj, 'a.js'), '1\n');
  writeFileSync(path.join(proj, 'b.js'), '2\n');
  process.chdir(proj);
  baseline({ task: 'sem', files: ['a.js', 'b.js'], dataDir });

  writeFileSync(path.join(proj, 'a.js'), '1\n2\n');
  rmSync(path.join(proj, 'b.js'));

  const r = drift({ task: 'sem', dataDir });
  assert.equal(r.count, 2);
  const byPath = Object.fromEntries(r.drifted.map((d) => [d.path, d]));
  assert.equal(byPath['a.js'].status, 'modified');
  assert.equal(byPath['b.js'].status, 'deleted');
  assert.equal(byPath['b.js'].after, null);
  assert.equal(r.unexpected, null);
  assert.equal(r.untracked, null);
});

test('drift 按申报清单给出 unexpected 与 untracked', () => {
  const dataDir = tmp('rg-data-');
  const proj = tmp('rg-proj-');
  writeFileSync(path.join(proj, 'a.js'), '1\n');
  writeFileSync(path.join(proj, 'b.js'), '1\n');
  process.chdir(proj);
  baseline({ task: 'decl', files: ['a.js', 'b.js'], dataDir });

  writeFileSync(path.join(proj, 'a.js'), '1\n2\n');
  writeFileSync(path.join(proj, 'b.js'), '1\n2\n');
  const r = drift({ task: 'decl', dataDir, files: ['a.js', 'new.js'] });
  assert.equal(r.count, 2);
  assert.deepEqual(r.unexpected, ['b.js']);
  assert.deepEqual(r.untracked, ['new.js']);

  const clean = drift({ task: 'decl', dataDir, files: ['a.js', 'b.js'] });
  assert.deepEqual(clean.unexpected, []);
  assert.deepEqual(clean.untracked, []);
});

// ---------------- P1-7：证据与无 BUG 正则 ----------------

test('EVIDENCE 覆盖常见语言与带空格的路径', () => {
  const proj = tmp('rg-proj-');
  mkdirSync(path.join(proj, 'src'), { recursive: true });
  writeFileSync(path.join(proj, 'src', 'a.go'), 'a\nb\n');
  writeFileSync(path.join(proj, 'src', 'b.rs'), 'a\n');
  writeFileSync(path.join(proj, 'src', 'my file.js'), 'a\nb\nc\n');
  writeFileSync(path.join(proj, 'db.sql'), 'select 1;\n');
  writeFileSync(path.join(proj, 'ui.vue'), '<template/>\n');

  for (const bullet of ['- 问题 — src/a.go:2', '- 问题 — src/b.rs:1', '- 问题 — db.sql:1', '- 问题 — ui.vue:1']) {
    assert.deepEqual(verifyEvidence(bullet, path.join(proj, 'r.md'), { root: proj }), [], bullet);
  }
  const spaced = '- 问题 — `src/my file.js:3`';
  assert.deepEqual(verifyEvidence(spaced, path.join(proj, 'r.md'), { root: proj }), []);
  assert.deepEqual(findEvidence(spaced), [{ path: 'src/my file.js', line: 3 }]);
});

test('NO_BUG 识别常见「无 BUG」写法且不吞真问题', () => {
  for (const s of ['- 无', '- 无 BUG（已核对）', '- 无问题', '- 没有发现问题', '- 未发现问题。', '- 未发现任何问题', '- 不存在问题', '- N/A', '- none', '- none found', '- no issues', '- no problems found']) {
    assert.equal(NO_BUG.test(s), true, s);
  }
  for (const s of ['- 空指针 — src/a.js:2', '- 没有发现该问题已被修复', '- 无 BUG，但存在一个疑虑']) {
    assert.equal(NO_BUG.test(s), false, s);
  }
});

// ---------------- P1-8：账本追加写与尾读 ----------------

test('账本追加：上一条缺尾换行时自动补行', () => {
  const dataDir = tmp('rg-data-');
  mkdirSync(dataDir, { recursive: true });
  const ledger = path.join(dataDir, 'reviews.jsonl');
  writeFileSync(ledger, JSON.stringify({ at: new Date().toISOString(), task: 'legacy-row' }));
  const proj = tmp('rg-proj-');
  const report = writeReport(proj, '## BUG\n- 无\n结论: converged\n');

  add({ task: 'append', reviewer: 'x/y', reportPath: report, bugs: 0, concerns: 0, verdict: 'converged', dataDir });
  const rows = readFileSync(ledger, 'utf8').split('\n').filter(Boolean);
  assert.equal(rows.length, 2);
  assert.equal(JSON.parse(rows[0]).task, 'legacy-row');
  assert.equal(JSON.parse(rows[1]).task, 'append');
  assert.equal(list({ dataDir }).total, 2);
});

test('追加回执标记 mode=append、offset 与 verified', () => {
  const dataDir = tmp('rg-data-');
  mkdirSync(dataDir, { recursive: true });
  const ledger = path.join(dataDir, 'reviews.jsonl');
  writeFileSync(ledger, JSON.stringify({ task: 'first' }) + '\n');
  const before = statSync(ledger).size;
  const proj = tmp('rg-proj-');
  const report = writeReport(proj, '## BUG\n- 无\n结论: converged\n');

  const entry = add({ task: 'second', reviewer: 'x/y', reportPath: report, bugs: 0, concerns: 0, verdict: 'converged', dataDir });
  assert.equal(entry.receipt.mode, 'append');
  assert.equal(entry.receipt.verified, true);
  assert.equal(entry.receipt.logged, true);
  assert.ok(entry.receipt.bytes > 0);

  const receipts = readFileSync(path.join(dataDir, 'receipts.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const last = receipts[receipts.length - 1];
  assert.equal(last.mode, 'append');
  assert.equal(last.offset, before);
  assert.equal(last.verified, true);
});

test('大账本仍只返回最后 limit 条，total 准确', () => {
  const dataDir = tmp('rg-data-');
  mkdirSync(dataDir, { recursive: true });
  const ledger = path.join(dataDir, 'reviews.jsonl');
  const lines = [];
  for (let i = 0; i < 500; i += 1) {
    lines.push(JSON.stringify({ at: new Date().toISOString(), task: `bulk-${i}`, reviewer: 'x', bugs: 0, concerns: 0, verdict: 'converged', reportPath: '/x', reportSha256: '0' }));
  }
  writeFileSync(ledger, lines.join('\n') + '\n');
  const proj = tmp('rg-proj-');
  const report = writeReport(proj, '## BUG\n- 无\n结论: converged\n');
  add({ task: 'tail', reviewer: 'x/y', reportPath: report, bugs: 0, concerns: 0, verdict: 'converged', dataDir });

  const r = list({ dataDir, limit: 3 });
  assert.equal(r.total, 501);
  assert.equal(r.entries.length, 3);
  assert.equal(r.entries[2].task, 'tail');
  assert.equal(r.badLines, 0);
});

test('坏行计入 badLines，不影响合法条目与尾部读取', () => {
  const dataDir = tmp('rg-data-');
  mkdirSync(dataDir, { recursive: true });
  const ledger = path.join(dataDir, 'reviews.jsonl');
  writeFileSync(ledger, [JSON.stringify({ task: 'ok-1' }), '{not json', JSON.stringify({ task: 'ok-2' })].join('\n') + '\n');
  const r = list({ dataDir, limit: 5 });
  assert.equal(r.total, 2);
  assert.equal(r.badLines, 1);
  assert.deepEqual(r.badLineNumbers, [2]);
  assert.deepEqual(r.entries.map((e) => e.task), ['ok-1', 'ok-2']);
});

// ---------------- P1-9：装配 config 接线 ----------------

test('config.dataDir 作为默认数据目录，config.reviewer 作为 add 默认复核者', async () => {
  const tools = [];
  const dataDir = tmp('rg-data-');
  await apply({ tools: { register: (t) => tools.push(t) } }, { dataDir, reviewer: 'cfg/model' });
  const tool = tools[0];
  const proj = tmp('rg-proj-');
  writeFileSync(path.join(proj, 'a.js'), '1\n');
  const report = writeReport(proj, '## BUG\n- 无\n结论: converged\n');
  process.chdir(proj);

  const snap = await tool.execute({ op: 'baseline', task: 'cfg', files: ['a.js'] });
  assert.equal(snap.ok, true);
  assert.equal(existsSync(path.join(dataDir, 'baselines', 'cfg.json')), true);

  const entry = await tool.execute({ op: 'add', task: 'cfg', reportPath: report, bugs: 0, concerns: 0, verdict: 'converged' });
  assert.equal(entry.ok, true);
  assert.equal(list({ dataDir }).entries[0].reviewer, 'cfg/model');
});

test('config.dataDir 为空串时忽略，回落到默认目录而不是 cwd', async () => {
  const tmpHome = tmp('rg-home-');
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  const prevCwd = process.cwd();
  const workDir = tmp('rg-work-');
  writeFileSync(path.join(workDir, 'a.js'), '1\n');
  const tools = [];
  await apply({ tools: { register: (t) => tools.push(t) } }, { dataDir: '' });
  const tool = tools[0];
  // os.homedir() 在 Windows 走 USERPROFILE，在类 Unix 走 HOME；两边都设才能跨平台验证回落
  process.env.HOME = tmpHome;
  process.env.USERPROFILE = tmpHome;
  process.chdir(workDir);
  try {
    const res = await tool.execute({ op: 'baseline', task: 'home', files: ['a.js'] });
    assert.equal(res.ok, true, res.error);
    assert.equal(existsSync(path.join(tmpHome, '.dsh', 'review-gate', 'baselines', 'home.json')), true);
    assert.equal(existsSync(path.join(workDir, 'baselines')), false);
  } finally {
    process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile;
    process.chdir(prevCwd);
  }
});

// ---------------- P1-10：CONCERN 口径与 getSection 宽容 ----------------

test('getSection 容忍复数标题', () => {
  const text = ['## BUGS', '- 问题一', '## CONCERNS', '- 风险一', '结论: not-converged'].join('\n');
  assert.equal(getSection(text, 'BUG'), '- 问题一');
  assert.equal(getSection(text, 'CONCERN'), '- 风险一');
});

test('CONCERN 区块可选，写了才校验；「没有发现问题」不计入条目', () => {
  const dataDir = tmp('rg-data-');
  const proj = tmp('rg-proj-');
  const noConcern = writeReport(proj, '## BUG\n- 无\n结论: converged\n', 'no-concern.md');
  const e1 = add({ task: 'c1', reviewer: 'x/y', reportPath: noConcern, bugs: 0, concerns: 0, verdict: 'converged', dataDir });
  assert.equal(e1.concerns, 0);

  const emptyConcern = writeReport(proj, '## BUG\n- 无\n## CONCERN\n- 没有发现问题\n结论: converged\n', 'empty-concern.md');
  const e2 = add({ task: 'c2', reviewer: 'x/y', reportPath: emptyConcern, bugs: 0, concerns: 0, verdict: 'converged', dataDir });
  assert.equal(e2.concerns, 0);

  const mismatched = writeReport(proj, '## BUG\n- 无\n## CONCERN\n- 风险一\n结论: converged\n', 'mismatch.md');
  assert.throws(
    () => add({ task: 'c3', reviewer: 'x/y', reportPath: mismatched, bugs: 0, concerns: 0, verdict: 'converged', dataDir }),
    /CONCERN 条目数/,
  );
});

test('报告使用 ## BUGS 标题也能正常入账', () => {
  const dataDir = tmp('rg-data-');
  const proj = tmp('rg-proj-');
  const report = writeReport(proj, '## BUGS\n- 无\n## CONCERNS\n- 无\n结论: converged\n');
  const entry = add({ task: 'plural', reviewer: 'x/y', reportPath: report, bugs: 0, concerns: 0, verdict: 'converged', dataDir });
  assert.equal(entry.verdict, 'converged');
});

// ---------------- P1 自查修复 ----------------

test('concerns>0 但报告缺 CONCERN 区块时报错', () => {
  const dataDir = tmp('rg-data-');
  const proj = tmp('rg-proj-');
  const report = writeReport(proj, '## BUG\n- 无\n结论: converged\n');
  assert.throws(
    () => add({ task: 'miss-concern', reviewer: 'x/y', reportPath: report, bugs: 0, concerns: 2, verdict: 'converged', dataDir }),
    /缺少「## CONCERN」区块/,
  );
});

test('裸路径前黏了中文正文时仍能解析到真实文件', () => {
  const proj = tmp('rg-proj-');
  writeFileSync(path.join(proj, 'a.js'), 'a\nb\n');
  const bullet = '- 这说明a.js:2';
  assert.deepEqual(findEvidence(bullet), [{ path: '这说明a.js', line: 2 }]);
  assert.deepEqual(verifyEvidence(bullet, path.join(proj, 'r.md'), { root: proj }), []);

  const missing = '- 这说明nope.js:2';
  assert.match(verifyEvidence(missing, path.join(proj, 'r.md'), { root: proj })[0], /引用的文件不存在/);
});

test('list 在账本不存在时也校验 limit', () => {
  const dataDir = tmp('rg-data-');
  assert.throws(() => list({ dataDir, limit: 0 }), /limit 必须是正整数/);
  assert.throws(() => list({ dataDir, limit: 1.5 }), /limit 必须是正整数/);
  assert.throws(() => list({ dataDir, task: 1 }), { code: 'E_INPUT' });
});

// ---------------- P2-12：classify 输入校验 ----------------

test('classify 拒绝空路径、负行数与坏 riskPaths', () => {
  assert.throws(() => classify({ files: [] }), { code: 'E_INPUT' });
  assert.throws(() => classify({ files: [''] }), /含空路径/);
  assert.throws(() => classify({ files: ['a.js', { path: '  ' }] }), /含空路径/);
  assert.throws(() => classify({ files: ['a.js'], linesAdded: -1 }), /linesAdded/);
  assert.throws(() => classify({ files: ['a.js'], linesRemoved: 1.5 }), /linesRemoved/);
  assert.throws(() => classify({ files: ['a.js'], riskPaths: ['a(b'] }), /正则编译失败/);
  assert.throws(() => classify({ files: ['a.js'], riskPaths: [0] }), /非空字符串/);
});

test('classify 显式 0 行不再回退到按文件求和', () => {
  const explicit = classify({ files: [{ path: 'a.js', added: 500, removed: 0 }], linesAdded: 0, linesRemoved: 0 });
  assert.equal(explicit.totalLines, 0);
  assert.equal(explicit.tier, 'T1');

  const auto = classify({ files: [{ path: 'a.js', added: 500, removed: 0 }] });
  assert.equal(auto.totalLines, 500);
  assert.equal(auto.tier, 'T3');
});

test('classify 自定义 riskPaths 命中生效', () => {
  const r = classify({ files: ['a/x.js'], riskPaths: ['a/'] });
  assert.equal(r.tier, 'T2');
  assert.deepEqual(r.riskHits, ['a/x.js']);
});

// ---------------- P2-13：错误 code、坏行行号、verify ----------------

test('各类失败都带稳定 code，工具入口透出', async () => {
  assert.throws(() => baseline({ files: [] }), { code: 'E_INPUT' });
  assert.throws(() => drift({ task: 'nope', dataDir: tmp('rg-data-') }), { code: 'E_BASELINE' });
  assert.throws(() => add({ task: 'x', reviewer: 'y', reportPath: '/nope.md', bugs: 0, concerns: 0, verdict: 'converged', dataDir: tmp('rg-data-') }), { code: 'E_REPORT' });

  const tools = [];
  await apply({ tools: { register: (t) => tools.push(t) } }, { dataDir: tmp('rg-data-') });
  const res = await tools[0].execute({ op: 'baseline', task: 'x', files: [] });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'E_INPUT');
});

test('verify 未篡改时通过，报告被改/被删或复核后又改文件时报出', () => {
  const dataDir = tmp('rg-data-');
  const proj = tmp('rg-proj-');
  const file = path.join(proj, 'a.js');
  writeFileSync(file, '1\n2\n');
  process.chdir(proj);
  baseline({ task: 'v', files: ['a.js'], dataDir });
  const report = writeReport(proj, '## BUG\n- 无\n结论: converged\n');
  add({ task: 'v', reviewer: 'x/y', reportPath: report, bugs: 0, concerns: 0, verdict: 'converged', dataDir });

  let r = verifyHistory({ dataDir });
  assert.equal(r.checked, 1);
  assert.equal(r.ok, true, JSON.stringify(r.issues));
  assert.equal(r.entries[0].reportHashOk, true);
  assert.deepEqual(r.entries[0].stateChanged, []);

  writeFileSync(file, '1\n2\n3\n');
  r = verifyHistory({ dataDir });
  assert.equal(r.ok, false);
  assert.match(r.issues.join('|'), /复核后文件又发生变化/);

  writeFileSync(report, '## BUG\n- 无\n结论: converged\n（事后补写）\n');
  r = verifyHistory({ dataDir });
  assert.match(r.issues.join('|'), /报告内容与入账哈希不一致/);

  rmSync(report);
  r = verifyHistory({ dataDir });
  assert.match(r.issues.join('|'), /报告文件已不存在/);
});

test('工具入口 verify 输出 historyOk 与 issues', async () => {
  const tools = [];
  const dataDir = tmp('rg-data-');
  await apply({ tools: { register: (t) => tools.push(t) } }, { dataDir });
  const proj = tmp('rg-proj-');
  writeFileSync(path.join(proj, 'a.js'), '1\n');
  const report = writeReport(proj, '## BUG\n- 无\n结论: converged\n');
  process.chdir(proj);
  await tools[0].execute({ op: 'baseline', task: 'iv', files: ['a.js'] });
  const added = await tools[0].execute({ op: 'add', task: 'iv', reviewer: 'x/y', reportPath: report, bugs: 0, concerns: 0, verdict: 'converged' });
  assert.equal(added.ok, true, added.error);

  const res = await tools[0].execute({ op: 'verify', task: 'iv' });
  assert.equal(res.ok, true);
  assert.equal(res.checked, 1);
  assert.equal(res.historyOk, true);
  assert.deepEqual(res.issues, []);
});

// ---------------- P2-14：发布面 ----------------

test('发布面：engines.node 与 files 覆盖入口文件', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.engines.node, '>=18');
  assert.match(pkg.engines.dsh, />=0\.2\.2-rc\.5 <0\.4\.0/);
  assert.equal(pkg.scripts.test, 'node --test');
  assert.equal(pkg.exports['.'], './index.js');
  for (const f of ['index.js', 'engine.mjs', 'cordis.patch.yml', 'docs', 'locale/*.json']) {
    assert.ok(pkg.files.includes(f), `files 应包含 ${f}`);
  }
});

// ---------------- 风险收尾：verify 证据重放 / ReDoS 防护 / 尾部快读 ----------------

test('verify 用入账 root 重放证据，指针失效时报出', () => {
  const dataDir = tmp('rg-data-');
  const reportDir = tmp('rg-report-');
  const rootDir = tmp('rg-root-');
  const src = path.join(rootDir, 'src');
  mkdirSync(src, { recursive: true });
  const code = path.join(src, 'a.js');
  writeFileSync(code, 'a\nb\nc\n');
  const report = writeReport(reportDir, '## BUG\n- 问题 — src/a.js:3\n结论: not-converged\n');

  const entry = add({ task: 'replay', reviewer: 'x/y', reportPath: report, bugs: 1, concerns: 0, verdict: 'not-converged', dataDir, root: rootDir });
  assert.equal(entry.root, rootDir);

  let r = verifyHistory({ dataDir });
  assert.equal(r.ok, true, JSON.stringify(r.issues));
  assert.equal(r.entries[0].evidenceOk, true);

  writeFileSync(code, 'a\n');
  r = verifyHistory({ dataDir });
  assert.equal(r.entries[0].evidenceOk, false);
  assert.match(r.issues.join('|'), /证据失效 — 行号越界/);

  rmSync(code);
  r = verifyHistory({ dataDir });
  assert.match(r.issues.join('|'), /证据失效 — 引用的文件不存在/);
});

test('riskPaths 拒绝嵌套量词、超长与超量，正常模式仍可用', () => {
  assert.throws(() => classify({ files: ['a.js'], riskPaths: ['(a+)+$'] }), { code: 'E_INPUT' });
  assert.throws(() => classify({ files: ['a.js'], riskPaths: ['(a*)*'] }), { code: 'E_INPUT' });
  assert.throws(() => classify({ files: ['a.js'], riskPaths: ['x'.repeat(201)] }), /过长/);
  assert.throws(() => classify({ files: ['a.js'], riskPaths: Array.from({ length: 51 }, (_, i) => `p${i}`) }), /最多 50/);

  const ok = classify({ files: ['a/x.js'], riskPaths: ['(?:a|b)/'] });
  assert.deepEqual(ok.riskHits, ['a/x.js']);
  assert.equal(ok.tier, 'T2');
});

test('list exact=false 只倒读尾部，多字节跨块不出错', () => {
  const dataDir = tmp('rg-data-');
  mkdirSync(dataDir, { recursive: true });
  const ledger = path.join(dataDir, 'reviews.jsonl');
  const lines = [];
  for (let i = 0; i < 2000; i += 1) {
    lines.push(JSON.stringify({ at: new Date().toISOString(), task: `任务-${i}`, reviewer: 'x', verdict: 'converged', pad: '汉'.repeat(20) }));
  }
  writeFileSync(ledger, lines.join('\n') + '\n');

  const tail = list({ dataDir, limit: 3, exact: false });
  assert.equal(tail.total, null);
  assert.equal(tail.badLines, null);
  assert.equal(tail.partial, true);
  assert.deepEqual(tail.entries.map((e) => e.task), ['任务-1997', '任务-1998', '任务-1999']);

  const filtered = list({ dataDir, limit: 2, exact: false, task: '任务-1999' });
  assert.equal(filtered.entries.length, 1);
  assert.equal(filtered.entries[0].task, '任务-1999');

  const exact = list({ dataDir, limit: 3 });
  assert.equal(exact.total, 2000);
  assert.deepEqual(exact.entries.map((e) => e.task), ['任务-1997', '任务-1998', '任务-1999']);
});

test('工具入口透出 list 的 partial 与 total:null', async () => {
  const tools = [];
  const dataDir = tmp('rg-data-');
  await apply({ tools: { register: (t) => tools.push(t) } }, { dataDir });
  const proj = tmp('rg-proj-');
  const report = writeReport(proj, '## BUG\n- 无\n结论: converged\n');
  await tools[0].execute({ op: 'add', task: 'tail', reviewer: 'x/y', reportPath: report, bugs: 0, concerns: 0, verdict: 'converged' });

  const res = await tools[0].execute({ op: 'list', limit: 1, exact: false });
  assert.equal(res.ok, true);
  assert.equal(res.total, null);
  assert.equal(res.partial, false);
  assert.equal(res.entries.length, 1);
});
