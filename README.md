# Video Work

React + FastAPI + yt-dlp 的网页版视频下载与字幕翻译工具。

```
浏览器 ──/api（REST + SSE）──> FastAPI ──> yt-dlp（Python 库）──> downloads/
```

## 功能

- 粘贴链接解析：标题、缩略图、时长、上传者、可用格式
- 全局下载目录：在解析卡片里设置一次，所有新任务自动下载到该目录（自动创建，留空使用后端默认目录）
- 自动最佳：自动选择最佳视频流 + 最佳音轨，需要时用 ffmpeg 合并；手动选择无音轨的视频格式时也会自动合并最佳音轨
- 画质预设：自动最佳 / 4K / 2K / 1080p / 720p / 480p / 360p
- 仅音频：MP3 192kbps / M4A 最佳质量
- 片段下载：只下载指定起止时间的视频段（格式 `HH:MM:SS` 或 `MM:SS`），HLS 优先走原生分片并发，速度接近完整下载
- 手动选择具体格式（分辨率、帧率、编码、文件大小）
- 浏览器 Cookie（Chrome / Edge / Firefox / Brave）+ 自定义 Referer / User-Agent
- 网络设置：默认直连（忽略代理地址、系统代理和 `HTTP(S)_PROXY` 环境变量）；关闭直连后可填写 HTTP / SOCKS5 代理，未填写则跟随系统代理
- HLS 下载器选择（自动 / 原生多分片 / ffmpeg）与分片并发数（1–32）
- 任务队列（默认同时下载 4 个，可用环境变量调整）、实时进度 / 速度 / ETA、取消任务、保存文件（可自定义文件名）
- 自定义文件夹：开始下载时输入名称，文件保存到下载目录下同名子文件夹
- 保存名称自动转简体：文件内名、文件夹名和浏览器另存名里的繁体标题会转为简体中文，英文和其他语言不受影响
- 下载完成提示音（短促“滴”声），提示里可直接打开下载目录（调用系统文件管理器）
- 下载记录：完成后持久保存链接和保存路径，删除任务或文件后记录仍保留；再次下载同一地址会先提示（m3u8 / m3u / mpd 地址忽略时效 token 比对），记录可单独删除
- 断点续传：暂停后保留临时文件，重新添加相同链接和格式会自动续传
- 暂停后可播放已下载部分（后端用 ffmpeg 将临时文件 remux 成可播放 MP4），也可下载原始部分文件
- 实时 yt-dlp 日志面板（下载时自动展开，可复制）
- 自动识别便携版 ffmpeg
- 字幕翻译：上传 SRT / VTT / ASS / SSA 字幕文件，调用本机 Ollama（默认 `hy-mt3:1.8b`）批量翻译，实时进度，可输出单语或双语 SRT（直接用于 PotPlayer）
- 网址管理：单页卡片流收录常用网址，支持一级分类（默认 5 个，可增删改）、置顶、多行备注、实时搜索（标题 / 网址 / 备注 / 分类）、新标签页打开、复制链接、重复链接提醒、自动抓取网页标题与 Favicon（本地缓存）、编辑时上传 / 粘贴截图作为悬停预览图，以及 JSON 导出 / 导入（合并或覆盖）

## 目录

```
data/        运行时数据（已在 .gitignore 中忽略）
  bookmarks.db  网址管理 SQLite（分类 + 网址）
  previews/     网址悬停预览图
  favicons/     Favicon 本地缓存
  tasks.json / history.json  下载任务与下载记录
backend/     FastAPI + yt-dlp 封装
  main.py        接口路由、SSE 进度
  downloader.py  解析、任务队列、下载
  history.py     下载记录持久化（history.json）
  subtitles.py   字幕解析与 Ollama 翻译任务
  paths.py       data 目录解析与旧数据迁移
  bookmarks.py   网址管理 SQLite 存储、抓标题 / 图标、导入导出接口
frontend/    Vite + React + TS + Tailwind + shadcn/ui
  src/components/url-manager.tsx  网址管理页面
```

## 1. 安装后端

```bash
cd backend
python -m venv .venv
source .venv/Scripts/activate        # Git Bash（PowerShell 用 .venv\Scripts\Activate.ps1）
pip install -r requirements.txt
```

## 2. 安装前端依赖

```bash
cd frontend
npm install
```

依赖版本已在 `package.json` 中声明（React 19 + Vite 6 + Tailwind 4 + Radix）。
想升级到更新的大版本时自行调整即可，shadcn 组件都已在 `src/components/ui/` 里，不依赖 CLI 生成。

## 3. 开发模式

终端 A：

```bash
cd backend
.venv/Scripts/python.exe -m uvicorn main:app --reload \
  --reload-exclude downloads --reload-exclude .venv --port 8000
```

终端 B：

```bash
cd frontend
npm run dev
```

打开 http://localhost:5173 。Vite 会把 `/api` 代理到 8000 端口。

> 注意：`--reload` 会在修改后端代码时重启服务。未完成的任务会在重启后自动续传，但下载长任务时建议去掉 `--reload`。

## 4. 生产模式（单进程）

```bash
cd frontend && npm run build
cd ../backend && .venv/Scripts/python.exe -m uvicorn main:app --port 8000
```

打开 http://127.0.0.1:8000 —— FastAPI 会自动托管 `frontend/dist`。

## 一键启动（Windows）

双击根目录的 `start-backend.bat`，或在终端里运行：

```bash
./start-backend.bat        # 同时启动后端 :8000 和前端 :5173（Windows Terminal 同一窗口两个标签页），就绪后自动打开浏览器
```

- 脚本会先结束本项目已有的前后端进程再重启，正在下载的任务会自动续传；只匹配本项目路径下的进程，不影响其他程序。
- 首次运行会自动创建 `backend/.venv` 并安装后端依赖；`frontend/node_modules` 不存在时自动执行 `npm install`。
- 后端默认端口 `8000`，可用 `PORT` 修改，例如 Git Bash：`PORT=8001 ./start-backend.bat`；前端固定 `5173`，Vite 代理会自动跟随 `PORT`。
- 同时下载任务数默认 4，可用 `VIDEO_WORK_MAX_CONCURRENCY` 覆盖（范围 1–16）。
- 前端地址是 http://localhost:5173，关闭对应标签页即停止该服务；未安装 Windows Terminal 时回退为两个独立窗口。

## ffmpeg

合并高清视频（视频流 + 音频流）和导出 MP3 都需要 ffmpeg。

本项目已内置便携版，放在 `backend/vendor/ffmpeg/bin/`，后端启动时自动识别，无需配置 PATH。
查找顺序：

1. `FFMPEG_LOCATION` 环境变量（可指向 `ffmpeg.exe` 或其所在目录）
2. `backend/vendor/ffmpeg/`（已内置）
3. 系统 PATH

换版本时直接替换 `backend/vendor/ffmpeg/bin/` 下的可执行文件即可。

## 字幕翻译

需要本机运行 Ollama（默认 `http://127.0.0.1:11434`）并已拉取翻译模型：

```bash
ollama pull hy-mt3:1.8b   # 默认模型；追求质量可换 hy-mt3:7b
```

在页面顶部切到「字幕翻译」，拖入或选择字幕文件即可：

- 支持 SRT / VTT / ASS / SSA；ASS / SSA 会先用内置 ffmpeg 转成 SRT（丢失样式，只保留文本和时间轴）。
- 按每批 12 条调用 Ollama `/api/chat`，逐条校验返回序号；模型漏行时自动逐条补翻，仍失败的条目保留原文。
- 输出统一为 UTF-8 SRT，可直接加载到 PotPlayer；可开启双语模式（每条先原文后译文）。
- 翻译任务在后台线程运行，切换页面不影响；进度通过 SSE 推送，可中途取消。

## 环境变量

| 变量 | 说明 | 默认 |
| --- | --- | --- |
| `VIDEO_WORK_DOWNLOAD_DIR` | 默认下载目录（全局目录留空时使用） | `backend/downloads` |
| `VIDEO_WORK_DATA_DIR` | 运行时数据目录（tasks / history / bookmarks / 预览图 / 图标） | 项目根目录 `data/` |
| `VIDEO_WORK_MAX_CONCURRENCY` | 同时下载的任务数（1–16） | `4` |
| `FFMPEG_LOCATION` | ffmpeg 路径或目录 | 从 PATH 查找 |
| `VIDEO_WORK_OLLAMA_URL` | Ollama 服务地址 | `http://127.0.0.1:11434` |
| `VIDEO_WORK_TRANSLATE_MODEL` | 字幕翻译默认模型 | `hy-mt3:1.8b` |

## 接口

```
GET    /api/health               运行状态（yt-dlp 版本、ffmpeg 是否可用）
POST   /api/parse                解析链接，返回元数据 + 格式列表
POST   /api/tasks                创建下载任务
POST   /api/tasks/{id}/retry     重新创建任务并续传
GET    /api/tasks                任务列表
GET    /api/tasks/{id}/events    SSE 实时进度
POST   /api/tasks/{id}/open-folder  在系统文件管理器中打开下载目录
GET    /api/tasks/{id}/file      下载成品文件（?filename= 自定义保存名）
GET    /api/tasks/{id}/preview.mp4  播放已下载部分
GET    /api/tasks/{id}/partial   下载原始部分文件（?filename= 自定义保存名）
DELETE /api/tasks/{id}           暂停任务
DELETE /api/tasks/{id}?purge=true&delete_files=true  删除任务及临时文件
GET    /api/history              下载记录（?url= 查询该地址是否下载过）
DELETE /api/history/{id}         删除下载记录（不删除文件）
POST   /api/history/{id}/open-folder  打开记录对应的下载目录
GET    /api/subtitles/models     本机已安装的 Ollama 模型
POST   /api/subtitles/jobs       上传字幕文件并创建翻译任务
GET    /api/subtitles/jobs/{id}  翻译任务状态
GET    /api/subtitles/jobs/{id}/events  SSE 翻译进度
GET    /api/subtitles/jobs/{id}/file    下载翻译后的 SRT
DELETE /api/subtitles/jobs/{id}  取消翻译（?purge=true 删除任务）
GET    /api/bookmarks            网址管理全量数据（分类 + 网址）
POST   /api/bookmarks            新增网址（重复 URL 返回 409 并提示所在分类）
PUT    /api/bookmarks/{id}       编辑网址（标题 / URL / 备注 / 分类 / 置顶）
DELETE /api/bookmarks/{id}       删除网址及预览图
GET    /api/bookmarks/export     导出 JSON 备份
POST   /api/bookmarks/import     导入 JSON 备份（mode=merge 或 replace）
POST   /api/bookmarks/fetch-title  抓取网页 <title> 与图标地址
GET    /api/bookmarks/favicon    获取 Favicon（本地缓存，失败回退）
PUT    /api/bookmarks/{id}/preview   上传 / 替换悬停预览图
GET    /api/bookmarks/{id}/preview   读取悬停预览图
DELETE /api/bookmarks/{id}/preview   删除悬停预览图
GET/POST /api/bookmarks/categories       分类列表 / 新增
PUT/DELETE /api/bookmarks/categories/{id}  分类重命名 / 删除（网址变为未分类）
```

## 网址管理

在页面顶部切到「网址管理」：

- 顶部搜索框自动聚焦，输入即过滤标题、URL、备注和分类；分类以横向标签筛选，置顶网址固定在最上方，其余网址按分类分组展示（未分类在最后）。
- 点击卡片标题在新标签页打开；卡片右侧按钮可置顶、复制链接、编辑、删除。
- 录入时粘贴 / 失焦 URL 会在标题为空时自动抓取网页标题，也可点「抓取标题」；URL 与已有记录重复时会在表单内和提交时提示所在分类。
- 编辑弹窗内可上传、拖拽或直接 Ctrl+V 粘贴截图作为预览图（非 GIF 会压缩到宽度 640px 以内），鼠标悬停卡片时显示预览图。
- 「导出 JSON」下载含分类与网址的备份文件；「导入」可选择合并（跳过已存在 URL）或覆盖全部。
- 数据保存在 `data/bookmarks.db`，预览图在 `data/previews/`，Favicon 缓存在 `data/favicons/`。旧版本位于 `backend/` 下的 `tasks.json`、`history.json` 会在首次启动时自动复制到 `data/`。

## 断点续传

- 取消、网络中断、下载失败时，未完成文件会保留在 `backend/downloads/.tmp-<hash>/`，不会删除。
- 暂停/失败的任务卡片会显示「播放已下载部分」和「保存原始部分」。播放时后端用 ffmpeg 把临时文件 remux 成 `preview.mp4`，浏览器可直接播放；HEVC 等浏览器不支持的编码建议用 VLC 打开下载的原始部分。
- 重新添加**相同链接和相同格式**的任务会自动尝试续传；HTTP 通过 Range，原生 HLS 通过 `.ytdl` 与分片状态文件。
- 同一链接 + 格式同一时间只允许一个任务，重复提交会返回 409。
- 「暂停」会立即终止 yt-dlp / ffmpeg 子进程；任务卡片上的「删除」会移除记录并清除临时文件（有未完成文件时会先确认）。
- 任务记录保存在 `data/tasks.json`：页面刷新、后端重启后任务列表自动恢复，任务卡片上显示原始下载链接。
- 后端启动时，状态为「排队中 / 下载中 / 处理中」的任务会**自动继续下载**；手动暂停或失败的任务保持暂停，点「继续下载」即可。
- 顶部输入框只用于添加新任务，已添加的任务不依赖输入框内容。
- ffmpeg 下载器（直播、强制 ffmpeg）不支持续传，重试会从头开始。
- 成功完成后临时目录自动清理；确认不需要续传时可以手动删除 `downloads/.tmp-*` 目录。

## 片段下载

- 在解析结果下方的「只下载片段」里填开始/结束时间，格式 `HH:MM:SS` 或 `MM:SS`。
- 只填开始 = 从开始时间下到结尾；只填结束 = 从开头下到结束时间。
- 优先使用**原生 HLS 片段下载**：解析 m3u8，只保留目标时间段对应的分片，再交给 yt-dlp 原生 HlsFD 多分片并发下载，速度接近完整下载。
- 以下情况自动回退到 ffmpeg `download_ranges`（单连接、较慢）：格式不是单一 HLS、需要音视频合流、直播流、AES-128 加密但没有 `pycryptodomex`、非常规清单等。
- 原生片段下载支持续传；ffmpeg 回退模式不支持续传。ffmpeg 不支持 SOCKS 代理，片段下载请使用 HTTP 代理。
- 输出的文件名会带时间范围后缀（如 `[00-10-00-00-20-00]`），不会和完整下载冲突。
- 直播流通常不支持时间段下载。
- ffmpeg 回退模式下，部分站点会把 HLS 分片伪装成 `.jpeg` 等非常规扩展名；程序会自动加上 `-allowed_extensions ALL -allowed_segment_extensions ALL -extension_picky 0`（绕过 ffmpeg 的多层扩展名安全检查）。
- 想让 AES-128 加密的 HLS 也走原生片段下载，可以安装 `pycryptodomex`。

## Cookie 说明

- 解析和下载都会带上高级选项里的 Cookie / Referer / User-Agent。
- Chrome 新版在 Windows 上有 App-Bound Encryption 限制，读取失败时可以改用 Edge / Firefox，或关闭 Chrome 后重试。
- Cookie 只在本机由 yt-dlp 读取，不经过任何服务器。

## 下载速度

- yt-dlp 原生的 HLS 下载器支持分片并发，默认并发数是 1；高级选项里调到 8–16 通常能显著提升 VOD m3u8 的下载速度。
- ffmpeg 下载器是单连接顺序拉流，速度通常接近实时（日志里 `speed=1.0x` 左右）；原生下载失败时再切到 ffmpeg。
- 直播流 yt-dlp 会强制使用 ffmpeg，速度受直播实时性限制，无法超过 1x。
- ytdlp.online 这类服务在服务器端下载，网络线路和缓存与本地直连不同；如果本地路由被 CDN 单连接限速，提高分片并发或走代理会更有效。
- 浏览器播放快不等于 yt-dlp 下载快：浏览器会多连接、预缓冲、自适应码率，而且可能走系统代理。应用默认直连；需要在高级选项里关闭「直连」才能使用填写（或系统）的代理，并可通过任务日志里的「网络：…」一行确认实际网络路径。
- ffmpeg 下载器不支持 SOCKS 代理；使用 SOCKS 时请把 HLS 下载器设为「原生」。

## 说明

- 任务卡片里的「日志」面板实时显示 yt-dlp 输出，最多保留最近 400 行，可一键复制；重复的调试行（如 Windows 文件锁提示）会自动去重，避免刷屏。
- 原生下载时每 2 秒输出一条进度日志，格式类似
  `[download] 42.3% (352.5MiB/800.0MiB) · 8.2MiB/s · 已用 00:42 · ETA 42s · 分片 12/35`。
- yt-dlp 的 ffmpeg 下载器不提供进度回调，后端改为监视临时文件大小，每秒输出
  `[download] 3.5MiB · 1.2MiB/s · 已用 00:12`；能拿到总大小时会改为
  `[download] 42.3% (3.5MiB/8.2MiB) · 1.2MiB/s · 已用 00:12`。
- 日志可能包含带签名的临时链接等请求细节，只在本地页面显示。
- 部分站点播放时会发出很多 `.ts`、`.m4s` 分片请求；请粘贴页面链接，或 Network 面板里完整的 `.m3u8` / `.mpd` 清单链接（含 `sk`、`se` 等参数），单个分片无法还原完整视频。
- 带 `se`、`expires` 等签名的清单链接会过期；解析失败时请重新从页面复制最新链接。
- 解析或下载出现 410 / 403 时，通常是签名链接失效、被一次性使用，或缺少页面 Referer / 浏览器 User-Agent / Cookie；请在高级选项补齐后重试。
- 任务记录持久化在 `data/tasks.json`（含 URL、Referer/User-Agent，已加入 `.gitignore`）。
- 使用 `--reload` 时，修改后端代码会重启服务，未完成的任务随后会自动续传；下载长任务时建议去掉 `--reload`。
- 单个任务按视频下载，暂不支持播放列表批量下载。
