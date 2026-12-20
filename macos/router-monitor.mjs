// A disposable process with no model handles, client sockets or restart authority.
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const host = '127.0.0.1';

function probe(pid, port, timeout) {
  // A one-shot socket prevents a failed probe from reconnecting in a pool
  // and looking like a live client during the external connection check.
  return new Promise(resolve => {
    const request = http.get({ host, port, path: '/health', agent: false, signal: AbortSignal.timeout(timeout) }, response => {
      let data = '';
      response.on('error', () => resolve(false));
      response.on('data', part => { data += part; if (data.length > 8192) request.destroy(Error('Invalid health response')); });
      response.on('end', () => {
        try {
          const status = JSON.parse(data);
          resolve(response.statusCode === 200 && status.service === 'ollamaforge-local' && status.router?.pid === pid);
        } catch { resolve(false); }
      });
    });
    request.on('error', () => resolve(false));
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.send) {
  process.once('disconnect', () => process.exit(0));
  process.on('message', async ({ id, pid, port, timeout }) => {
    if (!Number.isSafeInteger(id)) return;
    const healthy = await probe(pid, port, timeout);
    if (process.connected) process.send({ id, healthy });
  });
}
