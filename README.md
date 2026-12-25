# YouTube 解析（Cloudflare Pages + Worker）

根目录 `_worker.js` 处理 `/api/*`，`index.html` 是页面。不要把 Cookie、PO Token、合并口令写进仓库，只放在 Cloudflare Pages 的环境变量里（Settings → Environment variables，选加密）。改完变量后需要重新部署才会生效。

## 年龄限制 / 登录墙（`/api/yt-hd`）

YouTube 的 `playabilityStatus.status` 经常是 `LOGIN_REQUIRED`，但含义要看 `reason`：

- `Sign in to confirm you're not a bot`：机器人校验。接口仍返回原来的中文提示，并带 `code: "BOT_CHECK"`。
- `Sign in to confirm your age`、`This video may be inappropriate for some users`，或带 `desktopLegacyAgeGateReason`：需要已登录且过了年龄验证的会话。接口返回 `code: "LOGIN_REQUIRED"` 和单独的中文说明。

公开视频仍先走原来的匿名客户端（ANDROID_VR → IOS → ANDROID，带一次 visitorData 重试）。拿到 1080P 的 avc1 + 音频就立刻返回。如果只有 720P（或更低的渐进式 MP4），会把这个结果留下来，继续找更高的；后面的客户端如果撞上机器人墙，也不会把已经拿到的 720P 丢掉。

匿名客户端整轮都是机器人墙、而且一个直链都没有时，会按大约 0.4s、1s 的间隔再试两轮（IOS → ANDROID → ANDROID_VR，每次换一个 visitor）。这是为了应付数据中心 IP 上间歇性的 bot wall。年龄墙不会走这几次重试。

只有匿名结果还不到 1080P、并且配置了 Cookie 时，才带登录态再试，而且只请求会吃网页 Cookie 的客户端：MWEB、TVHTML5、WEB。Cookie 不会再发给 IOS / ANDROID / ANDROID_VR（那些客户端会返回没有 `playabilityStatus` 的空响应）。登录态请求会尽量沿用 Cookie 里 `PREF` 的 `hl` / `gl`。

### 只有 720P，或一直 BOT_CHECK

有些视频在 Cloudflare 出口上时好时坏：同一次解析里 IOS 可能给出 720P 自适应流，下一次所有匿名客户端都是 `Sign in to confirm you're not a bot`。接口在拿得到流时返回 `ok: true` 和真实的 `video.height`（例如 720），`capped: true` 表示没到 1080。页面按钮写的是这个高度，不再把所有失败都说成「没拿到 1080P」。

失败时看 `code`：

- `BOT_CHECK`：匿名客户端被当成机器人，720P 和 1080P 都没拿到。过一会再试。
- `LOGIN_REQUIRED`：年龄限制或登录墙。需要有效的 `YT_COOKIES`。
- `UNAVAILABLE`：别的不可播原因，`error` 里会带上 YouTube 的简短说明。

稳定拿到这类视频的 1080P，通常还要 player PO Token（不是媒体 URL 上的 `pot`）：

1. 用已登录浏览器，按 [yt-dlp PO Token 指南](https://github.com/yt-dlp/yt-dlp/wiki/PO-Token-Guide) 生成 **player** token，对应请求体里的 `serviceIntegrityDimensions.poToken`。
2. 在 Cloudflare Pages → Settings → Environment variables 添加加密变量 `YT_PO_TOKEN`（别名 `YT_POT`）。不要把 token 写进仓库，也不要填占位符。
3. 重新部署。`GET /api/diag` 的 `hasYtPoToken` 只有在变量去空白后非空时才是 `true`，响应里不会出现 token 本身。

| 变量 | 必填 | 作用 |
| --- | --- | --- |
| `YT_COOKIES` | 否 | 已登录 `youtube.com` 的 Cookie。别名 `YT_COOKIE`。 |
| `YT_PO_TOKEN` | 否 | InnerTube player 请求体里的 `serviceIntegrityDimensions.poToken`。别名 `YT_POT`。这是 player PO Token，不会自动加到 googlevideo 的 `pot` 参数上。 |

`YT_COOKIES` 接受三种写法：

1. 请求头：`VISITOR_INFO1_LIVE=...; LOGIN_INFO=...; SAPISID=...; __Secure-3PAPISID=...`
2. Netscape `cookies.txt`（含 `#HttpOnly_` 行）
3. `[{"name":"SAPISID","value":"..."}]`

浏览器登录一个已经通过年龄验证的 YouTube 账号，从任意 `youtube.com` 请求复制 Cookie。年龄墙至少要有 `LOGIN_INFO`，以及 `SAPISID` 或 `__Secure-3PAPISID`（Worker 会据此生成 `Authorization: SAPISIDHASH ...`）。`/api/diag` 只返回 `hasYtCookies` / `hasYtPoToken` 布尔值，不回传内容。

## 服务器合并（`/api/yt1080-start`）

页面上的「服务器合并」把指定清晰度的任务交给独立部署的 EC2 服务（yt-dlp + ffmpeg）。Worker 最多等待 15 秒接收创建任务的响应。

| 变量 | 必填 | 作用 |
| --- | --- | --- |
| `YT_MERGE_TOKEN` | 使用服务器合并时必填 | 与 EC2 `~/yt-merge/token.txt` 一致。只放在 Worker，不下发到浏览器。 |
| `YT_MERGE_BASE` | 否 | EC2 根地址，不要末尾斜杠。默认 `http://3-129-45-49.sslip.io:30002`。该地址使用明文传输，生产环境应配置受信任的 HTTPS 域名以保护口令。 |

源站 DNS 失败时，Cloudflare 会返回 HTTP 530 / error code 1016。Worker 改成中文 JSON（`code: "MERGE_ORIGIN_DOWN"`），说明去检查 `YT_MERGE_BASE`、`YT_MERGE_TOKEN` 和 EC2 进程。Worker 不能直接请求裸 IP（会被 Cloudflare 1003 拦截），地址要用主机名。

页面上的队列和服务器详情共用同域 `GET /api/server-status`。页面可见时每 20 秒获取一次状态，每分钟测一次 `/api/ping`，隐藏时暂停刷新。队列容量取自 `max_concurrent`，未知时省略。兼容旧客户端的 `GET /api/queue` 独立保留。两个状态接口在边缘缓存约 4 秒，口令只由 Worker 持有。

## 手机本地合并

解析结果上的「一键下载」通过 `/api/yt-hd` 查询音视频，再经 `/api/ytdl` 分段下载，在本地调用 FFmpeg 合并。高清查询总时限 24 秒，单次播放器与访客数据请求最多 6 秒。切换视频会取消上一轮查询。

本地合并按需加载 FFmpeg 核心 0.12.10。支持 WORKERFS 时，Worker 直接读取两个 Blob。较旧的核心会依次传入两个缓冲区。每轮结束时释放合并线程及临时 URL。大文件仍需为最终成品预留内存，设备内存有限时可选「服务器合并」。

## 本地检查

使用 Node.js 24 或更新版本。构建产物位于 `dist/`。测试使用本地 SQLite 和模拟上游，可选格式测试通过 `YTDLP` 环境变量或 PATH 查找本机安装的 yt-dlp。

```bash
npm ci
npm test
npm run build
```

## 暂停／继续下载

- 普通下载、浏览器音视频合并的下载阶段、服务器成品下载共用一个页面内会话。暂停会 abort 请求并取消读取流，让后端释放流名额；继续时重新检查人机通行证，用同一个视频／清晰度地址和 `Range` 从每段已收到的字节之后接收，不重新调用解析或创建合并任务。
- 同一时刻只运行一个下载会话。音视频共用控制器，分别最多 3 路、总共最多 6 路；取消会结束全部请求及等待。浏览器 FFmpeg 合并阶段不能暂停，暂停按钮隐藏。离开页面会提示，但刷新／关闭后的恢复**不支持**；已收数据只保存在内存中。
- 安全续传依赖源站返回 `206 + Content-Range` 和强 `ETag` 或 `Last-Modified`。缺少这些能力时明确禁用暂停，保留普通下载和取消；若恢复时范围被忽略、长度／校验变化或返回 416，停止并报错，不把不同文件或重复字节拼到一起。未知总长度的 200 响应仍可完整下载，但不提供暂停。
- `/api/yt1080-file` 透传 Range／If-Range 以及真实 206；非零范围优先复用同一版本 5 分钟内的文件头判定，否则另读最多约 512 KiB 的头部核对编码、校验值和长度。没有修改 EC2 合并服务本身，EC2 若不支持范围／校验头，页面不会假称支持续传。
- **额度规则不变**：继续不扣解析额度；下载任务仍受既有固定 2 小时时间桶、北京时间日边界、20 个任务／日及单任务 512 次请求限制。暂停跨越任务桶／日边界可能计为新的下载任务；链接或成品已失效不能凭前端恢复。不是无限期、无限次数续传。

本地流模拟覆盖中段暂停、音视频联动、重复继续、验证失败与重试、取消、字节一致性、真实 SQLite 租约释放和任务复用。合并／部署获批后，还需在真实浏览器验证中途暂停、闲置超过 5 分钟、继续时的 Range／206、最终文件音视频完整性；本地测试不替代生产验收。
