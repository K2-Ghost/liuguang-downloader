'use strict';
/**
 * 磁力链 / BT 支持：以 aria2c 作为子进程内核，通过 JSON-RPC 控制
 */
const { spawn } = require('child_process');
const path = require('path');
const crypto = require('crypto');
const net = require('net');

const PORT = 16800;

/** 从 startPort 起找一个可用端口，避免 16800 被占用导致 BT 全部失效 */
function findFreePort(startPort) {
  return new Promise((resolve) => {
    let port = startPort;
    const tryOne = () => {
      const srv = net.createServer();
      srv.once('error', () => { port++; if (port < startPort + 40) tryOne(); else resolve(startPort); });
      srv.once('listening', () => {
        const p = srv.address().port;
        srv.close(() => resolve(p));
      });
      srv.listen(port, '127.0.0.1');
    };
    tryOne();
  });
}

class Aria2Service {
  constructor({ binPath, downloadDir }) {
    this.binPath = binPath;
    this.downloadDir = downloadDir;
    this.proc = null;
    this.secret = crypto.randomBytes(8).toString('hex');
    this.gidMap = new Map();   // gid -> task
    this.taskMap = new Map();  // taskId -> gid
    this.timer = null;
    this.ready = false;
    this.port = PORT;
  }

  async start() {
    if (this.proc) return true;
    this.port = await findFreePort(PORT);
    return new Promise((resolve) => {
      try {
        this.proc = spawn(this.binPath, [
          '--enable-rpc',
          `--rpc-listen-port=${this.port}`,
          `--rpc-secret=${this.secret}`,
          '--rpc-listen-all=false',
          '--continue=true',
          '--dir', this.downloadDir,
          '--seed-time=0',
          '--bt-save-metadata=true',
          '--bt-stop-timeout=0',
          '--max-concurrent-downloads=3',
          '--file-allocation=none',
          '--summary-interval=0',
          '--console-log-level=warn',
        ], { windowsHide: true, cwd: path.dirname(this.binPath) });

        let settled = false;
        const done = (ok) => { if (!settled) { settled = true; this.ready = ok; resolve(ok); } };
        this.proc.stdout.on('data', () => {});
        this.proc.stderr.on('data', () => {});
        this.proc.on('error', () => done(false));
        this.proc.on('exit', () => { this.proc = null; this.ready = false; });
        // 轮询 RPC 是否就绪
        let tries = 0;
        const probe = setInterval(async () => {
          tries++;
          try {
            const v = await this.call('aria2.getVersion');
            if (v && v.version) { clearInterval(probe); done(true); }
          } catch (_) {
            if (tries > 40) { clearInterval(probe); done(false); }
          }
        }, 250);
      } catch (_) { resolve(false); }
    });
  }

  async call(method, params = []) {
    const body = {
      jsonrpc: '2.0', id: crypto.randomUUID(), method,
      params: [`token:${this.secret}`, ...params],
    };
    const res = await fetch(`http://127.0.0.1:${this.port}/jsonrpc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(6000),
    });
    const json = await res.json();
    if (json.error) throw new Error(json.error.message || 'aria2 error');
    return json.result;
  }

  async add(task) {
    const ok = await this.start();
    if (!ok) throw new Error('BT 内核启动失败');
    const opts = { dir: task.dir || this.downloadDir, 'seed-time': '0' };
    let gid;
    if (task.torrentData) {
      gid = await this.call('aria2.addTorrent', [task.torrentData, [], opts]);
    } else {
      gid = await this.call('aria2.addUri', [[task.url], opts]);
    }
    this.gidMap.set(gid, task);
    this.taskMap.set(task.id, gid);
    this._startPolling();
    return gid;
  }

  async pause(task) {
    const gid = this.taskMap.get(task.id);
    if (!gid) return;
    try { await this.call('aria2.forcePause', [gid]); } catch (_) {}
  }

  async resume(task) {
    const gid = this.taskMap.get(task.id);
    if (!gid) return;
    try { await this.call('aria2.unpause', [gid]); } catch (_) {}
  }

  async remove(task) {
    const gid = this.taskMap.get(task.id);
    if (!gid) return;
    try { await this.call('aria2.forceRemove', [gid]); } catch (_) {}
    this.taskMap.delete(task.id);
    this.gidMap.delete(gid);
  }

  _startPolling() {
    if (this.timer) return;
    this.timer = setInterval(() => this._poll(), 900);
  }

  async _poll() {
    const gids = [...this.gidMap.keys()];
    if (!gids.length) return;
    let infos;
    try {
      infos = await this.call('system.multicall', [
        gids.map((g) => ({
          methodName: 'aria2.tellStatus',
          params: [g, ['gid', 'status', 'totalLength', 'completedLength', 'downloadSpeed',
            'files', 'errorMessage', 'bittorrent', 'dir']],
        })),
      ]);
    } catch (_) { return; }

    infos.forEach((wrap, i) => {
      const gid = gids[i];
      const task = this.gidMap.get(gid);
      const info = wrap && wrap[0];
      if (!task || !info) return;
      task.size = parseInt(info.totalLength || '0', 10);
      task.done = parseInt(info.completedLength || '0', 10);
      task.speed = parseInt(info.downloadSpeed || '0', 10);
      const f = (info.files || [])[0];
      if (f) {
        task.filename = (f.path || '').split(/[\\/]/).pop() || task.filename;
        task.filePath = f.path || task.filePath;
      }
      if (info.status === 'active') task.state = 'downloading';
      else if (info.status === 'waiting') task.state = 'waiting';
      else if (info.status === 'paused') task.state = 'paused';
      else if (info.status === 'complete') { task.state = 'completed'; task.finishedAt = Date.now(); task.speed = 0; }
      else if (info.status === 'error') { task.state = 'error'; task.error = info.errorMessage || 'BT 下载出错'; task.speed = 0; }
      else if (info.status === 'removed') { task.state = 'error'; task.error = '任务已移除'; }
      task.emit('change');
    });
  }

  stop() {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    try { this.call('aria2.shutdown').catch(() => {}); } catch (_) {}
    setTimeout(() => { try { this.proc && this.proc.kill(); } catch (_) {} }, 800);
  }
}

module.exports = { Aria2Service };