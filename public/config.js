/**
 * BiliGlass 运行时配置
 *
 * 部署到 GitHub Pages 后，页面本身是静态的，解析与下载要靠 Cloudflare Worker。
 * 把 Worker 的地址填到 apiBase 即可，例如：
 *
 *   window.BILIGLASS_CONFIG = { apiBase: 'https://biliglass-api.你的名字.workers.dev' };
 *
 * 留空时按顺序自动探测：当前站点 → 本机 http://127.0.0.1:3210（本地开发）。
 */
window.BILIGLASS_CONFIG = {
  apiBase: '',
};
