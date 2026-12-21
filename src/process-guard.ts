import { execFile } from "node:child_process";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const run = promisify(execFile);
const TRIES = 20;

/**
 * Stops every process whose command line holds the run id, and the processes they started. A process is
 * stopped only while it still has the start time seen in the list, so a reused id is left alone. The run id
 * travels in a variable, or this script would find itself. Prints how many processes held the run id.
 */
const WINDOWS_SCRIPT = `
$ErrorActionPreference = 'Stop'
trap { [Console]::Error.Write($_.Exception.Message); exit 1 }
$all = @(Get-CimInstance Win32_Process)
$found = @($all | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($env:NIGHTSHIFT_RUN_ID) })
$queue = New-Object System.Collections.Queue
foreach ($item in $found) { $queue.Enqueue($item) }
$seen = @{}
while ($queue.Count -gt 0) {
  $item = $queue.Dequeue()
  if ($seen.ContainsKey($item.ProcessId)) { continue }
  $seen[$item.ProcessId] = $true
  foreach ($child in $all) {
    if ($child.ParentProcessId -eq $item.ProcessId -and $child.CreationDate -ge $item.CreationDate) { $queue.Enqueue($child) }
  }
  $process = Get-Process -Id $item.ProcessId -ErrorAction SilentlyContinue
  if ($process) {
    try {
      if ([Math]::Abs(($process.StartTime - $item.CreationDate).TotalMilliseconds) -lt 50) { $process.Kill(); [void]$process.WaitForExit(5000) }
    } catch { }
  }
}
[Console]::Out.Write($found.Count)
`;

async function stopOnWindows(runId: string): Promise<number> {
  const powershell = path.join(
    process.env["SystemRoot"] ?? "C:\\Windows",
    "System32", "WindowsPowerShell", "v1.0", "powershell.exe",
  );
  const encoded = Buffer.from(WINDOWS_SCRIPT, "utf16le").toString("base64");
  const { stdout } = await run(powershell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
    env: { ...process.env, NIGHTSHIFT_RUN_ID: runId },
    windowsHide: true,
    timeout: 60_000,
  }).catch((cause: Error & { stderr?: string }) => {
    // The error's own message is the whole encoded script, which helps nobody.
    throw new Error(`Cannot list the running processes: ${cause.stderr?.trim() || "PowerShell failed"}`);
  });
  if (!/^\d+$/.test(stdout.trim())) {
    throw new Error(`Cannot list the running processes: ${stdout}`);
  }
  return Number(stdout);
}

async function stopOnPosix(runId: string): Promise<number> {
  const { stdout } = await run("ps", ["-A", "-ww", "-o", "pid=,args="], { maxBuffer: 64 * 1024 * 1024 });
  const ids = stdout.split("\n").filter((line) => line.includes(runId)).map((line) => Number.parseInt(line, 10));
  for (const id of ids) {
    // Omega starts each command as the leader of its own process group, so this reaches its children too.
    for (const target of [-id, id]) {
      try {
        process.kill(target, "SIGKILL");
      } catch {
        // It has already ended.
      }
    }
  }
  return ids.length;
}

/**
 * Ends the Tirion run that was started with this unique run id, and returns only once it is gone. The id is
 * part of that process's command line, so no other process can be mistaken for it.
 */
export async function endRun(runId: string): Promise<void> {
  if (!/^[0-9a-f-]{36}$/.test(runId)) {
    throw new Error(`Invalid run id ${JSON.stringify(runId)}.`);
  }
  const stop = process.platform === "win32" ? stopOnWindows : stopOnPosix;
  for (let attempt = 1; attempt <= TRIES; attempt += 1) {
    if ((await stop(runId)) === 0) {
      return;
    }
    await delay(100);
  }
  throw new Error(`An earlier Tirion run (${runId}) is still going, so its worktree was not reset.`);
}
