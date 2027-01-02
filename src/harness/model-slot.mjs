// An exclusive loopback bind is a process-wide mutex. No request data crosses
// this socket. The OS drops the lease on exit, even after a force quit.
import {createServer} from 'node:net';
import {setTimeout as sleep} from 'node:timers/promises';

export async function withModelSlot(port, start, signal, waitMs = 540000) {
  const until = Date.now() + waitMs;
  for (;;) {
    signal?.throwIfAborted();
    const server = createServer(socket => socket.destroy());
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen({host:'127.0.0.1', port, exclusive:true}, resolve);
      });
    } catch (error) {
      if (error.code !== 'EADDRINUSE') throw error;
      if (Date.now() >= until) throw Error('仍在等待本地模型启动　请检查其他会话和本机调度端口 ' + port);
      await sleep(120, undefined, {signal});
      continue;
    }
    try {
      signal?.throwIfAborted();
      return await start();
    } finally { server.close(); }
  }
}
