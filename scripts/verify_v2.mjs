import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
if (!fs.existsSync(new URL('../dist-electron/electron/scanners/index.js', import.meta.url))) {
  console.error('未找到编译产物 dist-electron，请先运行: npm run build');
  process.exit(1);
}
const { scanAllAgents } = require('../dist-electron/electron/scanners/index.js');
const { getProcessSnapshot } = require('../dist-electron/electron/services/processMonitor.js');
const {
  isForbiddenDeletePath,
  moveToQuarantine,
  listQuarantineBatches,
  restoreQuarantineItem,
  purgeQuarantine,
  setRuntimeAllowedSourceRoots,
} = require('../dist-electron/electron/services/safeFsExecutor.js');
const { loadConfig, setAiConfig } = require('../dist-electron/electron/services/configStore.js');
const {
  analyzePurposeLocal,
  buildRedactedPromptForExternalAi,
} = require('../dist-electron/electron/services/purposeAnalyzer.js');
const { redactSensitiveText } = require('../dist-electron/electron/services/aiSummaryService.js');
const { humanizeFileNameForCard } = require('../dist-electron/electron/scanners/fsUtils.js');

async function runSuiteA() {
  console.log('\n=== Suite A (v2.0): Real Read-Only Scan, Zero Jargon & Full Accounting ===');
  const [scan, proc] = await Promise.all([scanAllAgents(), getProcessSnapshot()]);

  if (scan.agents.dsh.exists) {
    assert.ok(scan.agents.dsh.meta.sessionFilesParsed >= 0, 'DSH sessionFilesParsed >= 0');
    assert.ok(scan.agents.dsh.meta.sessionFolderCount >= 0, 'DSH sessionFolderCount >= 0');
  } else {
    console.log('[SKIP] DSH root not installed on this machine');
  }
  if (!scan.agents.antigravity.exists) {
    console.log('[SKIP] Antigravity root not installed on this machine');
  }
  if (!scan.agents.codex.exists) {
    console.log('[SKIP] Codex root not installed on this machine');
  }
  assert.ok(!proc.error, `Process snapshot error: ${proc.error}`);

  // Strict single-source invariant: every item marked quarantinable by scanners MUST pass executor guard
  const blockedQuarantinable = scan.items.filter(
    (i) =>
      (i.riskLevel === 'low' || i.riskLevel === 'medium') &&
      i.deleteChannel === 'quarantine' &&
      isForbiddenDeletePath(i.path),
  );
  assert.equal(
    blockedQuarantinable.length,
    0,
    `Found ${blockedQuarantinable.length} quarantinable items blocked by executor: ${blockedQuarantinable.map((x) => x.path).join(', ')}`,
  );

  // Strict global ID uniqueness check (prevents multi-select / highlight collisions)
  const idSet = new Set(scan.items.map((i) => i.id));
  assert.equal(idSet.size, scan.items.length, `Duplicate ScanItem IDs detected: ${scan.items.length - idSet.size}`);

  // Zero occurrences of jargon "孤儿" & valid 5-level importance on every item
  for (const item of scan.items) {
    assert.ok([1, 2, 3, 4, 5].includes(item.importance), `Invalid importance on ${item.id}: ${item.importance}`);
    for (const field of [
      item.whatIsIt,
      item.consequence,
      item.reversibility,
      item.groupTitle,
    ]) {
      assert.ok(field && field.length > 0, `Item ${item.id} missing plain-Chinese field`);
      assert.equal(field.includes('孤儿'), false, `Found forbidden jargon in ${item.id}: ${field}`);
    }
    assert.equal(
      /[0-9a-f]{8}-[0-9a-f]{4}-|[0-9a-f]{12,}/i.test(item.name),
      false,
      `Found raw UUID or long hex hash in card title ${item.id}: ${item.name}`,
    );
  }

  // Verify full-ecosystem directories are present (dynamic based on user config.json)
  const cfg = await loadConfig();
  assert.ok(scan.items.some((i) => i.id === 'dsh-lock-dir-dsh-runtimes'), 'DSH runtimes accounted');
  assert.ok(scan.items.some((i) => i.id === 'cdx-lock-plugins'), 'Codex plugins accounted');
  assert.ok(scan.items.some((i) => i.id === 'cdx-lock-tmp'), 'Codex .tmp accounted');
  for (const cw of cfg.customWorkspaces ?? []) {
    if (!fs.existsSync(cw.path)) continue;
    let hasEntries = true;
    try {
      hasEntries = fs.readdirSync(cw.path).length > 0;
    } catch {
      continue;
    }
    if (!hasEntries) continue;
    const norm = cw.path.toLowerCase();
    assert.ok(
      scan.items.some((i) => i.path.toLowerCase().startsWith(norm)),
      `Configured custom workspace accounted: ${cw.path}`,
    );
  }

  console.log(
    JSON.stringify(
      {
        durationMs: scan.durationMs,
        totalGB: +(scan.totalBytes / 1073741824).toFixed(2),
        lowRiskMB: +(scan.totalLowRiskBytes / 1048576).toFixed(1),
        dshTotalMB: +(scan.agents.dsh.totalBytes / 1048576).toFixed(1),
        agyTotalMB: +(scan.agents.antigravity.totalBytes / 1048576).toFixed(1),
        codexTotalMB: +(scan.agents.codex.totalBytes / 1048576).toFixed(1),
        sharedTotalMB: +(scan.agents.shared.totalBytes / 1048576).toFixed(1),
        itemCount: scan.items.length,
        procTotalMB: +(proc.totalMemoryBytes / 1048576).toFixed(1),
      },
      null,
      2,
    ),
  );
  console.log('[PASS] Suite A (v2.0)');
}

async function runSuiteB() {
  console.log('\n=== Suite B: Isolated Temp Quarantine / Restore / Guard Tests ===');
  const tempRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'agent-manager-v2-verify-'));
  try {
    const fakeSrc = path.join(tempRoot, 'fake-source');
    const fakeQuarantine = path.join(tempRoot, 'fake-quarantine');
    const fakeAudit = path.join(tempRoot, 'audit.jsonl');
    await fs.promises.mkdir(fakeSrc, { recursive: true });

    const file1 = path.join(fakeSrc, 'sample1.bin');
    const file2 = path.join(fakeSrc, 'sample2.bin');
    const data1 = Buffer.from('v2-quarantine-1-' + 'A'.repeat(1024));
    const data2 = Buffer.from('v2-quarantine-2-' + 'B'.repeat(2048));
    await fs.promises.writeFile(file1, data1);
    await fs.promises.writeFile(file2, data2);

    const opts = {
      quarantineRoot: fakeQuarantine,
      auditLogPath: fakeAudit,
      allowedSourceRoots: [fakeSrc],
    };

    const moveRes = await moveToQuarantine(
      [
        { id: 't1', agent: 'dsh', name: 'sample1.bin', path: file1, riskLevel: 'low', deleteChannel: 'quarantine', evidence: 'test 1' },
        { id: 't2', agent: 'dsh', name: 'sample2.bin', path: file2, riskLevel: 'low', deleteChannel: 'quarantine', evidence: 'test 2' },
      ],
      opts,
    );
    assert.equal(moveRes.ok, true);
    assert.equal(moveRes.movedCount, 2);

    const listed = await listQuarantineBatches(opts);
    const [rec1, rec2] = listed.batches[0].items;

    const restore1 = await restoreQuarantineItem(rec1.batchId, rec1.itemId, false, opts);
    assert.equal(restore1.ok, true);
    assert.deepEqual(await fs.promises.readFile(file1), data1);

    await fs.promises.writeFile(file2, Buffer.from('conflict'));
    const conflictRes = await restoreQuarantineItem(rec2.batchId, rec2.itemId, false, opts);
    assert.equal(conflictRes.conflict, true);

    const overwriteRes = await restoreQuarantineItem(rec2.batchId, rec2.itemId, true, opts);
    assert.equal(overwriteRes.ok, true);
    assert.deepEqual(await fs.promises.readFile(file2), data2);

    const purgeRes = await purgeQuarantine(rec1.batchId, undefined, opts);
    assert.equal(purgeRes.ok, true);

    // 4a) 需确认的历史对话目录移入隔离区 → 校验 → 一键原位还原 → 彻底清理
    const sessionDir = path.join(fakeSrc, 'fake-session-dir');
    await fs.promises.mkdir(sessionDir, { recursive: true });
    await fs.promises.writeFile(path.join(sessionDir, 'log.jsonl'), '{"msg":"hello"}\n');
    const dirMoveRes = await moveToQuarantine(
      [{ id: 'td1', agent: 'dsh', name: '模拟历史对话目录', path: sessionDir, riskLevel: 'medium', deleteChannel: 'dsh_session_tx', evidence: 'dir test' }],
      opts,
    );
    assert.equal(dirMoveRes.ok, true, 'Medium session dir move should succeed');
    assert.equal(fs.existsSync(sessionDir), false, 'Source session dir should be removed after move');
    const dirListed = await listQuarantineBatches(opts);
    const dirRec = dirListed.batches.find((b) => b.batchId === dirMoveRes.batchId).items[0];
    assert.equal(dirRec.isDir, true, 'Manifest must mark directory item with isDir=true');
    const dirRestoreRes = await restoreQuarantineItem(dirRec.batchId, dirRec.itemId, false, opts);
    assert.equal(dirRestoreRes.ok, true, 'Session dir restore should succeed');
    assert.equal(
      await fs.promises.readFile(path.join(sessionDir, 'log.jsonl'), 'utf8'),
      '{"msg":"hello"}\n',
      'Restored session dir content must match',
    );
    const dirPurgeRes = await purgeQuarantine(dirRec.batchId, undefined, opts);
    assert.equal(dirPurgeRes.ok, true);

    // 4b) Tampered manifest restore guard test
    const file3 = path.join(fakeSrc, 'tamper.bin');
    await fs.promises.writeFile(file3, Buffer.from('tamper-test-data'));
    const tamperMove = await moveToQuarantine(
      [{ id: 't3', agent: 'dsh', name: 'tamper.bin', path: file3, riskLevel: 'low', deleteChannel: 'quarantine', evidence: 'test 3' }],
      opts,
    );
    assert.equal(tamperMove.ok, true);
    const tamperManifestPath = path.join(fakeQuarantine, tamperMove.batchId, 'manifest.json');
    const tamperManifest = JSON.parse(await fs.promises.readFile(tamperManifestPath, 'utf8'));
    tamperManifest.items[0].origPath = 'C:\\Windows\\agent_manager_should_never_write.txt';
    await fs.promises.writeFile(tamperManifestPath, JSON.stringify(tamperManifest, null, 2));
    const tamperRestore = await restoreQuarantineItem(
      tamperMove.batchId,
      tamperManifest.items[0].itemId,
      true,
      opts,
    );
    assert.equal(tamperRestore.ok, false, 'Tampered manifest origPath MUST be blocked');
    assert.equal(
      fs.existsSync('C:\\Windows\\agent_manager_should_never_write.txt'),
      false,
      'Tampered target MUST NOT be created',
    );

    // 4c) Tampered payloadRelPath escape guard test
    const origPayloadRel = tamperManifest.items[0].payloadRelPath;
    tamperManifest.items[0].origPath = file3;
    tamperManifest.items[0].payloadRelPath = '..\\..\\outside.txt';
    await fs.promises.writeFile(tamperManifestPath, JSON.stringify(tamperManifest, null, 2));
    const tamperPayloadRestore = await restoreQuarantineItem(
      tamperMove.batchId,
      tamperManifest.items[0].itemId,
      true,
      opts,
    );
    assert.equal(tamperPayloadRestore.ok, false, 'Tampered payloadRelPath MUST be blocked');
    tamperManifest.items[0].payloadRelPath = origPayloadRel;
    await fs.promises.writeFile(tamperManifestPath, JSON.stringify(tamperManifest, null, 2));

    const home = os.homedir();
    for (const p of [
      'C:\\',
      path.join(home, '.dsh', 'workspace.json'),
      path.join(home, '.dsh', '.credentials.yaml'),
      path.join(home, '.gemini', 'antigravity', 'conversations', 'test.db'),
      path.join(home, '.codex', '.tmp', 'plugins', 'x'),
      'D:\\Work\\Knowledge\\INDEX.md',
      'D:\\Work\\Workspace\\SampleProject\\交付物\\test.md',
      'D:\\Tools\\SampleToolchain\\nodejs\\node.exe',
      'D:\\Apps\\DSH\\DSH.exe',
    ]) {
      assert.equal(isForbiddenDeletePath(p), true, `Must block: ${p}`);
    }

    // Cross-origin baseUrl change must NOT carry over saved API key
    const tmpCfgPath = path.join(tempRoot, 'ai-origin-test.json');
    await setAiConfig(
      {
        enabled: true,
        provider: 'custom',
        baseUrl: 'https://api.deepseek.com/v1',
        apiKey: 'sk-test-origin-1234567890',
        model: 'deepseek-chat',
      },
      tmpCfgPath,
    );
    const sameOriginCfg = await setAiConfig(
      {
        enabled: true,
        provider: 'custom',
        baseUrl: 'https://api.deepseek.com/v1/extra',
        apiKey: '',
        hasApiKey: true,
        model: 'deepseek-chat',
      },
      tmpCfgPath,
    );
    assert.equal(sameOriginCfg.ai?.apiKey, 'sk-test-origin-1234567890', 'Same origin should keep saved key');

    const crossOriginCfg = await setAiConfig(
      {
        enabled: true,
        provider: 'custom',
        baseUrl: 'https://other.example/v1',
        apiKey: '',
        hasApiKey: true,
        model: 'deepseek-chat',
      },
      tmpCfgPath,
    );
    assert.equal(crossOriginCfg.ai?.apiKey, '', 'Cross origin must clear saved key');

    // Regression: restoring a file from a runtime-allowed root must still succeed after clearing runtime roots (app restart/rescan)
    const dynDir = path.join(tempRoot, 'auto-discovered-ws');
    await fs.promises.mkdir(dynDir, { recursive: true });
    const dynFile = path.join(dynDir, 'temp-backup.bak');
    const dynPayload = Buffer.from('runtime-root-restore-regression-check');
    await fs.promises.writeFile(dynFile, dynPayload);
    setRuntimeAllowedSourceRoots([dynDir]);
    const dynMove = await moveToQuarantine(
      [
        {
          id: 'dyn-1',
          agent: 'dsh',
          name: 'temp-backup.bak',
          category: '工作区备份',
          path: dynFile,
          riskLevel: 'low',
          deleteChannel: 'quarantine',
          evidence: 'regression test',
        },
      ],
      { quarantineRoot: fakeQuarantine, auditLogPath: fakeAudit },
    );
    assert.equal(dynMove.ok, true, 'Move from runtime-allowed root should succeed');
    assert.equal(fs.existsSync(dynFile), false, 'Source file should be moved');
    // Simulate app restart or rescan clearing runtime roots
    setRuntimeAllowedSourceRoots([]);
    const dynList = await listQuarantineBatches({ quarantineRoot: fakeQuarantine, auditLogPath: fakeAudit });
    const dynBatch = dynList.batches.find((b) => b.batchId === dynMove.batchId);
    assert.ok(dynBatch && dynBatch.items.length === 1, 'Dynamic batch should exist');
    const dynRestore = await restoreQuarantineItem(
      dynBatch.batchId,
      dynBatch.items[0].itemId,
      false,
      { quarantineRoot: fakeQuarantine, auditLogPath: fakeAudit },
    );
    assert.equal(dynRestore.ok, true, `Restore after clearing runtime roots must succeed: ${dynRestore.message}`);
    assert.deepEqual(await fs.promises.readFile(dynFile), dynPayload, 'Restored bytes must match');

    console.log('[PASS] Suite B');
  } finally {
    await fs.promises.rm(tempRoot, { recursive: true, force: true });
  }
}

async function runSuiteC() {
  console.log('\n=== Suite C: Local Purpose Analyzer & Redaction Tests ===');
  const tempRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'agent-manager-purpose-test-'));
  try {
    const tmpDir = path.join(tempRoot, '中间产物');
    await fs.promises.mkdir(tmpDir, { recursive: true });

    const audioNpy = path.join(tmpDir, 'audio_16k.npy');
    await fs.promises.writeFile(audioNpy, Buffer.alloc(4096));
    const resAudio = await analyzePurposeLocal(
      {
        id: 'c1',
        agent: 'antigravity',
        kind: 'cache',
        name: 'audio_16k.npy',
        origin: '中间产物',
        path: audioNpy,
        sizeBytes: 4096,
        mtimeMs: Date.now(),
        riskLevel: 'low',
        whatIsIt: '过程文件',
        consequence: '不影响成品',
      },
      { allowedRoots: [tempRoot] },
    );
    assert.equal(resAudio.verdict, 'safe', 'audio_16k.npy in 中间产物 should be safe');
    assert.ok(resAudio.headline.includes('音频') || resAudio.headline.includes('语音'), resAudio.headline);

    const pdfJson = path.join(tmpDir, 'pdf21_dataurl.json');
    await fs.promises.writeFile(pdfJson, '{"data":"data:image/png;base64,AAA"}');
    const resPdf = await analyzePurposeLocal(
      {
        id: 'c2',
        agent: 'dsh',
        kind: 'cache',
        name: 'pdf21_dataurl.json',
        origin: '中间产物',
        path: pdfJson,
        sizeBytes: 40,
        mtimeMs: Date.now(),
        riskLevel: 'low',
        whatIsIt: '过程文件',
        consequence: '不影响成品',
      },
      { allowedRoots: [tempRoot] },
    );
    assert.equal(resPdf.verdict, 'safe', 'pdf21_dataurl.json should be safe');
    assert.ok(resPdf.headline.includes('Base64'), resPdf.headline);

    const stlFile = path.join(tempRoot, 'Wheel.stl');
    await fs.promises.writeFile(stlFile, Buffer.alloc(2048));
    const resStl = await analyzePurposeLocal(
      {
        id: 'c3',
        agent: 'antigravity',
        kind: 'other',
        name: 'Wheel.stl',
        origin: '工作区',
        path: stlFile,
        sizeBytes: 2048,
        mtimeMs: Date.now(),
        riskLevel: 'medium',
        whatIsIt: '项目文件',
        consequence: '可能丢失模型',
      },
      { allowedRoots: [tempRoot] },
    );
    assert.equal(resStl.verdict, 'keep', 'Wheel.stl outside temp should be keep');
    assert.ok(resStl.headline.includes('3D') || resStl.headline.includes('CAD'), resStl.headline);

    const mdFile = path.join(tempRoot, 'notes.md');
    await fs.promises.writeFile(mdFile, '# 期末复习提纲\n正文内容');
    const resMd = await analyzePurposeLocal(
      {
        id: 'c4',
        agent: 'shared',
        kind: 'other',
        name: 'notes.md',
        origin: '工作区',
        path: mdFile,
        sizeBytes: 64,
        mtimeMs: Date.now(),
        riskLevel: 'medium',
        whatIsIt: '文档',
        consequence: '可能丢失笔记',
      },
      { allowedRoots: [tempRoot] },
    );
    assert.ok(resMd.headline.includes('期末复习提纲'), resMd.headline);

    const credFile = path.join(tempRoot, '.credentials.yaml');
    await fs.promises.writeFile(credFile, 'api_key: sk-1234567890abcdef123456');
    const resCred = await analyzePurposeLocal(
      {
        id: 'c5',
        agent: 'dsh',
        kind: 'protected',
        name: '.credentials.yaml',
        origin: '系统',
        path: credFile,
        sizeBytes: 64,
        mtimeMs: Date.now(),
        riskLevel: 'forbidden',
        cardBadge: '密钥凭据',
        whatIsIt: '凭据文件',
        consequence: '登录失效',
      },
      { allowedRoots: [tempRoot] },
    );
    assert.equal(resCred.verdict, 'keep');
    assert.ok(resCred.signals.includes('未读内容'), 'Sensitive file must not be read');

    const redacted = redactSensitiveText(
      'key=sk-1234567890abcdef1234 Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abcdef api_key="mysecretvalue123"',
    );
    assert.equal(redacted.includes('sk-1234567890abcdef1234'), false, 'sk key must be redacted');
    assert.equal(redacted.includes('eyJhbGciOiJIUzI1NiJ9'), false, 'Bearer token must be redacted');
    assert.equal(redacted.includes('mysecretvalue123'), false, 'api_key must be redacted');

    // 人话命名净化器单元测试
    const hSession = humanizeFileNameForCard('session-0b279e15-4546-49aa-b402-fc92fd5291c0.json', Date.now());
    assert.equal(/[0-9a-f]{8}-[0-9a-f]{4}-/i.test(hSession), false, `UUID leaked: ${hSession}`);
    assert.ok(hSession.includes('对话'), `Expected 对话 in ${hSession}`);

    assert.equal(
      humanizeFileNameForCard('index.js.bak_20261129.bak-copy'),
      'index.js 历史副本 (11-29)',
    );
    assert.equal(
      humanizeFileNameForCard('AGENTS.md.bak-20261225-init-workspace-agents-md.bak-copy'),
      'AGENTS.md 历史副本 (12-25)',
    );

    const hImg = humanizeFileNameForCard('a1b2c3d4e5f60718293a4b5c.png', Date.now());
    assert.equal(/[0-9a-f]{12,}/i.test(hImg), false, `Hex hash leaked: ${hImg}`);
    assert.ok(hImg.includes('图片'), `Expected 图片 in ${hImg}`);

    // 回归断言：无扩展名 64 位 SHA-256 图片残留不能漏出哈希乱码
    const hashImgPath = path.join(tempRoot, 'a8fa78b4f8ed226bb890f1ec25b54a2f8902949fece4277b85467890abcdef12');
    await fs.promises.writeFile(hashImgPath, Buffer.alloc(1024));
    const resHashImg = await analyzePurposeLocal(
      {
        id: 'c6',
        agent: 'dsh',
        kind: 'image',
        name: '12-02 附图残留 #47',
        origin: '已删 DSH 对话留下的副本',
        path: hashImgPath,
        sizeBytes: 1024,
        mtimeMs: Date.now(),
        riskLevel: 'low',
        category: '已删对话残留',
        whatIsIt: '已删对话图片',
        consequence: '无影响',
      },
      { allowedRoots: [tempRoot] },
    );
    assert.equal(resHashImg.verdict, 'safe', 'Unreferenced hash image should be safe');
    assert.ok(resHashImg.headline.includes('已删对话'), resHashImg.headline);
    assert.equal(/[0-9a-f]{12,}/i.test(resHashImg.headline), false, `Hash leaked in headline: ${resHashImg.headline}`);

    // 回归断言：一键复制脱敏提问模板（不泄露盘符/密钥，敏感文件硬拒绝）
    const secretScript = path.join(tempRoot, 'demo_helper.py');
    await fs.promises.writeFile(secretScript, '# 测试脚本\napi_key="sk-1234567890abcdef123456"\n');
    const shareOk = await buildRedactedPromptForExternalAi(
      {
        id: 'c7',
        agent: 'antigravity',
        kind: 'other',
        name: 'demo_helper.py',
        origin: '工作区',
        path: secretScript,
        sizeBytes: 64,
        mtimeMs: Date.now(),
        riskLevel: 'medium',
        whatIsIt: '脚本',
        consequence: '请确认',
      },
      { allowedRoots: [tempRoot] },
    );
    assert.equal(shareOk.ok, true);
    assert.equal(shareOk.prompt.includes('sk-1234567890abcdef123456'), false, 'Share prompt must redact sk key');
    assert.equal(/[A-Za-z]:\\/.test(shareOk.prompt), false, 'Share prompt must not leak drive root');

    const shareBlocked = await buildRedactedPromptForExternalAi(
      {
        id: 'c8',
        agent: 'dsh',
        kind: 'protected',
        name: '.credentials.yaml',
        origin: '系统',
        path: credFile,
        sizeBytes: 64,
        mtimeMs: Date.now(),
        riskLevel: 'forbidden',
        cardBadge: '密钥凭据',
        whatIsIt: '凭据文件',
        consequence: '登录失效',
      },
      { allowedRoots: [tempRoot] },
    );
    assert.equal(shareBlocked.ok, false, 'Sensitive file must be refused for share prompt');

    console.log('[PASS] Suite C');
  } finally {
    await fs.promises.rm(tempRoot, { recursive: true, force: true });
  }
}

async function main() {
  await runSuiteA();
  await runSuiteB();
  await runSuiteC();
  console.log('\n[ALL_V2_VERIFY_PASSED]');
}

main().catch((err) => {
  console.error('[VERIFY_FAILED]', err);
  process.exit(1);
});
