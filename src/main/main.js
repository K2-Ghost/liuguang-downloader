'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell, Tray, Menu, nativeImage, clipboard,
        globalShortcut, Notification } = require('electron');
const path = require('path');
const fs = require('fs');
const { DownloadManager, fmtBytes } = require('./engine');
const { Aria2Service } = require('./aria2');

const isDev = !app.isPackaged;
const resourceRoot = isDev ? path.join(__dirname, '..', '..') : process.resourcesPath;

/* 固定 userData 目录名，避免中文 productName 导致 %APPDATA% 下路径漂移，
   保证 升级、卸载、说明书 三处路径一致 */
app.setName('liuguang-downloader');
try {
  app.setPath('userData', path.join(app.getPath('appData'), 'liuguang-downloader'));
} catch (_) {}

let win = null;
let tray = null;
let manager = null;
let aria2 = null;
let lastPayload = { t: 0, sig: '' };
let clipboardTimer = null;
let lastClipText = '';
let registeredHotkey = '';
const prevStates = new Map();

/* ---------- 路径 ---------- */
function systemDownloadDir() {
  const d = path.join(app.getPath('downloads'), 'LiuGuangDL');
  fs.mkdirSync(d, { recursive: true });
  return d;
}
function currentDir() {
  return (manager && manager.defaultDir) || systemDownloadDir();
}
function storePath() {
  return path.join(app.getPath('userData'), 'tasks.json');
}
function aria2Bin() {
  const p = path.join(resourceRoot, 'res', 'aria2', 'aria2c.exe');
  return fs.existsSync(p) ? p : path.join(resourceRoot, 'res', 'aria2', 'aria2c');
}

/* ---------- 窗口 ---------- */
function createWindow() {
  win = new BrowserWindow({
    width: 1180,
    height: 720,
    minWidth: 900,
    minHeight: 560,
    frame: false,
    backgroundColor: '#06080d',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  // Alt+F4 / 系统关闭：托盘模式下只隐藏，不销毁窗口，否则托盘点开就空白了
  win.on('close', (e) => {
    if (app.isQuitting) return;
    const toTray = !manager || manager.settings.closeToTray !== false;
    if (toTray) { e.preventDefault(); win.hide(); }
    else { app.isQuitting = true; setImmediate(() => app.quit()); }
  });
  win.once('ready-to-show', () => {
    win.show();
    pushTasks(true);
  });
  win.on('closed', () => { win = null; });
  win.on('maximize', () => win.webContents.send('win:state', { maximized: true }));
  win.on('unmaximize', () => win.webContents.send('win:state', { maximized: false }));
}

/* ---------- 任务推送 ---------- */
function pushTasks(force = false) {
  if (!win || win.isDestroyed()) return;
  const now = Date.now();
  const list = manager.list();
  const sig = list.map((t) => `${t.id}:${t.state}:${Math.round(t.pct)}:${Math.round(t.speed / 1024)}`).join('|');
  if (!force && now - lastPayload.t < 400 && sig === lastPayload.sig) return;
  lastPayload = { t: now, sig };

  // 完成检测：上一次不是 completed，这次是 → 弹通知
  for (const t of list) {
    const prev = prevStates.get(t.id);
    if (t.state === 'completed' && prev && prev !== 'completed') {
      const task = manager.get(t.id);
      if (task) notifyDone(task);
    }
    prevStates.set(t.id, t.state);
  }
  win.setTitle('流光');
  win.webContents.send('tasks:update', {
    tasks: list,
    totalSpeed: manager.totalSpeed(),
    limit: manager.limiter.bps,
    concurrency: manager.concurrency,
    threads: manager.threadsPerTask,
  });
  updateTray(list);
}

function updateTray(list) {
  if (!tray) return;
  const active = list.filter((t) => t.state === 'downloading');
  const n = active.length;
  const sp = fmtBytes(manager.totalSpeed());
  const pending = list.filter((t) => ['waiting', 'connecting'].includes(t.state)).length;
  let tip = '流光';
  if (n) tip = `流光 · ${n} 个下载中 ${sp}/s` + (pending ? `（${pending} 个排队）` : '');
  else if (pending) tip = `流光 · ${pending} 个排队中`;
  tray.setToolTip(tip);
  if (process.platform === 'win32') tray.setTitle('');
}

/* ---------- 托盘 ---------- */
function createTray() {
  const iconPath = path.join(resourceRoot, 'res', 'tray.png');
  let img = nativeImage.createFromPath(iconPath);
  if (img.isEmpty()) img = nativeImage.createEmpty();
  tray = new Tray(img);
  tray.setContextMenu(buildTrayMenu());
  tray.on('double-click', () => { if (!win) createWindow(); else { win.show(); win.focus(); } });
}

async function pauseAllTasks() {
  manager.pauseAll();
  for (const t of manager.tasks.values()) {
    if (t.source === 'bt') { try { await aria2.pause(t); } catch (_) {} }
  }
  pushTasks(true);
}
async function resumeAllTasks() {
  manager.resumeAll();
  for (const t of manager.tasks.values()) {
    if (t.source === 'bt') { try { await aria2.resume(t); } catch (_) {} }
  }
  pushTasks(true);
}

function buildTrayMenu() {
  const list = manager ? manager.list() : [];
  const active = list.filter((t) => t.state === 'downloading').length;
  const waiting = list.filter((t) => ['waiting', 'connecting'].includes(t.state)).length;
  const sp = fmtBytes(manager ? manager.totalSpeed() : 0);
  const status = active ? `${active} 个下载中 · ${sp}/s` : (waiting ? `${waiting} 个排队中` : '空闲');

  const recent = list.slice(0, 5).map((t) => ({
    label: (t.name || t.url).slice(0, 30) + (t.state === 'completed' ? '  ✓' : `  ${t.pct.toFixed(0)}%`),
    click: () => { showWindow(); },
  }));

  const menu = Menu.buildFromTemplate([
    { label: status, enabled: false },
    ...(recent.length ? [{ type: 'separator' }, ...recent] : []),
    { type: 'separator' },
    { label: '显示主界面', click: () => showWindow() },
    { label: '新建任务…', click: () => { showWindow(); win && win.webContents.send('ui:newTask'); } },
    { type: 'separator' },
    { label: '开始全部', click: () => { resumeAllTasks(); } },
    { label: '暂停全部', click: () => { pauseAllTasks(); } },
    { type: 'separator' },
    { label: '退出', click: () => { app.isQuitting = true; app.quit(); } },
  ]);
  return menu;
}

function refreshTrayMenu() {
  if (!tray) return;
  tray.setContextMenu(buildTrayMenu());
}

function showWindow() {
  if (!win) { createWindow(); return; }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

/* ---------- 剪贴板监视 ---------- */
/** 程序自己往剪贴板写东西时，别把它当成用户复制的链接 */
let clipMuteUntil = 0;
function muteClipboard(text) {
  lastClipText = text || '';
  clipMuteUntil = Date.now() + 2500;
}

function startClipboardWatch() {
  stopClipboardWatch();
  try { lastClipText = clipboard.readText() || ''; } catch (_) { lastClipText = ''; }
  clipboardTimer = setInterval(() => {
    if (!manager || !manager.settings.clipboardWatch) return;
    let text = '';
    try { text = (clipboard.readText() || '').trim(); } catch (_) { return; }
    if (!text || text === lastClipText) return;
    lastClipText = text;
    if (Date.now() < clipMuteUntil) return;
    if (/^(https?:\/\/|magnet:\?|thunder:\/\/)/i.test(text) && text.length < 2048) {
      // 只处理单条链接，多行文本留给用户手动粘贴
      if (win) win.webContents.send('ui:clipLink', text);
    }
  }, 700);
}
function stopClipboardWatch() {
  if (clipboardTimer) { clearInterval(clipboardTimer); clipboardTimer = null; }
}

/* ---------- 全局热键 ---------- */
function registerHotkey(accel) {
  try {
    if (registeredHotkey) { globalShortcut.unregister(registeredHotkey); registeredHotkey = ''; }
    if (!accel) return false;
    const ok = globalShortcut.register(accel, () => {
      showWindow();
      if (win) win.webContents.send('ui:newTask');
    });
    if (ok) registeredHotkey = accel;
    return ok;
  } catch (_) { return false; }
}

/* ---------- 完成通知 ---------- */
function notifyDone(task) {
  if (!manager || !manager.settings.notifyDone) return;
  try {
    if (!Notification.isSupported()) return;
    const n = new Notification({
      title: '下载完成',
      body: task.filename || task.url,
      silent: false,
    });
    n.on('click', () => { showWindow(); });
    n.show();
  } catch (_) {}
}

/* ---------- 开机自启 ---------- */
function applyAutoStart(on) {
  try {
    app.setLoginItemSettings({
      openAtLogin: !!on,
      path: process.execPath,
      args: ['--hidden'],
    });
  } catch (_) {}
}
function getAutoStart() {
  try { return !!app.getLoginItemSettings().openAtLogin; } catch (_) { return false; }
}

/* ---------- IPC ---------- */
function setupIpc() {
  ipcMain.handle('app:init', () => ({
    dir: currentDir(),
    limit: manager.limiter.bps,
    concurrency: manager.concurrency,
    threads: manager.threadsPerTask,
    version: app.getVersion(),
    platform: process.platform,
    settings: { ...manager.settings },
    hotkey: registeredHotkey || manager.settings.hotkey,
    autoStart: getAutoStart(),
  }));

  ipcMain.handle('task:addTorrent', async (_e, { name, base64, dir }) => {
    try {
      if (!base64) return { ok: false, msg: '文件内容为空' };
      const t = manager.add('torrent://' + (name || 'torrent.torrent'), dir || currentDir(), {
        torrentData: base64, filename: name,
      });
      t.name = name;
      try { await aria2.add(t); } catch (e) { t.state = 'error'; t.error = e.message; t._touch(); }
      pushTasks(true);
      return { ok: true, id: t.id };
    } catch (e) {
      return { ok: false, msg: e.message };
    }
  });

  ipcMain.handle('task:add', async (_e, { urls, dir }) => {
    const out = [];
    const list = (Array.isArray(urls) ? urls : String(urls || '').split('\n'))
      .map((s) => s.trim()).filter((s) => /^(https?:\/\/|ftp:\/\/|magnet:\?|thunder:\/\/|ed2k:\/\/)/i.test(s));
    for (const u of list) {
      const real = decodeThunder(u);
      if (!real) { out.push({ url: u, ok: false, msg: '暂不支持此链接类型' }); continue; }
      const t = manager.add(real, dir || currentDir());
      if (!t) { out.push({ url: u, ok: false, msg: '链接无效' }); continue; }
      if (t.source === 'bt') {
        try { await aria2.add(t); } catch (e) { t.state = 'error'; t.error = e.message; t._touch(); }
      }
      out.push({ url: u, ok: true, id: t.id });
    }
    pushTasks(true);
    return out;
  });

  ipcMain.handle('task:pause', (_e, id) => {
    const t = manager.get(id);
    if (t && t.source === 'bt') aria2.pause(t);
    manager.pause(id);
    pushTasks(true);
  });

  ipcMain.handle('task:resume', (_e, id) => {
    const t = manager.get(id);
    if (t && t.source === 'bt') { aria2.resume(t); t._touch(); pushTasks(true); return; }
    manager.resume(id);
    pushTasks(true);
  });

  ipcMain.handle('task:remove', (_e, { id, deleteFile }) => {
    const t = manager.get(id);
    if (t && t.source === 'bt') aria2.remove(t);
    manager.remove(id, deleteFile);
    pushTasks(true);
  });

  ipcMain.handle('task:open', (_e, id) => {
    const t = manager.get(id);
    if (!t || !t.filePath) return '文件不存在';
    shell.openPath(t.filePath);
    return '';
  });

  ipcMain.handle('task:folder', (_e, id) => {
    const t = manager.get(id);
    if (!t) return;
    if (t.filePath && fs.existsSync(t.filePath)) shell.showItemInFolder(t.filePath);
    else shell.openPath(t.dir || currentDir());
  });

  ipcMain.handle('task:copyUrl', (_e, id) => {
    const t = manager.get(id);
    if (t) { clipboard.writeText(t.url); muteClipboard(t.url); }
  });

  ipcMain.handle('opts:set', (_e, opts) => {
    if (typeof opts.limit === 'number') manager.setLimit(opts.limit * 1024);
    if (typeof opts.concurrency === 'number') manager.setConcurrency(opts.concurrency);
    if (typeof opts.threads === 'number') manager.setThreads(opts.threads);
    pushTasks(true);
    return true;
  });

  ipcMain.handle('opts:setDir', (_e, dir) => {
    if (!dir) return false;
    manager.setDefaultDir(dir);
    pushTasks(true);
    return true;
  });

  /* 发送到桌面快捷方式 */
  ipcMain.handle('task:shortcut', (_e, id) => {
    const t = manager.get(id);
    if (!t) return { ok: false, msg: '任务不存在' };
    if (!t.filePath || !fs.existsSync(t.filePath)) return { ok: false, msg: '文件还不存在，下载完成后再试' };
    try {
      const desktop = app.getPath('desktop');
      const base = path.basename(t.filePath);
      const lnkName = base.replace(/\.[^.]+$/, '') + '.lnk';
      const lnkPath = path.join(desktop, lnkName);
      const ok = shell.writeShortcutLink(lnkPath, 'create', {
        target: t.filePath,
        description: base,
        cwd: path.dirname(t.filePath),
      });
      return ok ? { ok: true, msg: lnkPath } : { ok: false, msg: '创建快捷方式失败' };
    } catch (e) {
      return { ok: false, msg: e.message };
    }
  });

  /* 复制文件路径 */
  ipcMain.handle('task:copyPath', (_e, id) => {
    const t = manager.get(id);
    if (t && t.filePath) { clipboard.writeText(t.filePath); muteClipboard(t.filePath); return true; }
    return false;
  });

  /* 重新下载（保留原任务，新建一个） */
  ipcMain.handle('task:redownload', async (_e, id) => {
    const t = manager.get(id);
    if (!t) return null;
    const n = manager.add(t.url, t.dir, { limit: t.ownLimiter.bps });
    if (n && n.source === 'bt') {
      try { await aria2.add(n); } catch (e) { n.state = 'error'; n.error = e.message; n._touch(); }
    }
    pushTasks(true);
    return n ? n.id : null;
  });

  /* 单任务限速 */
  ipcMain.handle('task:setLimit', (_e, { id, limit }) => {
    const ok = manager.setTaskLimit(id, (limit || 0) * 1024);
    pushTasks(true);
    return ok;
  });

  /* 设置项 */
  ipcMain.handle('opts:setSettings', (_e, patch) => {
    manager.setSettings(patch || {});
    if (patch && typeof patch.autoStart === 'boolean') applyAutoStart(patch.autoStart);
    if (patch && typeof patch.hotkey === 'string') {
      const ok = registerHotkey(patch.hotkey);
      if (!ok) return { ok: false, msg: '热键被占用，换个组合试试' };
    }
    if (patch && typeof patch.clipboardWatch === 'boolean') {
      if (patch.clipboardWatch) startClipboardWatch(); else stopClipboardWatch();
    }
    pushTasks(true);
    return { ok: true };
  });

  ipcMain.handle('all:pause', () => pauseAllTasks());
  ipcMain.handle('all:resume', () => resumeAllTasks());
  ipcMain.handle('list:clearDone', () => { manager.clearCompleted(); pushTasks(true); });

  ipcMain.handle('dialog:pickDir', async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'] });
    return r.canceled ? '' : r.filePaths[0];
  });
  ipcMain.handle('shell:openPath', (_e, p) => { if (p) shell.openPath(p); });

  ipcMain.on('win:min', () => win && win.minimize());
  ipcMain.on('win:max', () => {
    if (!win) return;
    win.isMaximized() ? win.unmaximize() : win.maximize();
  });
  ipcMain.on('win:close', () => {
    if (!win) return;
    if (manager && manager.settings.closeToTray === false) {
      app.isQuitting = true;
      app.quit();
    } else {
      win.hide();
    }
  });
  ipcMain.on('win:quit', () => { app.isQuitting = true; app.quit(); });
}

/* thunder:// 链接解析（Base64） */
function decodeThunder(u) {
  if (/^thunder:\/\//i.test(u)) {
    try {
      let b = u.replace(/^thunder:\/\//i, '').replace(/=$/, '');
      const s = Buffer.from(b, 'base64').toString('utf8');
      if (/^[a-z]{2,6}:\/\//i.test(s)) return s;
      const m = /AA([\s\S]+)ZZ/.exec(s);
      if (m) {
        const real = Buffer.from(m[1], 'base64').toString('utf8');
        if (real) return real;
      }
    } catch (_) {}
    return '';
  }
  if (/^ed2k:\/\//i.test(u)) return ''; // 电驴协议未内置
  return u;
}

/* 命令行/magnet 协议传入的链接 */
function handleProtocolArgv(argv) {
  const urls = (argv || []).filter((a) => /^(https?:\/\/|magnet:\?|thunder:\/\/)/i.test(a));
  for (const u of urls) {
    const real = decodeThunder(u);
    if (!real) continue;
    const t = manager.add(real, currentDir());
    if (t && t.source === 'bt') aria2.add(t).catch((e) => { t.state = 'error'; t.error = e.message; t._touch(); });
    showWindow();
    pushTasks(true);
  }
}

/* ---------- 启动 ---------- */
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => {
    showWindow();
    handleProtocolArgv(argv);
  });

  /* 从绿色版(中文目录)迁移任务记录到新的固定目录 */
  function migrateLegacyStore() {
    try {
      const appData = app.getPath('appData');
      const target = path.join(appData, 'liuguang-downloader', 'tasks.json');
      const legacyCandidates = [
        path.join(appData, '闪雷下载', 'tasks.json'),
        path.join(appData, 'shanglei-downloader', 'tasks.json'),
      ];
      for (const legacy of legacyCandidates) {
        if (fs.existsSync(legacy) && !fs.existsSync(target)) {
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.copyFileSync(legacy, target);
          break;
        }
      }
    } catch (_) {}
  }

  app.whenReady().then(async () => {
    migrateLegacyStore();
    manager = new DownloadManager({ storeFile: storePath(), defaultDir: systemDownloadDir() });
    aria2 = new Aria2Service({ binPath: aria2Bin(), downloadDir: systemDownloadDir() });

    const emit = () => pushTasks();
    manager.on('change', emit);
    setInterval(() => pushTasks(), 1000);

    setupIpc();
    createWindow();
    createTray();
    setTimeout(async () => {
      manager.autostart();
      // 上次未完成的 BT 任务重新挂回内核（只恢复自动型状态，不动用户手动暂停的）
      for (const t of manager.tasks.values()) {
        if (t.source !== 'bt') continue;
        if (!['waiting', 'connecting', 'downloading'].includes(t.state)) continue;
        t.state = 'waiting';
        try { await aria2.add(t); } catch (e) { /* 内核未就绪时静默 */ }
      }
    }, 1500);


    // 设置恢复
    const st = manager.settings;
    applyAutoStart(st.autoStart);
    registerHotkey(st.hotkey);
    if (st.clipboardWatch) startClipboardWatch();
    // 托盘菜单里的实时状态：每 3 秒重建一次
    setInterval(() => refreshTrayMenu(), 3000);

    // 启动时带 --hidden 就只留托盘
    if (process.argv.includes('--hidden') && win) win.hide();

    // 打开时若有从浏览器/其他程序传入的链接
    handleProtocolArgv(process.argv);


    app.on('activate', () => { if (!win) createWindow(); });
  });

  app.on('before-quit', () => {
    try { globalShortcut.unregisterAll(); } catch (_) {}
    stopClipboardWatch();
    try { manager && manager.save(); } catch (_) {}
    try { aria2 && aria2.stop(); } catch (_) {}
  });

  app.on('window-all-closed', () => { /* 保持托盘常驻 */ });
}