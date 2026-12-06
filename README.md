# BiliGlass

输入 B 站视频链接，提取标题、简介、UP 主信息，并下载 MP4。Apple Liquid Glass 风格界面。

## 两种用法

| | 本地版 | 云端版 |
|---|---|---|
| 运行方式 | `node server.js` | GitHub Pages + Cloudflare Workers |
| 最高清晰度 | 1080P 及以上（需 ffmpeg） | 720P |
| 是否需要装环境 | 需要 Node.js | 不需要，打开网址即可 |

## 本地运行

```bash
node server.js
# 打开 http://127.0.0.1:3210
```

零依赖，无需 `npm install`。装了 ffmpeg 可解锁 1080P 及以上（无损合并音视频轨）。

支持粘贴完整链接、BV 号、av 号、b23.tv 短链。

## 部署到云端

前端是静态页面，解析和下载必须由服务端代发请求（B 站 API 不返回 CORS 头，浏览器无法直连），所以需要两块：GitHub Pages 放前端，Cloudflare Workers 放后端。两者都免费。

### 1. 部署后端到 Cloudflare Workers

1. 注册并登录 [dash.cloudflare.com](https://dash.cloudflare.com)
2. 左侧 **Compute (Workers) → Workers & Pages → Create → Worker**，起个名字（如 `biliglass-api`），点 Deploy
3. 进入 Worker → **Edit code**，把本仓库 `worker.js` 的全部内容粘贴进去，点 **Deploy**
4. 记下 Worker 的地址，形如 `https://biliglass-api.你的名字.workers.dev`

### 2. 让前端指向后端

编辑 `public/config.js`，填入上一步的地址：

```js
window.BILIGLASS_CONFIG = {
  apiBase: 'https://biliglass-api.你的名字.workers.dev',
};
```

提交并推送，GitHub Pages 会自动重新发布。

### 3. 启用 GitHub Pages

仓库 **Settings → Pages**，Source 选 **GitHub Actions**。

发布完成后访问 `https://你的用户名.github.io/仓库名/`。

## 说明

- 云端版没有 ffmpeg，只能走 B 站直接给出的 MP4 流（720P 及以下）。要更高清晰度请用本地版。
- 未登录状态下 B 站本身就限制到 720P。「高级选项」可填入浏览器的 SESSDATA 解锁更高清晰度，它只存在你本机浏览器里。
- 所有解析与下载都由你自己的服务完成，视频流不经过任何第三方。
- 下载内容仅供个人学习与离线观看，未经授权请勿用于二次分发或商业用途。
