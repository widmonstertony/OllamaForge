import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const inboxPath = '/ollamaforge/wechat-inbox';
const day = 86_400_000;
const blank = status => ({ status, revision: 0, heartbeat: 0, gap: false, items: [] });
const isPrivate = stat => (stat.mode & 0o077) === 0 && stat.uid === process.getuid?.();
const clean = (value, n) => typeof value === 'string' ? value.replace(/[\p{Cc}\p{Cf}]/gu,' ').slice(0,n) : '';
const local = ip => ['127.0.0.1','::1','::ffff:127.0.0.1'].includes(ip);

// This file is published by the signed-in user's receiver. No request
// parameter, conversation, or model can select a file or a device.
export function readSnapshot(file, now = Date.now()) {
  let fd;
  try {
    const dir = fs.lstatSync(path.dirname(file));
    if (!dir.isDirectory() || !isPrivate(dir)) return blank('error');
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || !isPrivate(stat) || stat.size > 2_000_000) return blank('error');
    const data = JSON.parse(fs.readFileSync(fd, 'utf8'));
    if (data.version !== 1 || !Number.isSafeInteger(data.revision) || data.revision < 0 ||
        !Number.isSafeInteger(data.heartbeat) || !Array.isArray(data.items) ||
        !['online','offline','connecting','error'].includes(data.status)) return blank('error');
    const status = now - data.heartbeat > 55_000 || data.heartbeat > now + 60_000 ? 'offline' : data.status;
    let last = 0;
    const items = [];
    for (const row of data.items.slice(-200)) {
      if (!row || !Number.isSafeInteger(row.seq) || row.seq <= last || row.seq > data.revision ||
          !Number.isFinite(row.at) || row.at < now - day || row.at > now + 60_000 ||
          typeof row.group !== 'boolean') continue;
      last = row.seq;
      items.push({ seq: row.seq, at: row.at, group: row.group, mention: row.group && row.mention === true,
        title: clean(row.title,80) || (row.group ? '微信群' : '微信好友'),
        sender: row.group ? clean(row.sender,64) : '', preview: clean(row.preview,240),
        kind: ['text','image','video','audio','file'].includes(row.kind) ? row.kind : 'other' });
    }
    return { status, revision: data.revision, heartbeat: data.heartbeat, gap: data.gap === true, items };
  } catch (e) {
    return blank(e.code === 'ENOENT' ? 'waiting' : 'error');
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

export function sameMachine(req) {
  const host = req.headers.host;
  if (!local(req.socket.remoteAddress) || !/^((127\.0\.0\.1|localhost|\[::1\])):\d+$/.test(host) ||
      Number(host.split(':').at(-1)) !== req.socket.localPort) return false;
  const origin = req.headers.origin, site = req.headers['sec-fetch-site'];
  if (origin && origin !== 'http://' + host || site && site !== 'same-origin') return false;
  return !Object.keys(req.headers).some(key => key === 'forwarded' || key.startsWith('x-forwarded-'));
}

export function createInbox({ file = path.join(os.homedir(),'.openclaw','wechat-bridge','forge-inbox.json'),
                             enabled = false, watchMs = 600 } = {}) {
  const clients = new Set();
  let timer;
  function send(res, event) {
    if (res.destroyed || res.writableEnded) return;
    if (res.writableLength > 64 * 1024) { res.destroy(); return; }
    res.write(event);
  }
  function update() {
    const {items, ...state} = readSnapshot(file);
    // Closed sidebar: a revision and counts are sufficient. Fetch names and
    // content separately only when the owner opens the private dialog.
    state.count = items.length;
    state.lastMention = items.findLast(row => row.mention)?.seq || 0;
    const frame = 'data: ' + JSON.stringify(state) + '\n\n';
    for (const client of clients) send(client,frame);
  }
  function remove(client) {
    if (!clients.delete(client) || clients.size) return;
    clearInterval(timer);
    fs.unwatchFile(file,update);
  }
  function handler(req,res) {
    res.setHeader('Cache-Control','private, no-store');
    res.setHeader('Cross-Origin-Resource-Policy','same-origin');
    res.setHeader('X-Content-Type-Options','nosniff');
    if (!sameMachine(req)) return res.writeHead(403).end();
    if (req.method !== 'GET') return res.writeHead(405, {Allow:'GET'}).end();
    if (req.headers.accept === 'text/event-stream') {
      res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','X-Accel-Buffering':'no'});
      if (!enabled) return res.end('data: {"status":"disabled"}\n\n');
      res.write('retry: 3000\n\n');
      clients.add(res);
      res.once('close',()=>remove(res));
      if (clients.size === 1) {
        fs.watchFile(file, { interval:watchMs, persistent:false }, update);
        timer = setInterval(update,15_000);
        timer.unref();
      }
      update();
      return;
    }
    if (!enabled) return res.writeHead(404).end();
    res.writeHead(200,{'Content-Type':'application/json; charset=utf-8'});
    res.end(JSON.stringify(readSnapshot(file)));
  }
  return { handler, close() {
    for(const client of clients) { remove(client); client.end(); }
  }};
}
