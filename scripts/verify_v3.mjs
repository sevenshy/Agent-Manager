import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
if (!fs.existsSync(new URL('../dist-electron/electron/services/networkAuditor.js', import.meta.url))) {
  console.error('未找到编译产物 dist-electron，请先运行: npm run build');
  process.exit(1);
}
const {
  maskIpAddress,
  redactIpsInText,
  isPeakHour,
  runNetworkAudit,
  buildNetworkAuditMarkdown,
  loadNetworkAuditHistory,
  saveNetworkAuditRecord,
} = require('../dist-electron/electron/services/networkAuditor.js');
const { runAssetHealthAudit } = require('../dist-electron/electron/services/assetHealthAuditor.js');
const { fetchAiModels } = require('../dist-electron/electron/services/aiSummaryService.js');

async function startMockServer(handler) {
  const server = http.createServer(handler);
  server.keepAliveTimeout = 60000;
  server.headersTimeout = 65000;
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return { server, port: addr.port, url: `http://127.0.0.1:${addr.port}` };
}

async function runModuleATests() {
  console.log('\n=== Suite A (v3.0): Module A Network Stability Auditor ===');

  // 1) IP masking unit checks
  assert.equal(maskIpAddress('198.51.100.88'), '198.51.*.*');
  assert.equal(maskIpAddress('::ffff:198.51.100.88'), '198.51.*.*');
  assert.equal(maskIpAddress('2001:0db8:85a3:0000:0000:8a2e:0370:7334'), '2001:0db8:****');
  assert.equal(maskIpAddress('2001:db8::1'), '2001:db8:****');

  const redactedText = redactIpsInText('exit=198.51.100.88 v6=2001:0db8:85a3::1 local=127.0.0.1 base=223.5.5.5');
  assert.equal(redactedText.includes('198.51.100.88'), false, 'IPv4 must be redacted');
  assert.equal(redactedText.includes('2001:0db8:85a3::1'), false, 'IPv6 must be redacted');
  assert.equal(redactedText.includes('198.51.*.*'), true);
  assert.equal(redactedText.includes('2001:0db8:****'), true);
  assert.equal(redactedText.includes('127.0.0.1'), true, 'Loopback should remain readable');

  // 2) Peak hour detection (20:00-22:59:59)
  assert.equal(isPeakHour(new Date(2026, 11, 29, 19, 59, 0).getTime()), false);
  assert.equal(isPeakHour(new Date(2026, 11, 29, 20, 0, 0).getTime()), true);
  assert.equal(isPeakHour(new Date(2026, 11, 29, 21, 30, 0).getTime()), true);
  assert.equal(isPeakHour(new Date(2026, 11, 29, 22, 59, 59).getTime()), true);
  assert.equal(isPeakHour(new Date(2026, 11, 29, 23, 0, 0).getTime()), false);

  const tempDataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'am-v3-net-'));
  let mockConnCount = 0;
  let hbIdx = 0;
  let mode = 'good'; // 'good' | 'fail_burst' | 'graceful_close' | 'tls_drop' | 'slow'

  const { server, port, url } = await startMockServer((req, res) => {
    if (req.url === '/trace') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ip=198.51.100.88\nloc=JP\ncolo=NRT\n');
      return;
    }
    if (req.url === '/geo') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ip: '198.51.100.88',
          country_code: 'JP',
          city: 'Tokyo',
          org: 'AS12345 ExampleNet',
        }),
      );
      return;
    }
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [
            { id: 'minimax-m2.5', name: 'MiniMax M2.5' },
            { id: 'glm-5', name: 'GLM-5' },
          ],
        }),
      );
      return;
    }
    if (req.url === '/v6trace') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ip=2001:0db8:85a3:0000:0000:8a2e:0370:7334\nloc=JP\ncolo=NRT\n');
      return;
    }
    if (req.url === '/bigheader') {
      res.writeHead(200, {
        'Content-Type': 'text/plain',
        'X-Large-CSP': 'a'.repeat(28672),
        'Content-Length': '2',
      });
      res.end(req.method === 'HEAD' ? undefined : 'ok');
      return;
    }
    if (req.url === '/download') {
      const payload = Buffer.alloc(256 * 1024, 0x61);
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(payload.length),
      });
      res.end(payload);
      return;
    }
    if (req.url === '/target') {
      if (mode === 'slow') {
        setTimeout(() => {
          res.writeHead(200);
          res.end('ok');
        }, 1500);
        return;
      }
      if (mode === 'rate_limit' && req.method === 'HEAD') {
        res.writeHead(429, { 'Content-Type': 'text/plain', 'Content-Length': '0' });
        res.end();
        return;
      }
      if (mode === 'fail_burst' && req.method === 'HEAD') {
        res.writeHead(500);
        res.end();
        return;
      }
      if (req.method === 'HEAD') {
        hbIdx += 1;
        if (mode === 'graceful_close' && hbIdx === 5) {
          res.socket.end('HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
          return;
        }
        if (mode === 'tls_drop' && hbIdx === 5) {
          req.socket.destroy();
          return;
        }
      }
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': '2' });
      res.end('ok');
      return;
    }
    if (req.url === '/robots.txt') {
      hbIdx += 1;
      if (mode === 'graceful_close' && hbIdx === 2) {
        res.socket.end('HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      if (mode === 'tls_drop' && hbIdx === 2) {
        req.socket.destroy();
        return;
      }
      res.writeHead(200, { Connection: 'keep-alive', 'Content-Length': '0' });
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.on('connection', () => {
    mockConnCount += 1;
  });

  try {
    // 3) Good run with connection reuse & maskIpInUi=false (must still mask in persisted history & markdown!)
    mode = 'good';
    hbIdx = 0;
    const beforeConns = mockConnCount;
    const goodRes = await runNetworkAudit(
      {
        targetPreset: 'custom',
        customUrl: `${url}/target`,
        customHostPort: `127.0.0.1:${port}`,
        expectedRegion: 'JP',
        intensity: 'quick',
        nodeLabel: '测试JP节点',
        proxyMode: 'direct',
        burstCount: 5,
        timeoutMs: 2000,
        keepAliveSeconds: 1,
        heartbeatIntervalMs: 250,
        greenLatencyMs: 350,
        yellowFailRatePct: 10,
        yellowTlsDrops: 1,
        enableLocalBaseline: true,
        maskIpInUi: false,
      },
      {
        _testHooks: {
          dataDir: tempDataDir,
          skipSystemProbe: true,
          traceUrl: `${url}/trace`,
          geoUrls: [`${url}/geo`],
          baselineHost: '127.0.0.1',
          baselinePort: port,
          baselineCount: 3,
          keepAliveUsePlainHttp: true,
        },
      },
    );

    assert.equal(goodRes.overallGrade, 'good', `Expected good grade, got ${goodRes.overallGrade}: ${goodRes.advices.join('; ')}`);
    assert.equal(goodRes.exitIp.maskedIp, '198.51.*.*');
    assert.equal(goodRes.exitIp.uiDisplayIp, '198.51.100.88', 'In-memory UI may show raw when maskIpInUi=false');
    assert.equal(goodRes.burstStats.successCount, 5);
    assert.equal(goodRes.burstStats.failCount, 0);
    assert.ok(goodRes.burstStats.p50Ms <= goodRes.burstStats.p95Ms);
    assert.equal(goodRes.keepAliveStats.realTlsDrops, 0);
    const rawKeepAliveCheck = {
      reused: goodRes.keepAliveStats.connectionReused,
      beats: goodRes.keepAliveStats.totalHeartbeats,
      graceful: goodRes.keepAliveStats.gracefulReconnects,
      drops: goodRes.keepAliveStats.realTlsDrops,
      samples: goodRes.keepAliveStats.samples,
    };
    assert.equal(goodRes.keepAliveStats.connectionReused, true, `Keep-alive must reuse the same socket: ${JSON.stringify(rawKeepAliveCheck)}`);
    assert.ok(mockConnCount > beforeConns);

    // Persisted history MUST strip raw IPv4/IPv6 unconditionally
    const histRaw = await fs.promises.readFile(path.join(tempDataDir, 'network-audit-history.json'), 'utf8');
    assert.equal(histRaw.includes('198.51.100.88'), false, 'Persisted history must NOT contain full IPv4');
    assert.equal(histRaw.includes('2001:0db8:85a3'), false, 'Persisted history must NOT contain full IPv6');
    assert.equal(histRaw.includes('198.51.*.*'), true);

    // Exported Markdown MUST strip raw IP unconditionally
    const md = buildNetworkAuditMarkdown(goodRes);
    assert.equal(md.includes('198.51.100.88'), false, 'Markdown report must NOT contain full IPv4');
    assert.equal(md.includes('198.51.*.*'), true);

    // 4) Graceful Connection: close should NOT be counted as realTlsDrops
    mode = 'graceful_close';
    hbIdx = 0;
    const closeRes = await runNetworkAudit(
      {
        targetPreset: 'custom',
        customUrl: `${url}/target`,
        customHostPort: `127.0.0.1:${port}`,
        expectedRegion: 'JP',
        intensity: 'quick',
        proxyMode: 'direct',
        burstCount: 3,
        timeoutMs: 2000,
        keepAliveSeconds: 1,
        heartbeatIntervalMs: 250,
        greenLatencyMs: 350,
        yellowFailRatePct: 10,
        yellowTlsDrops: 1,
        enableLocalBaseline: false,
        maskIpInUi: true,
      },
      {
        _testHooks: {
          dataDir: tempDataDir,
          skipHistoryPersist: true,
          skipSystemProbe: true,
          traceUrl: `${url}/trace`,
          geoUrls: [`${url}/geo`],
          keepAliveUsePlainHttp: true,
        },
      },
    );
    assert.equal(
      closeRes.keepAliveStats.gracefulReconnects,
      1,
      `Expected 1 graceful reconnect, got ${JSON.stringify(closeRes.keepAliveStats)}`,
    );
    assert.equal(closeRes.keepAliveStats.realTlsDrops, 0, 'Graceful close must NOT count as TLS drop');

    // 5) Real socket drop must be counted & turn yellow/red
    mode = 'tls_drop';
    hbIdx = 0;
    const dropRes = await runNetworkAudit(
      {
        targetPreset: 'custom',
        customUrl: `${url}/target`,
        customHostPort: `127.0.0.1:${port}`,
        expectedRegion: 'JP',
        intensity: 'quick',
        proxyMode: 'direct',
        burstCount: 3,
        timeoutMs: 2000,
        keepAliveSeconds: 1,
        heartbeatIntervalMs: 250,
        greenLatencyMs: 350,
        yellowFailRatePct: 10,
        yellowTlsDrops: 1,
        enableLocalBaseline: false,
        maskIpInUi: true,
      },
      {
        _testHooks: {
          dataDir: tempDataDir,
          skipHistoryPersist: true,
          skipSystemProbe: true,
          traceUrl: `${url}/trace`,
          geoUrls: [`${url}/geo`],
          keepAliveUsePlainHttp: true,
        },
      },
    );
    assert.ok(dropRes.keepAliveStats.realTlsDrops >= 1, 'Socket destroy must be counted as real TLS drop');
    assert.notEqual(dropRes.keepAliveStats.light, 'green');

    // 6) Burst failure must trigger red light
    mode = 'fail_burst';
    const failRes = await runNetworkAudit(
      {
        targetPreset: 'custom',
        customUrl: `${url}/target`,
        customHostPort: `127.0.0.1:${port}`,
        expectedRegion: 'JP',
        intensity: 'quick',
        proxyMode: 'direct',
        burstCount: 4,
        timeoutMs: 2000,
        keepAliveSeconds: 1,
        heartbeatIntervalMs: 500,
        greenLatencyMs: 350,
        yellowFailRatePct: 10,
        yellowTlsDrops: 1,
        enableLocalBaseline: false,
        maskIpInUi: true,
      },
      {
        _testHooks: {
          dataDir: tempDataDir,
          skipHistoryPersist: true,
          skipSystemProbe: true,
          traceUrl: `${url}/trace`,
          geoUrls: [`${url}/geo`],
          keepAliveUsePlainHttp: true,
        },
      },
    );
    assert.equal(failRes.burstStats.light, 'red');
    assert.equal(failRes.overallGrade, 'bad');

    // 6b) Real timeout red-light test (slow server 1500ms, timeout 300ms, no AbortController)
    mode = 'rate_limit';
    const rlRes = await runNetworkAudit(
      {
        targetPreset: 'custom',
        customUrl: `${url}/target`,
        customHostPort: `127.0.0.1:${port}`,
        expectedRegion: 'JP',
        intensity: 'quick',
        proxyMode: 'direct',
        burstCount: 3,
        timeoutMs: 2000,
        keepAliveSeconds: 1,
        heartbeatIntervalMs: 500,
        greenLatencyMs: 350,
        yellowFailRatePct: 50,
        yellowTlsDrops: 1,
        enableLocalBaseline: false,
        maskIpInUi: true,
      },
      {
        _testHooks: {
          dataDir: tempDataDir,
          skipHistoryPersist: true,
          skipSystemProbe: true,
          traceUrl: `${url}/trace`,
          geoUrls: [`${url}/geo`],
          keepAliveUsePlainHttp: true,
          downloadTestUrl: `${url}/download`,
        },
      },
    );
    assert.ok((rlRes.burstStats.rateLimitedCount ?? 0) > 0, 'HTTP 429 must be tracked as rateLimitedCount');
    assert.ok(rlRes.burstStats.failCount > 0, 'HTTP 429 must count as burst failure');
    assert.notEqual(rlRes.overallGrade, 'good', 'HTTP 429 burst must NOT get good grade');
    assert.ok(Array.isArray(rlRes.verdictReasons) && rlRes.verdictReasons.length > 0, 'verdictReasons must explain downgrade');
    assert.equal(rlRes.downloadSpeed?.ok, true, `Expected download speed test ok, got ${JSON.stringify(rlRes.downloadSpeed)}`);
    assert.ok((rlRes.downloadSpeed?.bytesReceived ?? 0) >= 256 * 1024, 'Download speed test must read full 256KB mock payload');
    assert.ok((rlRes.downloadSpeed?.speedMbps ?? 0) > 0, 'Download speed Mbps must be > 0');

    mode = 'slow';
    const timeoutRes = await runNetworkAudit(
      {
        targetPreset: 'custom',
        customUrl: `${url}/target`,
        customHostPort: `127.0.0.1:${port}`,
        expectedRegion: 'JP',
        intensity: 'quick',
        proxyMode: 'direct',
        burstCount: 2,
        timeoutMs: 300,
        keepAliveSeconds: 1,
        heartbeatIntervalMs: 500,
        greenLatencyMs: 350,
        yellowFailRatePct: 10,
        yellowTlsDrops: 1,
        enableLocalBaseline: false,
        maskIpInUi: true,
      },
      {
        _testHooks: {
          dataDir: tempDataDir,
          skipHistoryPersist: true,
          skipSystemProbe: true,
          traceUrl: `${url}/trace`,
          geoUrls: [`${url}/geo`],
          keepAliveUsePlainHttp: true,
        },
      },
    );
    assert.equal(timeoutRes.burstStats.failCount, 2, `Expected all burst requests to time out, got ${timeoutRes.burstStats.failCount}`);
    assert.equal(timeoutRes.burstStats.light, 'red', 'Timeout burst must trigger red light');
    assert.equal(timeoutRes.overallGrade, 'bad', 'Timeout burst must result in bad overall grade');

    // 6c) Oversized response header (>24KB, matching gemini.google.com ~27.5KB CSP headers)
    mode = 'good';
    const bigHeaderRes = await runNetworkAudit(
      {
        targetPreset: 'custom',
        customUrl: `${url}/bigheader`,
        customHostPort: `127.0.0.1:${port}`,
        expectedRegion: 'JP',
        intensity: 'quick',
        proxyMode: 'direct',
        burstCount: 3,
        timeoutMs: 2000,
        keepAliveSeconds: 1,
        heartbeatIntervalMs: 500,
        greenLatencyMs: 350,
        yellowFailRatePct: 10,
        yellowTlsDrops: 1,
        enableLocalBaseline: false,
        maskIpInUi: true,
      },
      {
        _testHooks: {
          dataDir: tempDataDir,
          skipHistoryPersist: true,
          skipSystemProbe: true,
          traceUrl: `${url}/trace`,
          geoUrls: [`${url}/geo`],
          keepAliveUsePlainHttp: true,
        },
      },
    );
    assert.equal(bigHeaderRes.targetCheck.items[0]?.statusCode, 200, 'Oversized header target must return 200');
    assert.equal(bigHeaderRes.burstStats.successCount, 3, 'Oversized header HEAD burst must succeed');
    assert.equal(bigHeaderRes.burstStats.failCount, 0, 'Oversized header HEAD burst must have 0 failures');
    assert.equal(bigHeaderRes.overallGrade, 'good', 'Oversized header run must be good');

    // 7) AbortController cancellation
    mode = 'slow';
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 120);
    let aborted = false;
    try {
      await runNetworkAudit(
        {
          targetPreset: 'custom',
          customUrl: `${url}/target`,
          customHostPort: `127.0.0.1:${port}`,
          expectedRegion: 'JP',
          intensity: 'quick',
          proxyMode: 'direct',
          burstCount: 5,
          timeoutMs: 5000,
          keepAliveSeconds: 5,
          heartbeatIntervalMs: 1000,
          greenLatencyMs: 350,
          yellowFailRatePct: 10,
          yellowTlsDrops: 1,
          enableLocalBaseline: false,
          maskIpInUi: true,
        },
        {
          signal: ac.signal,
          _testHooks: {
            dataDir: tempDataDir,
            skipHistoryPersist: true,
            skipSystemProbe: true,
            traceUrl: `${url}/trace`,
            geoUrls: [`${url}/geo`],
            keepAliveUsePlainHttp: true,
          },
        },
      );
    } catch (err) {
      aborted = err?.name === 'AbortError';
    }
    assert.equal(aborted, true, 'AbortController must abort running network audit');

    // 8) History capped at 20 entries
    for (let i = 0; i < 25; i++) {
      await saveNetworkAuditRecord(
        { ...goodRes, id: `hist-${i}`, startedAt: Date.now() + i },
        tempDataDir,
      );
    }
    const hist = await loadNetworkAuditHistory(tempDataDir);
    assert.equal(hist.length, 20, `History must cap at 20, got ${hist.length}`);

    // 9) fetchAiModels unit check (returns real model IDs & labels without leaking apiKey)
    const modelsRes = await fetchAiModels({
      enabled: true,
      provider: 'custom',
      baseUrl: `${url}/v1`,
      apiKey: 'sk-test-secret-123456',
      model: '',
    });
    assert.equal(modelsRes.ok, true, `fetchAiModels should succeed: ${modelsRes.message}`);
    assert.equal(modelsRes.models.length, 2);
    assert.equal(modelsRes.models[0].id, 'glm-5');
    assert.equal(JSON.stringify(modelsRes).includes('sk-test-secret-123456'), false, 'apiKey must not appear in response');

    console.log('[PASS] Suite A (v3.0 Module A)');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fs.promises.rm(tempDataDir, { recursive: true, force: true });
  }
}

async function runModuleBTests() {
  console.log('\n=== Suite B (v3.0): Module B Asset Health Auditor ===');
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'am-v3-asset-'));
  try {
    const fakeHome = path.join(root, 'home');
    const geminiCfgDir = path.join(fakeHome, '.gemini', 'config');
    const codexDir = path.join(fakeHome, '.codex');
    const codexSkillsDir = path.join(codexDir, 'skills');
    const kbDir = path.join(root, 'my-kb');
    const wsDir = path.join(root, 'my-ws');
    const sharedTargetSkill = path.join(root, 'shared-skill-src');

    await fs.promises.mkdir(geminiCfgDir, { recursive: true });
    await fs.promises.mkdir(codexSkillsDir, { recursive: true });
    await fs.promises.mkdir(kbDir, { recursive: true });
    await fs.promises.mkdir(wsDir, { recursive: true });
    await fs.promises.mkdir(sharedTargetSkill, { recursive: true });

    // Intentionally do NOT create ~/.dsh to confirm uninstalled client is skipped gracefully (zero false red!)

    // Valid linked doc + broken link + fenced example + placeholder
    const existingDoc = path.join(geminiCfgDir, 'real_doc.md');
    await fs.promises.writeFile(existingDoc, '# Real Doc\n');
    const geminiAgents = path.join(geminiCfgDir, 'AGENTS.md');
    await fs.promises.writeFile(
      geminiAgents,
      [
        '# Global Rules',
        '',
        '## Section A',
        `Valid anchored link: [ok](file:///${existingDoc.replace(/\\/g, '/')}#L1-L5)`,
        'Placeholder ignored: [tpl](<path/to/file.md>)',
        '```md',
        'Code fence ignored: [fake](C:\\nonexistent_in_fence\\demo.md)',
        '```',
        'Broken link: [oops](./missing_guide.md)',
      ].join('\n'),
    );

    // MCP config with broken script AND fake secret (must detect broken script, NEVER leak secret!)
    const fakeKey1 = 'sk-proj-FAKEKEY9876543210ABCDEF';
    const geminiMcp = path.join(geminiCfgDir, 'mcp_config.json');
    await fs.promises.writeFile(
      geminiMcp,
      JSON.stringify(
        {
          mcpServers: {
            brokenTool: {
              command: 'node',
              args: [path.join(root, 'missing_mcp_server.js')],
              env: { OPENAI_API_KEY: fakeKey1 },
            },
          },
        },
        null,
        2,
      ),
    );

    // Codex global AGENTS.md with 15-day older mtime -> cross-client drift
    const codexAgents = path.join(codexDir, 'AGENTS.md');
    await fs.promises.writeFile(codexAgents, '# Codex Rules\n\n## Only Codex\nContent\n');
    const oldTime = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000);
    await fs.promises.utimes(codexAgents, oldTime, oldTime);

    // Codex config.toml with broken script AND fake secret
    const fakeKey2 = 'sk-ant-FAKESECRET1234567890';
    await fs.promises.writeFile(
      path.join(codexDir, 'config.toml'),
      [
        '[mcp_servers.demo]',
        `command = "node"`,
        `args = ["${path.join(root, 'missing_codex_mcp.py').replace(/\\/g, '\\\\')}"]`,
        `ANTHROPIC_API_KEY = "${fakeKey2}"`,
        '',
        '[mcp_servers.demo.env]',
        `SECRET_TOKEN = "${fakeKey2}"`,
      ].join('\n'),
    );

    // Duplicate Skills in Codex
    const s1 = path.join(codexSkillsDir, 'dup-one');
    const s2 = path.join(codexSkillsDir, 'dup-two');
    await fs.promises.mkdir(s1, { recursive: true });
    await fs.promises.mkdir(s2, { recursive: true });
    await fs.promises.writeFile(
      path.join(s1, 'SKILL.md'),
      '---\nname: dup-skill\ndescription: First duplicate skill.\n---\n# One\n',
    );
    await fs.promises.writeFile(
      path.join(s2, 'SKILL.md'),
      '---\nname: dup-skill\ndescription: Second duplicate skill.\n---\n# Two\n',
    );

    // Cross-dir junction symlink in Codex skills (no admin required on Windows!)
    await fs.promises.writeFile(
      path.join(sharedTargetSkill, 'SKILL.md'),
      '---\nname: linked-skill\ndescription: Cross dir linked skill.\n---\n# Linked\n',
    );
    const junctionPath = path.join(codexSkillsDir, 'linked-skill');
    fs.symlinkSync(sharedTargetSkill, junctionPath, process.platform === 'win32' ? 'junction' : 'dir');

    // Knowledge base with >200 line note, dead link in INDEX.md, and unlisted note
    await fs.promises.writeFile(
      path.join(kbDir, 'INDEX.md'),
      [
        '# KB Index',
        '| Note | Summary |',
        '| :--- | :--- |',
        '| [Long](long_note.md) | Ok |',
        '| [Gone](deleted_note.md) | Dead link |',
      ].join('\n'),
    );
    await fs.promises.writeFile(
      path.join(kbDir, 'long_note.md'),
      Array.from({ length: 215 }, (_, i) => `Line ${i + 1}`).join('\n'),
    );
    await fs.promises.writeFile(path.join(kbDir, 'unlisted_note.md'), '# Unlisted\nContent\n');

    const report = await runAssetHealthAudit({
      homeDir: fakeHome,
      managedDirs: [
        { path: kbDir, kind: 'workspace' },
        { path: wsDir, kind: 'workspace' },
      ],
      driftDays: 7,
      staleDays: 60,
    });

    // Uninstalled DSH must be skipped_not_installed
    const dshSources = report.checkedSources.filter((s) => s.client === 'dsh');
    assert.ok(dshSources.length > 0 && dshSources.every((s) => s.status === 'skipped_not_installed'));

    const ruleIds = new Set(report.findings.map((f) => f.ruleId));
    assert.ok(report.findings.some((f) => f.ruleId === 'broken-md-link' && f.targetPath?.includes('missing_guide.md')), 'Should catch broken markdown link');
    assert.equal(report.findings.some((f) => f.targetPath?.includes('real_doc.md')), false, 'Valid anchored link must NOT trigger error');
    assert.equal(report.findings.some((f) => f.targetPath?.includes('nonexistent_in_fence')), false, 'Fenced code block must NOT trigger error');
    assert.ok(report.findings.some((f) => f.ruleId === 'broken-mcp-path' && f.targetPath?.includes('missing_mcp_server.js')), 'Should catch broken Gemini MCP script');
    assert.ok(report.findings.some((f) => f.ruleId === 'broken-mcp-path' && f.targetPath?.includes('missing_codex_mcp.py')), 'Should catch broken Codex TOML MCP script');
    assert.ok(ruleIds.has('skill-duplicate-name'), 'Should catch duplicate Skill name');
    assert.ok(ruleIds.has('skill-symlink'), 'Should catch cross-dir symlink/junction');
    assert.ok(ruleIds.has('kb-note-too-long'), 'Should catch >200 line KB note');
    assert.ok(ruleIds.has('kb-index-dead-link'), 'Should catch INDEX.md dead link');
    assert.ok(ruleIds.has('kb-index-missing-entry'), 'Should catch unlisted KB note');
    assert.ok(ruleIds.has('cross-client-rules-drift'), 'Should catch cross-client mtime drift');

    // Zero secret leakage across ENTIRE report JSON
    const serialized = JSON.stringify(report);
    assert.equal(serialized.includes('FAKEKEY'), false, 'Fake OpenAI key leaked!');
    assert.equal(serialized.includes('FAKESECRET'), false, 'Fake Anthropic key leaked!');

    console.log(
      JSON.stringify(
        {
          sourcesHit: report.summary.totalSourcesHit,
          sourcesSkipped: report.summary.totalSourcesSkipped,
          redCount: report.summary.redCount,
          yellowCount: report.summary.yellowCount,
        },
        null,
        2,
      ),
    );
    console.log('[PASS] Suite B (v3.0 Module B)');
  } finally {
    await fs.promises.rm(root, { recursive: true, force: true });
  }
}

async function main() {
  await runModuleATests();
  await runModuleBTests();
  console.log('\n[ALL_V3_VERIFY_PASSED]');
}

main().catch((err) => {
  console.error('[VERIFY_V3_FAILED]', err);
  process.exit(1);
});
