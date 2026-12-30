import { execFile } from 'node:child_process';
import type { AgentId, AgentProcessStats, ProcessSnapshot } from '../../src/shared/types';

interface RawProcessRow {
  ProcessId?: number;
  Name?: string | null;
  WorkingSetSize?: number | string | null;
  ExecutablePath?: string | null;
  CommandLine?: string | null;
}

function emptyStats(agent: AgentId): AgentProcessStats {
  return {
    agent,
    running: false,
    processCount: 0,
    totalMemoryBytes: 0,
    pids: [],
  };
}

function classifyProcess(row: RawProcessRow): AgentId | null {
  const name = (row.Name ?? '').toLowerCase();
  const exe = (row.ExecutablePath ?? '').toLowerCase();
  const cmd = (row.CommandLine ?? '').toLowerCase();

  // Exclude self (agent-manager electron instance)
  if (cmd.includes('agent_manager') || cmd.includes('agent-manager')) {
    return null;
  }

  if (
    exe.includes('\\dsh\\') ||
    exe.includes('\\.dsh\\') ||
    exe.includes('deepseek-harness') ||
    cmd.includes('\\.dsh\\') ||
    cmd.includes('dsh-primary-runtime') ||
    cmd.includes('deepseek-harness') ||
    name === 'dsh.exe' ||
    name.includes('deepseek-harness')
  ) {
    return 'dsh';
  }
  if (name.includes('antigravity') || exe.includes('antigravity')) {
    return 'antigravity';
  }
  if (name.includes('codex') || exe.includes('openai.codex') || exe.includes('\\codex\\')) {
    return 'codex';
  }
  return null;
}

export function getProcessSnapshot(): Promise<ProcessSnapshot> {
  return new Promise((resolve) => {
    const script =
      "Get-CimInstance Win32_Process | Select-Object ProcessId,Name,WorkingSetSize,ExecutablePath,CommandLine | ConvertTo-Json -Compress";

    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { maxBuffer: 20 * 1024 * 1024, timeout: 8000, windowsHide: true },
      (err, stdout) => {
        const agents: Record<AgentId, AgentProcessStats> = {
          dsh: emptyStats('dsh'),
          antigravity: emptyStats('antigravity'),
          codex: emptyStats('codex'),
          shared: emptyStats('shared'),
        };

        if (err || !stdout || !stdout.trim()) {
          resolve({
            capturedAt: Date.now(),
            totalMemoryBytes: 0,
            agents,
            error: err ? err.message : '无法读取进程列表',
          });
          return;
        }

        try {
          const parsed = JSON.parse(stdout);
          const rows: RawProcessRow[] = Array.isArray(parsed) ? parsed : [parsed];

          for (const row of rows) {
            const agent = classifyProcess(row);
            if (!agent) continue;
            const mem = Number(row.WorkingSetSize ?? 0);
            const pid = Number(row.ProcessId ?? 0);
            agents[agent].running = true;
            agents[agent].processCount += 1;
            agents[agent].totalMemoryBytes += Number.isFinite(mem) ? mem : 0;
            if (pid > 0) agents[agent].pids.push(pid);
          }

          const totalMemoryBytes =
            agents.dsh.totalMemoryBytes +
            agents.antigravity.totalMemoryBytes +
            agents.codex.totalMemoryBytes;

          resolve({
            capturedAt: Date.now(),
            totalMemoryBytes,
            agents,
          });
        } catch (parseErr) {
          resolve({
            capturedAt: Date.now(),
            totalMemoryBytes: 0,
            agents,
            error: parseErr instanceof Error ? parseErr.message : '解析进程 JSON 失败',
          });
        }
      },
    );
  });
}
