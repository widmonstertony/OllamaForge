// Read the kernel TCP table, not the open files of every process. A stalled
// filesystem must not hold up the router's health checks or model startup.
import { execFile } from 'node:child_process';

const closed = new Set(['CLOSE_WAIT', 'TIME_WAIT', 'LAST_ACK', 'CLOSED', 'FIN_WAIT_1', 'FIN_WAIT_2']);

export function checkListener(report, pid, port, requireIdle = true) {
  if (!Number.isSafeInteger(pid) || pid <= 1 || !Number.isInteger(port) || port < 1 || port > 65535) return false;
  if (!report?.endsWith('\n')) return false;
  const endpoint = '127.0.0.1.' + port;
  let ownerColumn = -1, found = false;
  for (const row of report.split('\n')) {
    if (row.startsWith('Proto ')) {
      if (ownerColumn !== -1) return false;
      // Darwin versions differ in their byte counters and PID column.
      const fields = row.replace(/(Local|Foreign)\s+Address/g, '$1').split(/\s+/);
      if (fields.slice(0, 6).join(' ') !== 'Proto Recv-Q Send-Q Local Foreign (state)') return false;
      ownerColumn = fields.findIndex(field => field === 'process:pid' || field === 'pid');
      if (ownerColumn < 6) return false;
      continue;
    }
    if (!row.includes(endpoint)) continue;
    const fields = row.trim().split(/\s+/);
    const [protocol, , , local, peer, state] = fields;
    if (ownerColumn < 0 || !/^tcp4[6]?$/.test(protocol) || !state) return false;
    // Check both sides, including clients waiting in the listen backlog.
    if (local !== endpoint && peer !== endpoint) continue;
    if (state === 'LISTEN') {
      const owner = fields[ownerColumn]?.split(':').at(-1);
      if (found || local !== endpoint || peer !== '*.*' || owner !== String(pid)) return false;
      found = true;
    } else if (requireIdle && !closed.has(state)) return false;
  }
  return found;
}

// execFile's timeout sends a signal but its callback can still wait for the
// process to exit. Settle independently and discard any late snapshot.
export function listenerInspector(run = execFile, timeout = 2000) {
  let outstanding = 0;
  return async (pid, port, requireIdle = true) => {
    // Allow a fresh check after a timeout without piling up stuck helpers.
    if (outstanding >= 2) return false;
    return new Promise(resolve => {
      let child, expired = false;
      const timer = setTimeout(() => {
        expired = true;
        resolve(false);
        try { child.kill('SIGKILL'); } catch { /* The caller already has an inconclusive result. */ }
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref();
      }, timeout);
      outstanding++;
      try {
        child = run('/usr/sbin/netstat', ['-anv', '-p', 'tcp', '-f', 'inet'],
          { env: { LC_ALL: 'C' }, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
            clearTimeout(timer);
            outstanding--;
            if (!expired) resolve(!error && !stderr && checkListener(stdout, pid, port, requireIdle));
          });
      } catch {
        clearTimeout(timer);
        outstanding--;
        resolve(false);
      }
    });
  };
}

export const inspectListener = listenerInspector();
