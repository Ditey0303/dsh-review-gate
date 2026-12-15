/**
 * 回归测试：P0-1（基线/报告路径绝对化、schemaVersion）与 P0-4（锁忙等与陈旧锁接管）。
 * 全部写到临时目录，不碰 ~/.dsh/review-gate。
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync,
  rmSync, utimesSync, symlinkSync, unlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  baseline, drift, add, list, acquireLock, hashFile, __test,
} from '../engine.mjs';
import { apply } from '../index.js';

const { processStartMs, verifyEvidence, MAX_EVIDENCE_BYTES } = __test;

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

test('悬空符号链接形式的锁文件不会忙等，按超时退出', { timeout: 10000 }, () => {
  const dir = tmp('rg-lock-');
  const target = path.join(dir, 'ledger');
  const lockPath = `${target}.lock`;
  symlinkSync('missing-target', lockPath);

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
