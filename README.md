# 流光（Liuguang）下载器

一个 Windows 桌面下载工具。HTTP 下载内核、界面、打包链路自研；磁力链和 BT 交给内置的 aria2 子进程处理。不依赖任何第三方下载客户端，也没有逆向或参考商业软件的代码。

- 平台：Windows x64
- 技术栈：Electron 33 + 原生 JS（无前端框架），NSIS 安装包
- 当前版本：v1.3.0
- 开发者：K2Ghost

## 功能

| 能力 | 说明 |
|---|---|
| 多线程分段 | HTTP Range 切片，默认 8 线程，可调 4 / 8 / 16 / 32 |
| 断点续传 | 分片记录已下载字节，暂停、关程序、重启后接着下 |
| 失败重试 | 单分片最多 5 次，指数退避 |
| 全局限速 | 令牌桶，1 / 2 / 5 / 10 / 20 MB/s |
| 单任务限速 | 右键单个任务独立限速，256KB/s ~ 10MB/s |
| 任务队列 | 同时任务数 1 / 2 / 3 / 5，其余排队 |
| 磁力链 / BT | aria2 1.37.0 子进程 + JSON-RPC 控制，随机端口避让占用 |
| thunder 链接 | `thunder://` Base64 自动解码成真实地址 |
| 剪贴板监视 | 复制链接自动提示，一键添加（可关） |
| 全局热键 | 可录制任意组合键呼出新建任务 |
| 拖拽建任务 | 链接文本、`.torrent` 文件直接拖进窗口 |
| 托盘常驻 | 关窗口不退出，托盘菜单看实时速度、暂停全部或退出 |
| 开机自启 | 可勾选，启动后静默进托盘 |
| 任务持久化 | 记录写入 `%APPDATA%\liuguang-downloader\tasks.json` |

## 代码结构

```
liuguang/
├── package.json
├── src/
│   ├── main/
│   │   ├── main.js      主进程：窗口、托盘、IPC、热键、剪贴板、链接解码、自启
│   │   ├── engine.js    HTTP 内核：分段、续传、重试、两级限速、落盘持久化
│   │   └── aria2.js     BT 内核：子进程管理 + JSON-RPC 客户端
│   ├── preload.js       contextBridge 安全桥
│   └── renderer/        index.html / style.css / app.js（无框架）
├── res/
│   ├── aria2/aria2c.exe aria2 1.37.0 win64 + LICENSE-aria2.txt
│   └── tray.png
├── build/
│   ├── installer.nsi    NSIS 安装脚本
│   ├── icon.ico / icon.png / tray.png
│   └── header.bmp / wizard.bmp
└── 使用说明.txt
```

## 本地构建

环境：Node 22、npm；Linux 下交叉打包不需要 wine（Electron 官方提供 win32 预编译包）。

```bash
# 1. 安装依赖
npm install

# 2. 产出解压目录 release/win-unpacked（目标为 dir，不依赖 wine）
npx electron-builder --win --x64

# 3. 用 NSIS 3.0+ 编译安装包（Linux 原生 makensis，无需 wine）
makensis build/installer.nsi
```

说明：electron-builder 自带的 NSIS 阶段依赖 wine 给卸载器打图标，这里只借用它产出的 `win-unpacked`；最终安装包由自写脚本 `build/installer.nsi` 编译，输出 `release/LiuGuang_Setup_1.3.0.exe`。

## 安装与卸载

- 双击安装包，向导里可自选目录，默认 `C:\Program Files\流光`；装完有桌面和开始菜单快捷方式。
- 卸载：控制面板 → 程序和功能 → 流光，或开始菜单里的卸载入口。卸载时可选择是否一并删除下载记录，已下载的文件不会被删。

## 数据与文件位置

| 内容 | 位置 |
|---|---|
| 下载文件默认目录 | 系统「下载」下的 `LiuGuangDL`（新建任务时可改） |
| 任务记录与配置 | `%APPDATA%\liuguang-downloader\tasks.json` |
| BT 内核 | 安装目录 `resources\res\aria2\aria2c.exe` |

## 开源许可与第三方组件

- 本仓库自研部分采用 MIT 许可证，见根目录 `LICENSE`。
- `res/aria2/` 下的 `aria2c.exe` 为 aria2 1.37.0（Windows x64），许可证 GPLv2+，版权归 aria2 原作者。本程序仅以子进程方式调用，未修改其源码，也未将其代码链接进自身进程。完整许可证文本见 `res/aria2/LICENSE-aria2.txt`，源码：https://github.com/aria2/aria2

## 不包含的能力

离线下载、云加速依赖服务端资源，纯本地软件不具备；没有内置播放器、上传分享，也没有浏览器插件接管。

## 版本记录

- **v1.3.0**：更名「流光」，青蓝紫流光主题界面；品牌图标改为流光曲线；补 aria2 开源许可证声明。
- **v1.2.0**：概览带（总速度大字 + 实时曲线）、状态标签、任务行层次控制、列表列头。
- **v1.1.0**：右键菜单、单任务限速、剪贴板监视、全局热键、拖拽建任务、开机自启、托盘实时速度、完成通知。
- **v1.0.0**：HTTP 分段下载、断点续传、重试、全局限速、任务队列、BT 子进程、托盘常驻。

![流光主界面](docs/screenshot-main.png)
