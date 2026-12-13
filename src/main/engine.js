'use strict';
/**
 * 流光 · 下载内核
 * 多线程分段 HTTP/HTTPS 下载 + 断点续传 + 重试 + 全局限速
 */
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');

const READ_CHUNK = 256 * 1024;
const MAX_RETRY = 5;

/* ---------------- 全局限速器（令牌桶） ---------------- */
class RateLimiter {
  constructor(bps = 0) {
    this.bps = bps;          // 0 = 不限速
    this.tokens = 0;
    this.last = Date.now();
  }
  setLimit(bps) {
    this.bps = Math.max(0, bps | 0);
    this.last = Date.now();
    this.tokens = 0;
  }
  async consume(n) {
    if (!this.bps) return;
    for (;;) {
      const now = Date.now();
      this.tokens = Math.min(this.bps, this.tokens + ((now - this.last) / 1000) * this.bps);
      this.last = now;
      if (this.tokens >= n) { this.tokens -= n; return; }
      const wait = ((n - this.tokens) / this.bps) * 1000;
      await new Promise((r) => setTimeout(r, Math.max(15, Math.min(wait, 120))));
    }
  }
}

/* ---------------- 工具函数 ---------------- */
function sanitizeName(name) {
  if (!name) return '';
  let s = String(name).split(/[\\/]/).pop();
  s = s.replace(/[<>:"|?*\u0000-\u001f]/g, '_').trim();
  s = s.replace(/^\.+$/, '');
  return s.slice(0, 180);
}

function fromContentDisposition(cd) {
  if (!cd) return '';
  let m = /filename\*\s*=\s*([^;]+)/i.exec(cd);
  if (m) {
    let v = m[1].trim().replace(/^["']|["']$/g, '');
    const parts = v.split("''");
    if (parts.length === 2) {
      try { return decodeURIComponent(parts[1]); } catch (_) {}
    }
    try { return decodeURIComponent(v); } catch (_) {}
  }
  m = /filename\s*=\s*("([^"]*)"|([^;]+))/i.exec(cd);
  if (m) {
    const raw = (m[2] || m[3] || '').trim();
    try { return decodeURIComponent(raw); } catch (_) { return raw; }
  }
  return '';
}

function nameFromUrl(u) {
  try {
    const p = new URL(u).pathname;
    const base = decodeURIComponent(p.split('/').filter(Boolean).pop() || '');
    return sanitizeName(base);
  } catch (_) { return ''; }
}

function fmtBytes(n) {
  if (!n || n < 1024) return (n || 0) + ' B';
  const u = ['KB', 'MB', 'GB', 'TB'];
  let i = -1;
  do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
  return n.toFixed(n >= 100 ? 0 : 1) + ' ' + u[i];
}

async function uniquePath(dir, filename) {
  const ext = path.extname(filename);
  const stem = filename.slice(0, filename.length - ext.length) || 'file';
  let candidate = path.join(dir, filename);
  let i = 1;
  while (true) {
    try { await fsp.access(candidate); } catch (_) { return candidate; }
    candidate = path.join(dir, `${stem} (${i})${ext}`);
    i++;
  }
}

/* ---------------- 单个下载任务 ---------------- */
class DownloadTask extends EventEmitter {
  /**
   * @param {object} init 持久化字段
   * @param {RateLimiter} limiter
   */
  constructor(init, limiter) {
    super();
    this.limiter = limiter;
    // 单任务限速：0 表示跟随全局
    this.ownLimiter = new RateLimiter(init.limit || 0);
    this.id = init.id || crypto.randomUUID();
    this.url = init.url;
    this.dir = init.dir;
    this.filename = init.filename || '';
    this.filePath = init.filePath || '';
    this.size = init.size || 0;                 // 未知为 0
    this.segments = init.segments || [];        // [{start,end,done}]
    this.single = init.single || false;         // 服务器不支持 Range 时的单流模式
    this.threads = init.threads || 8;
    this.state = init.state || 'waiting';       // waiting|connecting|downloading|paused|completed|error
    this.error = init.error || '';
    this.createdAt = init.createdAt || Date.now();
    this.finishedAt = init.finishedAt || 0;
    this.done = init.done || 0;
    this.speed = 0;
    this.samples = [];
    this.controllers = new Set();
    this.paused = false;
    this.running = false;
    this.source = init.source || 'http';         // http | bt
    this.magnetUri = init.magnetUri || '';
    this.torrentInfo = init.torrentInfo || null;
    this.torrentData = init.torrentData || '';   // .torrent 文件 base64
  }

  toJSON() {
    return {
      id: this.id, url: this.url, dir: this.dir, filename: this.filename,
      filePath: this.filePath, size: this.size, segments: this.segments,
      single: this.single, threads: this.threads, state: this.state, limit: this.ownLimiter.bps,
      error: this.error, createdAt: this.createdAt, finishedAt: this.finishedAt,
      done: this.done, source: this.source, magnetUri: this.magnetUri,
      torrentInfo: this.torrentInfo, torrentData: this.torrentData,
    };
  }

  view() {
    const pct = this.size ? Math.min(100, (this.done / this.size) * 100) : (this.state === 'completed' ? 100 : 0);
    const remainSec = this.speed > 0 && this.size ? Math.max(0, (this.size - this.done) / this.speed) : 0;
    return {
      id: this.id, name: this.filename || this.url, url: this.url, dir: this.dir,
      filePath: this.filePath, size: this.size, done: this.done, pct,
      speed: this.speed, remainSec, state: this.state, error: this.error,
      createdAt: this.createdAt, finishedAt: this.finishedAt,
      threads: this.threads, source: this.source, limit: this.ownLimiter.bps,
      segmentsDone: this.segments.filter((s) => s.done >= s.end - s.start + 1).length,
      segmentsTotal: this.segments.length,
      sizeText: fmtBytes(this.size), doneText: fmtBytes(this.done),
    };
  }

  _touch() { this.emit('change'); }

  /** 逐级限速：先过单任务限制，再过全局限制 */
  async _consume(n) {
    if (this.ownLimiter.bps > 0) await this.ownLimiter.consume(n);
    if (this.limiter.bps > 0) await this.limiter.consume(n);
  }

  /** 设置单任务限速，bps=0 表示跟随全局 */
  setLimit(bps) {
    this.ownLimiter.setLimit(Math.max(0, bps | 0));
    this.emit('change');
  }

  _recordSample() {
    const now = Date.now();
    this.samples.push({ t: now, b: this.done });
    while (this.samples.length > 2 && now - this.samples[0].t > 3000) this.samples.shift();
    const first = this.samples[0];
    const dt = (now - first.t) / 1000;
    this.speed = dt > 0.25 ? Math.max(0, (this.done - first.b) / dt) : this.speed;
  }

  async _probe() {
    let lastErr;
    for (let attempt = 0; attempt < 3; attempt++) {
      const ac = new AbortController();
      this.controllers.add(ac);
      try {
        const res = await fetch(this.url, {
          method: 'GET',
          headers: { Range: 'bytes=0-0', 'User-Agent': 'Liuguang-DL/1.3' },
          signal: ac.signal,
          redirect: 'follow',
        });
        const len = res.headers.get('content-length');
        const cr = res.headers.get('content-range');
        const ar = (res.headers.get('accept-ranges') || '').toLowerCase();
        const cd = res.headers.get('content-disposition');
        let total = 0;
        let ranges = false;
        if (res.status === 206 && cr) {
          const m = /bytes\s+\d+-\d+\/(\d+|\*)/i.exec(cr);
          if (m && m[1] !== '*') { total = parseInt(m[1], 10); ranges = true; }
        } else if (res.status === 200) {
          total = len ? parseInt(len, 10) : 0;
          ranges = ar.includes('bytes');
        }
        // 只读取极少数据即断开
        try { await res.body?.cancel(); } catch (_) {}
        if (!this.filename) {
          this.filename = sanitizeName(fromContentDisposition(cd)) || nameFromUrl(this.url) || 'download.bin';
        }
        return { total, ranges };
      } catch (e) {
        lastErr = e;
        await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
      } finally {
        this.controllers.delete(ac);
      }
    }
    throw lastErr || new Error('连接失败');
  }

  async start() {
    if (this.running) return;
    if (this.state === 'completed') return;
    this.running = true;
    this.paused = false;
    this.error = '';
    this.state = this.segments.length ? 'downloading' : 'connecting';
    this._touch();

    try {
      if (!this.filePath) {
        const probe = await this._probe();
        this.size = probe.total;
        const full = await uniquePath(this.dir, this.filename || 'download.bin');
        this.filePath = full;
        this.filename = path.basename(full);
        if (probe.ranges && this.size > 0 && this.size > 512 * 1024) {
          this.segments = this._split(this.size, this.threads);
        } else {
          this.single = true;
          this.segments = [{ start: 0, end: this.size ? this.size - 1 : -1, done: 0 }];
        }
        // 预分配文件
        const fh = await fsp.open(this.filePath, 'w');
        if (this.size) await fh.truncate(this.size);
        await fh.close();
      }

      this.state = 'downloading';
      this._touch();

      const fh = await fsp.open(this.filePath, 'r+');
      try {
        await Promise.all(this.segments.map((seg) => this._runSegment(seg, fh)));
      } finally {
        await fh.close();
      }

      if (this.paused) {
        this.state = 'paused';
      } else {
        this.done = this.size || this.done;
        if (this.size) {
          const fh2 = await fsp.open(this.filePath, 'r+');
          await fh2.truncate(this.size);
          await fh2.close();
        }
        this.state = 'completed';
        this.finishedAt = Date.now();
        this.speed = 0;
      }
    } catch (e) {
      if (this.paused) {
        this.state = 'paused';
      } else {
        this.state = 'error';
        this.error = e && e.message ? e.message : String(e);
        this.speed = 0;
      }
    } finally {
      this.running = false;
      this._touch();
    }
  }

  _split(total, n) {
    const count = Math.max(1, Math.min(32, n | 0 || 8));
    const base = Math.floor(total / count);
    const segs = [];
    for (let i = 0; i < count; i++) {
      const start = i * base;
      const end = i === count - 1 ? total - 1 : start + base - 1;
      segs.push({ start, end, done: 0 });
    }
    return segs.filter((s) => s.end >= s.start);
  }

  async _runSegment(seg, fh) {
    let attempt = 0;
    while (!this.paused) {
      const remain = seg.end - (seg.start + seg.done) + 1;
      if (seg.end >= 0 && remain <= 0) return;
      if (seg.end < 0 && this.paused) return; // 未知长度单流
      const ac = new AbortController();
      this.controllers.add(ac);
      try {
        const from = seg.start + seg.done;
        const to = seg.end >= 0 ? seg.end : '';
        const headers = { 'User-Agent': 'Liuguang-DL/1.3' };
        if (seg.end >= 0) headers.Range = `bytes=${from}-${to}`;
        else if (seg.done > 0) headers.Range = `bytes=${from}-`;
        const res = await fetch(this.url, { headers, signal: ac.signal, redirect: 'follow' });
        if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
        const reader = res.body.getReader();
        let pos = from;
        for (;;) {
          if (this.paused) { try { await reader.cancel(); } catch (_) {} return; }
          const { value, done } = await reader.read();
          if (done) break;
          await this._consume(value.length);
          await fh.write(value, 0, value.length, pos);
          pos += value.length;
          seg.done += value.length;
          this.done += value.length;
          this._recordSample();
          this._touch();
        }
        return;
      } catch (e) {
        if (this.paused || (e && e.name === 'AbortError')) return;
        attempt++;
        if (attempt > MAX_RETRY) throw new Error(`分片重试超限：${e.message}`);
        await new Promise((r) => setTimeout(r, Math.min(15000, 1000 * Math.pow(2, attempt - 1))));
      } finally {
        this.controllers.delete(ac);
      }
    }
  }

  pause() {
    this.paused = true;
    this.state = 'paused';
    this.speed = 0;
    for (const ac of this.controllers) { try { ac.abort(); } catch (_) {} }
    this._touch();
  }

  cancel() {
    this.paused = true;
    for (const ac of this.controllers) { try { ac.abort(); } catch (_) {} }
    this.state = 'removed';
    this._touch();
  }
}

/* ---------------- 管理器 ---------------- */
class DownloadManager extends EventEmitter {
  constructor({ storeFile, defaultDir }) {
    super();
    this.storeFile = storeFile;
    this.defaultDir = defaultDir || '';
    this.settings = {
      clipboardWatch: true,   // 剪贴板监视
      autoStart: false,       // 开机自启
      closeToTray: true,      // 关闭到托盘
      hotkey: 'Ctrl+Alt+N',   // 全局热键
      notifyDone: true,       // 完成通知
    };
    this.tasks = new Map();
    this.limiter = new RateLimiter(0);
    this.concurrency = 3;
    this.threadsPerTask = 8;
    this._saveTimer = null;
    this._load();
  }

  _load() {
    try {
      const raw = fs.readFileSync(this.storeFile, 'utf8');
      const data = JSON.parse(raw);
      this.limiter.setLimit(data.limit || 0);
      this.concurrency = data.concurrency || 3;
      this.threadsPerTask = data.threads || 8;
      if (data.defaultDir) this.defaultDir = data.defaultDir;
      if (data.settings && typeof data.settings === 'object') Object.assign(this.settings, data.settings);
      for (const t of data.tasks || []) {
        // 程序退出/崩溃时正在下载的任务，下次启动自动续传
        // 用户主动暂停的任务是 paused，保持不动
        if (t.state === 'downloading' || t.state === 'connecting') t.state = 'waiting';
        const task = new DownloadTask(t, this.limiter);
        task.on('change', () => { this._emitChange(); this._scheduleSave(); });
        this.tasks.set(task.id, task);
      }
    } catch (_) { /* 首次运行 */ }
  }

  _scheduleSave() {
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => { this._saveTimer = null; this.save(); }, 1200);
  }

  save() {
    try {
      const payload = {
        limit: this.limiter.bps,
        concurrency: this.concurrency,
        threads: this.threadsPerTask,
        defaultDir: this.defaultDir,
        settings: this.settings,
        tasks: [...this.tasks.values()].filter((t) => t.state !== 'removed').map((t) => t.toJSON()),
      };
      fs.mkdirSync(path.dirname(this.storeFile), { recursive: true });
      fs.writeFileSync(this.storeFile, JSON.stringify(payload, null, 2));
    } catch (_) {}
  }

  _emitChange() {
    this.emit('change');
  }

  list() {
    return [...this.tasks.values()]
      .map((t) => t.view())
      .sort((a, b) => {
        const order = { downloading: 0, connecting: 0, waiting: 1, paused: 2, error: 3, completed: 4 };
        const d = (order[a.state] ?? 5) - (order[b.state] ?? 5);
        if (d !== 0) return d;
        return b.createdAt - a.createdAt;
      });
  }

  _pump() {
    const active = [...this.tasks.values()].filter((t) => t.running).length;
    let slots = this.concurrency - active;
    if (slots <= 0) return;
    const pending = [...this.tasks.values()]
      .filter((t) => t.state === 'waiting' && !t.running && t.source !== 'bt')
      .sort((a, b) => a.createdAt - b.createdAt);
    for (const t of pending) {
      if (slots-- <= 0) break;
      t.start().then(() => this._pump());
    }
  }

  add(url, dir, opts = {}) {
    const u = String(url || '').trim();
    if (!u) return null;
    const isTorrentFile = !!opts.torrentData;
    const isMagnet = isTorrentFile || /^magnet:\?/i.test(u) || /^https?:\/\/.*\.torrent(\?|$)/i.test(u);
    const task = new DownloadTask({
      url: u,
      magnetUri: isTorrentFile ? '' : (isMagnet ? u : ''),
      torrentData: opts.torrentData || '',
      filename: isTorrentFile ? (opts.filename || u.replace(/^torrent:\/?\/?/, '')) : '',
      source: isMagnet ? 'bt' : 'http',
      dir: dir || this.defaultDir,
      threads: this.threadsPerTask,
      state: 'waiting',
      limit: opts.limit || 0,
    }, this.limiter);
    task.on('change', () => { this._emitChange(); this._scheduleSave(); });
    this.tasks.set(task.id, task);
    this._emitChange();
    this._scheduleSave();
    if (!isMagnet) this._pump();
    return task;
  }

  get(id) { return this.tasks.get(id); }

  pause(id) {
    const t = this.get(id);
    if (!t) return;
    t.pause();
    this._scheduleSave();
  }

  resume(id) {
    const t = this.get(id);
    if (!t) return;
    if (t.state === 'completed') return;
    t.state = 'waiting';
    t.error = '';
    t._touch();
    this._pump();
  }

  remove(id, deleteFile) {
    const t = this.get(id);
    if (!t) return;
    t.cancel();
    this.tasks.delete(id);
    if (deleteFile && t.filePath) {
      fsp.rm(t.filePath, { force: true }).catch(() => {});
    }
    this._emitChange();
    this.save();
    this._pump();
  }

  pauseAll() { for (const t of this.tasks.values()) if (t.running || t.state === 'waiting') t.pause(); this.save(); }
  resumeAll() {
    for (const t of this.tasks.values()) {
      if (t.state === 'paused' || t.state === 'error') { t.state = 'waiting'; t.error = ''; }
    }
    this._pump();
  }
  clearCompleted() {
    for (const [id, t] of this.tasks) if (t.state === 'completed') this.tasks.delete(id);
    this._emitChange(); this.save();
  }

  setDefaultDir(dir) {
    if (!dir) return;
    this.defaultDir = dir;
    try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
    this.save();
  }

  setLimit(bps) { this.limiter.setLimit(bps); this._scheduleSave(); }

  setSettings(patch) {
    Object.assign(this.settings, patch || {});
    this.save();
    this.emit('settings', this.settings);
  }

  setTaskLimit(id, bps) {
    const t = this.get(id);
    if (!t) return false;
    t.setLimit(bps);
    this._scheduleSave();
    return true;
  }
  setConcurrency(n) { this.concurrency = Math.max(1, Math.min(10, n | 0)); this._pump(); this._scheduleSave(); }
  setThreads(n) { this.threadsPerTask = Math.max(1, Math.min(32, n | 0)); this._scheduleSave(); }

  totalSpeed() {
    return [...this.tasks.values()].reduce(
      (a, t) => a + ((t.running || t.state === 'downloading') ? (t.speed || 0) : 0), 0);
  }

  async autostart() {
    // 仅驱动等待中（上次异常中断）的任务，不碰用户手动暂停的
    this._pump();
  }
}

module.exports = { DownloadManager, DownloadTask, RateLimiter, fmtBytes, sanitizeName };