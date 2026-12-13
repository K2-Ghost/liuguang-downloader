'use strict';

const $ = (s) => document.querySelector(s);
const el = (tag, cls, html) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (html != null) n.innerHTML = html;
  return n;
};

const state = {
  tasks: [],
  filter: 'all',
  search: '',
  sel: null,
  dir: '',
  rows: new Map(),
  limit: 0,
  conc: 3,
  threads: 8,
  settings: {},
  hotkey: '',
};

/* ---------- 格式化 ---------- */
function fmtBytes(n) {
  n = Number(n) || 0;
  if (n < 1024) return n + ' B';
  const u = ['KB', 'MB', 'GB', 'TB'];
  let i = -1;
  do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
  return n.toFixed(n >= 100 ? 0 : 1) + ' ' + u[i];
}
function fmtSpeed(n) {
  return n > 0 ? fmtBytes(n) + '/s' : '—';
}
function fmtTime(s) {
  if (!s || s <= 0) return '';
  if (s < 60) return `剩 ${Math.ceil(s)} 秒`;
  if (s < 3600) return `剩 ${Math.floor(s / 60)} 分 ${Math.ceil(s % 60)} 秒`;
  return `剩 ${Math.floor(s / 3600)} 小时 ${Math.floor((s % 3600) / 60)} 分`;
}

const ICONS = {
  video: '🎬', audio: '🎵', image: '🖼', zip: '📦', doc: '📄',
  exe: '⚙', iso: '💿', code: '⌨', other: '📁',
};
function iconOf(name) {
  const ext = (name.split('.').pop() || '').toLowerCase();
  if (/^(mp4|mkv|avi|mov|wmv|flv|ts|rmvb|webm|m4v)$/.test(ext)) return ['video', ICONS.video];
  if (/^(mp3|flac|wav|aac|m4a|ape|ogg|wma)$/.test(ext)) return ['audio', ICONS.audio];
  if (/^(jpg|jpeg|png|gif|bmp|webp|svg|heic)$/.test(ext)) return ['image', ICONS.image];
  if (/^(zip|rar|7z|tar|gz|bz2|xz)$/.test(ext)) return ['zip', ICONS.zip];
  if (/^(doc|docx|xls|xlsx|ppt|pptx|pdf|txt|md)$/.test(ext)) return ['doc', ICONS.doc];
  if (/^(exe|msi|apk|dmg)$/.test(ext)) return ['exe', ICONS.exe];
  if (/^(iso|img)$/.test(ext)) return ['iso', ICONS.iso];
  if (/^(js|py|json|html|css|java|c|cpp|go)$/.test(ext)) return ['code', ICONS.code];
  return ['other', ICONS.other];
}

const STATE_TEXT = {
  waiting: '排队中', connecting: '解析中', downloading: '下载中',
  paused: '已暂停', completed: '已完成', error: '错误',
};

/* ---------- 渲染 ---------- */
function visibleTasks() {
  const q = state.search.trim().toLowerCase();
  return state.tasks.filter((t) => {
    if (state.filter === 'downloading' && !['downloading', 'connecting', 'waiting'].includes(t.state)) return false;
    if (state.filter === 'paused' && t.state !== 'paused' && t.state !== 'error') return false;
    if (state.filter === 'completed' && t.state !== 'completed') return false;
    if (state.filter === 'bt' && t.source !== 'bt') return false;
    if (q && !(t.name || '').toLowerCase().includes(q)) return false;
    return true;
  });
}

function makeRow(t) {
  const row = el('div', 'row');
  row.dataset.id = t.id;
  const [cls, ico] = iconOf(t.name || '');
  const active = ['downloading', 'connecting'].includes(t.state);
  row.innerHTML = `
    <div class="thumb ${cls}${active ? ' act' : ''}">${ico}</div>
    <div class="meta">
      <div class="nm"><span class="t-name"></span><span class="st"></span></div>
      <div class="bar"><i></i></div>
      <div class="sub"><span class="t-pct"></span><span class="t-eta"></span><span class="t-seg"></span></div>
    </div>
    <div class="cell-size"></div>
    <div class="cell-speed"></div>
    <div class="acts">
      <button class="a-toggle" title="开始/暂停"></button>
      <button class="a-open" title="打开">▶</button>
      <button class="a-folder" title="打开所在文件夹">🗀</button>
      <button class="a-del danger" title="删除任务">✕</button>
    </div>`;
  row.querySelector('.a-toggle').onclick = (e) => { e.stopPropagation(); toggle(t.id); };
  row.querySelector('.a-open').onclick = (e) => { e.stopPropagation(); window.api.open(t.id); };
  row.querySelector('.a-folder').onclick = (e) => { e.stopPropagation(); window.api.folder(t.id); };
  row.querySelector('.a-del').onclick = (e) => { e.stopPropagation(); del(t.id); };
  row.onclick = () => select(t.id);
  row.oncontextmenu = (e) => { e.preventDefault(); openCtx(e, t); };
  return row;
}

function updateRow(row, t) {
  const th = row.querySelector('.thumb');
  if (th) {
    const active = ['downloading', 'connecting'].includes(t.state);
    th.classList.toggle('act', active);
    th.classList.toggle('done', t.state === 'completed');
    th.classList.toggle('err', t.state === 'error');
  }
  const nm = row.querySelector('.t-name');
  nm.textContent = t.name || t.url;
  nm.title = t.name || t.url;
  const st = row.querySelector('.st');
  st.textContent = STATE_TEXT[t.state] || t.state;
  st.className = 'st' + (t.state === 'error' ? ' err' : t.state === 'completed' ? ' ok' : '');

  const bar = row.querySelector('.bar > i');
  bar.style.width = Math.max(0, Math.min(100, t.pct)) + '%';
  bar.className = t.state === 'completed' ? 'done' : t.state === 'error' ? 'err'
    : (t.state === 'paused' ? 'paused' : '');

  const pct = row.querySelector('.t-pct');
  pct.textContent = t.size ? `${t.pct.toFixed(1)}%` : (t.state === 'completed' ? '完成' : '');
  row.querySelector('.t-eta').textContent = t.state === 'downloading' ? fmtTime(t.remainSec) : (t.error || '');
  const seg = row.querySelector('.t-seg');
  if (t.source === 'bt') seg.textContent = 'BT 磁力';
  else if (t.state === 'downloading' && t.segmentsTotal > 1) seg.textContent = `${t.segmentsTotal} 线程并发`;
  else seg.textContent = '';

  row.querySelector('.cell-size').textContent = t.size ? fmtBytes(t.size) : (t.done ? fmtBytes(t.done) : '—');
  const sp = row.querySelector('.cell-speed');
  sp.textContent = t.state === 'downloading' ? fmtSpeed(t.speed) : '—';
  sp.className = 'cell-speed' + (t.state === 'downloading' ? '' : ' idle');

  const tg = row.querySelector('.a-toggle');
  tg.textContent = t.state === 'downloading' || t.state === 'waiting' || t.state === 'connecting' ? '⏸' : '⏵';
  tg.title = t.state === 'paused' || t.state === 'error' ? '开始' : '暂停';
  row.querySelector('.a-open').style.display = t.state === 'completed' ? '' : 'none';
  row.querySelector('.thumb').className = 'thumb ' + (t.state === 'error' ? 'err' : t.state === 'completed' ? 'done' : (t.source === 'bt' ? 'bt' : iconOf(t.name || '')[0]));
  row.classList.toggle('sel', state.sel === t.id);
}

function render() {
  const list = visibleTasks();
  const box = $('#list');

  // 顺序比对，不一致则重排
  const wanted = list.map((t) => t.id).join(',');
  const current = [...box.children].map((c) => c.dataset.id).join(',');
  if (wanted !== current) {
    box.innerHTML = '';
    for (const t of list) {
      let row = state.rows.get(t.id);
      if (!row) { row = makeRow(t); state.rows.set(t.id, row); }
      box.appendChild(row);
    }
    for (const [id, row] of state.rows) {
      if (!list.find((t) => t.id === id)) { row.remove(); state.rows.delete(id); }
    }
  }
  for (const t of list) {
    const row = state.rows.get(t.id);
    if (row) updateRow(row, t);
  }

  $('#empty').classList.toggle('show', list.length === 0);
  const total = state.tasks.reduce((a, t) => a + (t.state === 'downloading' ? t.speed : 0), 0);
  $('#totalSpeed').textContent = fmtSpeed(total);
  $('#taskCount').textContent = state.tasks.length;

  // 概览带：活跃 / 排队
  let activeN = 0, waitN = 0;
  for (const t of state.tasks) {
    if (t.state === 'downloading') activeN++;
    else if (t.state === 'waiting' || t.state === 'connecting') waitN++;
  }
  const ca = $('#chipActive'), cw = $('#chipWait');
  if (ca) { ca.querySelector('em').textContent = activeN; ca.classList.toggle('on', activeN > 0); }
  if (cw) { cw.querySelector('em').textContent = waitN; }
  pushSpeedSample(total);

  const counts = { all: state.tasks.length, downloading: 0, paused: 0, completed: 0, bt: 0 };
  for (const t of state.tasks) {
    if (['downloading', 'connecting', 'waiting'].includes(t.state)) counts.downloading++;
    if (t.state === 'paused' || t.state === 'error') counts.paused++;
    if (t.state === 'completed') counts.completed++;
    if (t.source === 'bt') counts.bt++;
  }
  for (const k in counts) {
    const n = document.querySelector(`[data-cnt="${k}"]`);
    if (n) n.textContent = counts[k];
  }
}

/* ---------- 操作 ---------- */
async function toggle(id) {
  const t = state.tasks.find((x) => x.id === id);
  if (!t) return;
  if (t.state === 'paused' || t.state === 'error') await window.api.resume(id);
  else await window.api.pause(id);
}
async function del(id) {
  const t = state.tasks.find((x) => x.id === id);
  const finished = t && t.state === 'completed';
  await window.api.remove(id, finished);
  state.rows.get(id)?.remove();
  state.rows.delete(id);
}
function select(id) {
  state.sel = id;
  render();
}

/* ---------- 提示气泡 ---------- */
let toastTimer = null;
function toast(msg, type = '', action) {
  const el2 = $('#toast');
  el2.className = 'toast show' + (type ? ' ' + type : '');
  el2.innerHTML = `<span class="tmsg"></span>`;
  el2.querySelector('.tmsg').textContent = msg;
  if (action) {
    const b = el('button', 'taction', action.label);
    b.onclick = () => { action.fn(); el2.classList.remove('show'); };
    el2.appendChild(b);
  }
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el2.classList.remove('show'), action ? 8000 : 2600);
}

/* ---------- 右键菜单 ---------- */
const ctx = $('#ctx');
function openCtx(e, t) {
  const items = [];
  const add = (label, fn, cls) => items.push({ label, fn, cls });

  if (t.state === 'paused' || t.state === 'error') add('开始下载', () => window.api.resume(t.id));
  if (['downloading', 'waiting', 'connecting'].includes(t.state)) add('暂停', () => window.api.pause(t.id));
  if (t.state === 'completed') add('打开文件', () => window.api.open(t.id));

  add('打开所在文件夹', () => window.api.folder(t.id));
  add('发送到桌面快捷方式', async () => {
    const r = await window.api.shortcut(t.id);
    toast(r.ok ? '快捷方式已放到桌面' : r.msg, r.ok ? 'ok' : 'err');
  });

  add('---', null);

  add('复制下载链接', () => { window.api.copyUrl(t.id); toast('链接已复制'); });
  if (t.filePath) add('复制文件路径', () => { window.api.copyPath(t.id); toast('路径已复制'); });
  add('限制此任务速度…', () => openLimit(t));
  add('重新下载', async () => {
    const id = await window.api.redownload(t.id);
    if (id) toast('已重新添加任务');
  });

  add('---', null);

  if (t.state === 'completed') add('删除记录（保留文件）', () => del(t.id));
  add('删除任务及文件', () => window.api.remove(t.id, true).then(() => {
    state.rows.get(t.id)?.remove(); state.rows.delete(t.id);
  }), 'danger');

  ctx.innerHTML = items.map((it) => it.label === '---'
    ? '<hr>'
    : `<button class="${it.cls || ''}">${it.label}</button>`).join('');
  ctx.classList.add('show');
  ctx.style.left = Math.min(e.clientX, innerWidth - 200) + 'px';
  ctx.style.top = Math.min(e.clientY, innerHeight - ctx.offsetHeight - 10) + 'px';

  const btns = [...ctx.querySelectorAll('button')];
  const acts = items.filter((i) => i.label !== '---');
  btns.forEach((b, i) => {
    b.onclick = () => { ctx.classList.remove('show'); acts[i] && acts[i].fn(); };
  });
}
document.addEventListener('click', () => ctx.classList.remove('show'));
document.addEventListener('contextmenu', (e) => {
  if (!e.target.closest('.row')) ctx.classList.remove('show');
});

/* ---------- 单任务限速 ---------- */
const LIMIT_OPTIONS = [0, 256, 512, 1024, 2048, 5120, 10240];
let limitTaskId = null;
function openLimit(t) {
  limitTaskId = t.id;
  $('#limName').textContent = t.name || t.url;
  const cur = Math.round((t.limit || 0) / 1024);
  $('#limGrid').innerHTML = LIMIT_OPTIONS.map((kb) => {
    const label = kb === 0 ? '不限速' : kb >= 1024 ? `${kb / 1024} MB/s` : `${kb} KB/s`;
    return `<button class="limbtn${cur === kb ? ' on' : ''}" data-kb="${kb}">${label}</button>`;
  }).join('');
  $('#limGrid').querySelectorAll('.limbtn').forEach((b) => {
    b.onclick = async () => {
      const kb = Number(b.dataset.kb);
      await window.api.setTaskLimit(limitTaskId, kb);
      $('#limMask').classList.remove('show');
      toast(kb ? `该任务限速 ${b.textContent}` : '该任务已解除限速');
    };
  });
  const tip = document.createElement('div');
  tip.className = 'limtip';
  tip.textContent = '选择后立即生效，只影响这一个任务；「不限速」时跟随底部全局速度。';
  $('#limMask .modal').appendChild(tip);
  $('#limMask').classList.add('show');
}

/* ---------- 新建任务 ---------- */
function openNew() {
  $('#newMask').classList.add('show');
  $('#dirInput').value = state.dir;
  $('#addHint').textContent = '';
  setTimeout(() => $('#urlInput').focus(), 60);
}
function closeNew() { $('#newMask').classList.remove('show'); }

async function submitNew() {
  const urls = $('#urlInput').value.split('\n').map((s) => s.trim()).filter(Boolean);
  if (!urls.length) { $('#addHint').textContent = '请先粘贴至少一个链接'; return; }
  const res = await window.api.add(urls, $('#dirInput').value || state.dir);
  const bad = res.filter((r) => !r.ok);
  if (bad.length) {
    $('#addHint').textContent = `${bad.length} 条链接未识别：${bad[0].url.slice(0, 40)}`;
    if (bad.length === res.length) return;
  }
  $('#urlInput').value = '';
  closeNew();
}

/* ---------- 事件绑定 ---------- */
function bind() {
  $('#btnNew').onclick = openNew;
  $('#newClose').onclick = closeNew;
  $('#newCancel').onclick = closeNew;
  $('#newStart').onclick = submitNew;
  $('#newMask').onclick = (e) => { if (e.target.id === 'newMask') closeNew(); };
  $('#btnPickDir').onclick = async () => {
    const d = await window.api.pickDir();
    if (d) $('#dirInput').value = d;
  };
  $('#urlInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) submitNew();
  });

  $('#btnPauseAll').onclick = () => window.api.pauseAll();
  $('#btnResumeAll').onclick = () => window.api.resumeAll();

  $('#search').oninput = (e) => { state.search = e.target.value; render(); };

  document.querySelectorAll('.nav').forEach((b) => {
    b.onclick = () => {
      document.querySelectorAll('.nav').forEach((x) => x.classList.remove('active'));
      b.classList.add('active');
      state.filter = b.dataset.filter;
      render();
    };
  });

  $('#limitSel').onchange = (e) => {
    state.limit = Number(e.target.value);
    window.api.setOpts({ limit: state.limit });
  };
  $('#threadSel').onchange = (e) => window.api.setOpts({ threads: Number(e.target.value) });
  $('#concSel').onchange = (e) => window.api.setOpts({ concurrency: Number(e.target.value) });

  $('#btnSettings').onclick = openSettings;
  $('#setClose').onclick = $('#setCancel').onclick = () => $('#setMask').classList.remove('show');
  $('#setOk').onclick = saveSettings;
  $('#setDir').onclick = async () => {
    const d = await window.api.pickDir();
    if (d) {
      const ok = await window.api.setDir(d);
      if (ok) { state.dir = d; updatePath(); $('#setDirPath').textContent = d; }
    }
  };
  setupHotkeyInput();
  $('#limClose').onclick = () => $('#limMask').classList.remove('show');
  $('#limMask').onclick = (e) => { if (e.target.id === 'limMask') $('#limMask').classList.remove('show'); };

  // 拖拽链接/文件
  setupDragDrop();

  $('#savePath').onclick = () => window.api.openPath(state.dir);
  $('#savePath').ondblclick = () => window.api.openPath(state.dir);

  $('#btnMin').onclick = () => window.api.min();
  $('#btnMax').onclick = () => window.api.max();
  $('#btnClose').onclick = () => window.api.close();

  // 粘贴直接新建
  document.addEventListener('paste', (e) => {
    if ($('#newMask').classList.contains('show')) return;
    const txt = (e.clipboardData || window.clipboardData).getData('text') || '';
    if (/^(https?:\/\/|magnet:\?|thunder:\/\/)/i.test(txt.trim())) {
      openNew();
      setTimeout(() => { $('#urlInput').value = txt.trim(); }, 50);
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { closeNew(); $('#setMask').classList.remove('show'); $('#limMask').classList.remove('show'); }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'n') { e.preventDefault(); openNew(); }
  });
}

/* ---------- 设置 ---------- */
function openSettings() {
  $('#setThreads').textContent = state.threads;
  $('#setConc').textContent = state.conc;
  $('#setDirPath').textContent = state.dir;
  const st = state.settings || {};
  $('#optTray').checked = st.closeToTray !== false;
  $('#optAutoStart').checked = !!st.autoStart;
  $('#optClip').checked = st.clipboardWatch !== false;
  $('#optNotify').checked = st.notifyDone !== false;
  $('#optHotkey').value = state.hotkey || st.hotkey || '';
  $('#setMask').classList.add('show');
}

async function saveSettings() {
  const patch = {
    closeToTray: $('#optTray').checked,
    autoStart: $('#optAutoStart').checked,
    clipboardWatch: $('#optClip').checked,
    notifyDone: $('#optNotify').checked,
    hotkey: $('#optHotkey').value || '',
  };
  const r = await window.api.setSettings(patch);
  if (r && r.ok === false) {
    toast(r.msg || '设置失败', 'err');
    return;
  }
  state.settings = { ...state.settings, ...patch };
  state.hotkey = patch.hotkey;
  $('#setMask').classList.remove('show');
  toast('设置已保存', 'ok');
}

/* 热键录制 */
function setupHotkeyInput() {
  const input = $('#optHotkey');
  input.onfocus = () => { input.value = ''; input.placeholder = '请按下组合键…'; };
  input.onkeydown = (e) => {
    e.preventDefault();
    e.stopPropagation();
    const mods = [];
    if (e.ctrlKey) mods.push('Ctrl');
    if (e.altKey) mods.push('Alt');
    if (e.shiftKey) mods.push('Shift');
    if (e.metaKey) mods.push('Super');
    const key = e.key;
    if (['Control', 'Alt', 'Shift', 'Meta'].includes(key)) {
      input.value = mods.join('+');
      return;
    }
    if (mods.length === 0) { input.value = ''; input.placeholder = '至少要含 Ctrl 或 Alt'; return; }
    let k = key.length === 1 ? key.toUpperCase() : key;
    if (k === ' ') k = 'Space';
    input.value = [...mods, k].join('+');
  };
  input.onblur = () => {
    if (!input.value) input.value = state.hotkey || '';
  };
}

/* ---------- 拖拽建任务 ---------- */
function setupDragDrop() {
  const mask = $('#dropMask');
  let depth = 0;
  const hasLink = (dt) => {
    const types = [...(dt.types || [])];
    return types.includes('text/uri-list') || types.includes('text/plain') || types.includes('Files');
  };
  window.addEventListener('dragenter', (e) => {
    e.preventDefault();
    depth++;
    if (hasLink(e.dataTransfer)) mask.classList.add('show');
  });
  window.addEventListener('dragover', (e) => { e.preventDefault(); });
  window.addEventListener('dragleave', (e) => {
    e.preventDefault();
    depth = Math.max(0, depth - 1);
    if (depth === 0) mask.classList.remove('show');
  });
  window.addEventListener('drop', async (e) => {
    e.preventDefault();
    depth = 0;
    mask.classList.remove('show');
    const urls = [];
    const text = e.dataTransfer.getData('text/uri-list') || e.dataTransfer.getData('text/plain') || '';
    text.split(/\r?\n/).map((x) => x.trim()).filter(Boolean).forEach((u) => {
      if (/^(https?:\/\/|magnet:\?|thunder:\/\/|ftp:\/\/)/i.test(u)) urls.push(u);
    });
    // .torrent 文件：读成 base64 交给 BT 内核
    const tfiles = [...(e.dataTransfer.files || [])].filter((f) => /\.torrent$/i.test(f.name));
    let tok = 0, terr = '';
    for (const f of tfiles) {
      try {
        const buf = await f.arrayBuffer();
        const bytes = new Uint8Array(buf);
        let bin = '';
        for (let i = 0; i < bytes.length; i += 8192) {
          bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
        }
        const b64 = btoa(bin);
        const r = await window.api.addTorrent({ name: f.name, base64: b64, dir: state.dir });
        if (r && r.ok) tok++; else terr = (r && r.msg) || '添加失败';
      } catch (err) { terr = err.message; }
    }
    let ok = 0;
    if (urls.length) {
      const res = await window.api.add(urls, state.dir);
      ok = res.filter((r) => r.ok).length;
    }
    const total = ok + tok;
    if (!total) {
      toast(tfiles.length ? (terr || '种子添加失败') : '没有识别到可用链接', 'err');
      return;
    }
    toast(`已添加 ${total} 个任务`, 'ok');
  });
}

/* ---------- 概览带速度曲线 ---------- */
const WAVE_MAX = 60;
const waveHist = new Array(WAVE_MAX).fill(0);
let waveCanvas = null, waveCtx = null, waveMax = 1024;

function pushSpeedSample(v) {
  // 首次拿到速度时把历史预热成同一水平，避免曲线开头出现台阶
  if (!state._primed && v > 0) { waveHist.fill(v); waveMax = v * 1.5; state._primed = true; }
  const now = Date.now();
  if (!state._lastSample) state._lastSample = now;
  if (now - state._lastSample < 700) {
    waveHist[WAVE_MAX - 1] = v;
  } else {
    waveHist.shift();
    waveHist.push(v);
    state._lastSample = now;
  }
  // 峰值缓慢回落，避免曲线被单个尖峰压扁
  // 上限缓慢回落，给曲线留出起伏空间，同时不会被单个尖峰压扁
  waveMax = Math.max(v * 1.12, waveMax * 0.995, 1024 * 256);
  drawWave();
}

function drawWave() {
  if (!waveCanvas) {
    waveCanvas = $('#wave');
    if (!waveCanvas) return;
    waveCtx = waveCanvas.getContext('2d');
    const dpr = window.devicePixelRatio || 1;
    waveCanvas.width = Math.round(waveCanvas.clientWidth * dpr);
    waveCanvas.height = Math.round(waveCanvas.clientHeight * dpr);
    waveCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  const c = waveCtx, w = waveCanvas.clientWidth, h = waveCanvas.clientHeight;
  if (!w || !h) return;
  c.clearRect(0, 0, w, h);

  const step = w / (WAVE_MAX - 1);
  const py = (v) => h - 4 - Math.min(1, v / waveMax) * (h - 8);

  // 基线
  c.strokeStyle = 'rgba(255,255,255,.045)';
  c.lineWidth = 1;
  c.beginPath(); c.moveTo(0, h - 1.5); c.lineTo(w, h - 1.5); c.stroke();

  // 底部淡渐变（贴近基线的微光）
  const g = c.createLinearGradient(0, h, 0, 0);
  g.addColorStop(0, 'rgba(91,140,255,.12)');
  g.addColorStop(1, 'rgba(160,107,255,0)');
  c.fillStyle = g;
  c.fillRect(0, h - 12, w, 12);

  // 流光渐变描边：青 → 蓝 → 紫
  const flow = c.createLinearGradient(0, 0, w, 0);
  flow.addColorStop(0, '#3be0ff');
  flow.addColorStop(.55, '#5b8cff');
  flow.addColorStop(1, '#a06bff');

  const trace = () => {
    c.beginPath();
    waveHist.forEach((v, i) => {
      const x = i * step, y = py(v);
      if (i === 0) { c.moveTo(x, y); return; }
      const px0 = (i - 1) * step, py0 = py(waveHist[i - 1]);
      const cx = (px0 + x) / 2;
      c.bezierCurveTo(cx, py0, cx, y, x, y);
    });
  };

  // 外层辉光
  trace();
  c.strokeStyle = 'rgba(91,140,255,.18)';
  c.lineWidth = 4;
  c.lineJoin = 'round';
  c.lineCap = 'round';
  c.stroke();

  // 主流光曲线
  trace();
  c.strokeStyle = flow;
  c.lineWidth = 1.7;
  c.lineJoin = 'round';
  c.lineCap = 'round';
  c.stroke();

  // 末端流光光点
  const ly = py(waveHist[WAVE_MAX - 1]);
  const rg = c.createRadialGradient(w - 1, ly, 0, w - 1, ly, 9);
  rg.addColorStop(0, 'rgba(160,107,255,.5)');
  rg.addColorStop(1, 'rgba(160,107,255,0)');
  c.fillStyle = rg;
  c.beginPath(); c.arc(w - 1, ly, 9, 0, Math.PI * 2); c.fill();
  c.beginPath(); c.arc(w - 1, ly, 2, 0, Math.PI * 2);
  c.fillStyle = '#e6d8ff';
  c.fill();
}

function updatePath() {
  const p = $('#savePath');
  p.textContent = state.dir;
  p.title = state.dir;
}

/* ---------- 启动 ---------- */
(async function boot() {
  const info = await window.api.init();
  state.dir = info.dir;
  state.limit = info.limit;
  state.conc = info.concurrency;
  state.threads = info.threads;
  updatePath();
  $('#ver').textContent = 'v' + info.version;
  const limitKb = Math.round((info.limit || 0) / 1024);
  $('#limitSel').value = String(limitKb);
  if ($('#limitSel').selectedIndex < 0) $('#limitSel').value = '0';
  $('#threadSel').value = String(info.threads);
  $('#concSel').value = String(info.concurrency);

  window.api.onTasks((d) => {
    state.tasks = d.tasks;
    state.threads = d.threads;
    state.conc = d.concurrency;
    render();
  });
  state.settings = info.settings || {};
  state.hotkey = info.hotkey || (state.settings.hotkey || '');
  window.addEventListener('resize', () => { waveCanvas = null; drawWave(); });
  window.api.onWinState((d) => {
    $('#btnMax').textContent = d.maximized ? '❐' : '▢';
  });
  // 剪贴板来链接：提示一键下载
  window.api.onClipLink((u) => {
    if ($('#newMask').classList.contains('show')) return;
    toast('检测到下载链接', '', {
      label: '添加下载',
      fn: async () => {
        const res = await window.api.add([u], state.dir);
        toast(res[0] && res[0].ok ? '已添加到下载列表' : '添加失败', res[0] && res[0].ok ? 'ok' : 'err');
      },
    });
  });
  // 托盘/热键触发新建
  window.api.onNewTask(() => openNew());
  bind();
  render();
})();