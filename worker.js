/**
 * BiliGlass 后端 — Cloudflare Worker
 *
 * 与本地版 server.js 接口保持一致，前端无需改动即可切换：
 *   GET /api/parse?url=...        解析链接 → 视频信息 + 分P + 清晰度
 *   GET /api/qualities?bvid&cid   查询某一分P的可用清晰度
 *   GET /api/download?bvid&cid&qn 下载 MP4（流式代理）
 *   GET /api/image?url=           图片代理
 *   GET /api/health               健康检查
 *
 * 部署：见 README 的「部署到 Cloudflare」一节
 */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const REFERER = 'https://www.bilibili.com/';

/** 公开工具，不使用 Cookie 鉴权，因此允许任意来源 */
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Range',
  'Access-Control-Expose-Headers':
    'Content-Length, Content-Range, Content-Disposition, Accept-Ranges',
};

const QN_LABEL = {
  6: '240P 极速',
  16: '360P 流畅',
  32: '480P 清晰',
  64: '720P 高清',
  74: '720P60',
  80: '1080P 高清',
  112: '1080P60',
  116: '1080P60',
  120: '4K 超清',
  125: 'HDR 真彩',
  126: '杜比视界',
  127: '8K 超高清',
};

/* ------------------------------------------------------------------ utils */

class AppError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...CORS },
  });
}

function biliHeaders(cookie) {
  const h = {
    'User-Agent': UA,
    Referer: REFERER,
    Origin: 'https://www.bilibili.com',
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
  };
  if (cookie) h.Cookie = cookie;
  return h;
}

/** 调 B 站接口并统一处理错误码 */
async function biliApi(url, cookie) {
  const res = await fetch(url, { headers: biliHeaders(cookie) });
  if (!res.ok) throw new AppError(502, `B站接口返回 HTTP ${res.status}`);

  let data;
  try {
    data = await res.json();
  } catch {
    throw new AppError(502, 'B站接口返回了无法解析的内容');
  }

  if (data.code !== 0) {
    const map = {
      '-404': ['未找到该视频，请检查链接是否正确', 404],
      '62002': ['该视频不可见（可能已被删除或设为私有）', 403],
      '62003': ['该视频正在审核中', 403],
      '62004': ['该视频审核未通过', 403],
      '62012': ['该视频仅作者自己可见', 403],
      '-412': ['请求过于频繁，请稍后再试', 429],
    };
    // view 接口对不存在的稿件返回 -400，单独识别，避免提示"参数有误"
    if (data.code === -400 && /web-interface\/view/.test(url)) {
      throw new AppError(404, '未找到该视频，请确认 BV 号 / 链接是否正确');
    }
    const [text, status] = map[String(data.code)] || [
      `B站接口错误：${data.message || '未知错误'}（${data.code}）`,
      502,
    ];
    throw new AppError(status, text);
  }
  return data.data;
}

/* ------------------------------------------------------- 输入链接 → 视频 ID */

function extractId(raw) {
  const s = String(raw || '').trim();
  if (!s) throw new AppError(400, '请输入 B 站视频链接');

  let page = null;
  const pMatch = s.match(/[?&]p=(\d+)/);
  if (pMatch) page = Number(pMatch[1]);

  const bv = s.match(/BV[0-9A-Za-z]{10}/);
  if (bv) return { bvid: bv[0], aid: null, page };

  const av = s.match(/(?:^|[^0-9a-zA-Z])av(\d{1,15})/i);
  if (av) return { bvid: null, aid: av[1], page };

  return null;
}

/** 支持 b23.tv 短链、完整 URL、BV 号、av 号 */
async function resolveInput(input) {
  const direct = extractId(input);
  if (direct) return direct;

  const s = String(input).trim();
  let url = s;
  if (/^b23\.tv\//i.test(s)) url = 'https://' + s;
  else if (/^(www\.)?bilibili\.com\//i.test(s)) url = 'https://' + s;

  if (!/^https?:\/\//i.test(url)) {
    throw new AppError(400, '无法识别该链接，请粘贴 B 站视频页地址、BV 号或 av 号');
  }

  let host;
  try {
    host = new URL(url).hostname;
  } catch {
    throw new AppError(400, '链接格式不正确');
  }
  if (!/(^|\.)(b23\.tv|bilibili\.com|bilivideo\.com)$/i.test(host)) {
    throw new AppError(400, '仅支持 B 站（bilibili.com / b23.tv）链接');
  }

  // Workers 的 fetch 默认跟随重定向，最终 URL 即真实地址
  try {
    const res = await fetch(url, { headers: { 'User-Agent': UA }, redirect: 'follow' });
    const id = extractId(res.url) || extractId(await res.text().catch(() => ''));
    if (id) return id;
  } catch {
    /* 落到下面的统一报错 */
  }
  throw new AppError(400, '短链未能解析出视频地址，请尝试粘贴完整链接');
}

/* ------------------------------------------------------------ 清晰度 */

function playUrl({ bvid, aid, cid, qn, fnval, cookie }) {
  const u = new URL('https://api.bilibili.com/x/player/playurl');
  u.searchParams.set('cid', String(cid));
  u.searchParams.set('qn', String(qn));
  u.searchParams.set('fourk', '1');
  if (bvid) u.searchParams.set('bvid', bvid);
  else u.searchParams.set('avid', aid);
  if (fnval === 1) {
    u.searchParams.set('fnval', '1');
    u.searchParams.set('platform', 'html5');
    u.searchParams.set('high_quality', '1');
  } else {
    u.searchParams.set('fnval', String(fnval));
  }
  return u.toString();
}

/**
 * 探测可用清晰度。
 * Workers 没有 ffmpeg，只能走 durl 直出通道；DASH 仅用于把可选档位列全。
 */
async function getQualities({ bvid, aid, cid }, cookie) {
  const [mp4, dash] = await Promise.all([
    biliApi(playUrl({ bvid, aid, cid, qn: 127, fnval: 1, cookie }), cookie).catch(() => null),
    biliApi(playUrl({ bvid, aid, cid, qn: 127, fnval: 4048, cookie }), cookie).catch(() => null),
  ]);

  const map = new Map();
  const add = (qn, extra) => {
    if (!qn) return;
    const cur = map.get(qn) || { qn, label: QN_LABEL[qn] || `${qn}P`, mp4: false, dash: false };
    Object.assign(cur, extra);
    map.set(qn, cur);
  };

  if (mp4 && mp4.durl && mp4.durl.length) {
    const qs = mp4.accept_quality && mp4.accept_quality.length ? mp4.accept_quality : [mp4.quality];
    const descs = mp4.accept_description || [];
    qs.forEach((q, i) => add(q, { mp4: true, label: descs[i] || QN_LABEL[q] || `${q}P` }));
    add(mp4.quality, {
      mp4: true,
      size: mp4.durl[0].size,
      label: descs[qs.indexOf(mp4.quality)] || QN_LABEL[mp4.quality],
    });
  }

  if (dash && dash.dash) {
    (dash.dash.video || []).forEach((v) => {
      const cur = map.get(v.id) || { qn: v.id, label: QN_LABEL[v.id] || `${v.id}P` };
      cur.dash = true;
      cur.width = v.width;
      cur.height = v.height;
      cur.fps = v.frameRate || v.frame_rate;
      cur.label = QN_LABEL[v.id] || cur.label;
      map.set(v.id, cur);
    });
  }

  const list = [...map.values()].sort((a, b) => b.qn - a.qn);
  // Worker 没有 ffmpeg，无法合并 DASH 音视频轨，只保留能真正下载的档位
  const usable = list.filter((v) => v.mp4);
  return {
    list: usable,
    hasMp4: usable.length > 0,
    hasDash: list.some((v) => v.dash),
    ffmpeg: false,
    duration: (dash && dash.timelength) || (mp4 && mp4.timelength) || 0,
  };
}

/* ------------------------------------------------------------ 视频信息 */

function mapVideo(data) {
  const owner = data.owner || {};
  const stat = data.stat || {};
  return {
    bvid: data.bvid,
    aid: data.aid,
    cid: data.cid,
    title: data.title,
    desc: (data.desc || '').trim(),
    pic: data.pic ? data.pic.replace(/^http:/, 'https:') : null,
    pubdate: data.pubdate,
    duration: data.duration,
    tname: data.tname,
    copyright: data.copyright,
    dimension: data.dimension,
    owner: {
      mid: owner.mid,
      name: owner.name,
      face: owner.face ? owner.face.replace(/^http:/, 'https:') : null,
      url: owner.mid ? `https://space.bilibili.com/${owner.mid}` : null,
    },
    stat: {
      view: Number(stat.view || 0),
      danmaku: Number(stat.danmaku || 0),
      reply: Number(stat.reply || 0),
      favorite: Number(stat.favorite || 0),
      coin: Number(stat.coin || 0),
      share: Number(stat.share || 0),
      like: Number(stat.like || 0),
    },
    pages: (data.pages || []).map((p) => ({
      cid: p.cid,
      page: p.page,
      part: p.part,
      duration: p.duration,
      dimension: p.dimension,
    })),
  };
}

/* ------------------------------------------------------------------ 下载 */

function sanitizeFilename(name) {
  return (
    String(name || 'bilibili-video')
      .replace(/[\\/:*?"<>|\r\n\t]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120) || 'bilibili-video'
  );
}

function contentDisposition(filename, inline) {
  const ascii = filename.replace(/[^\x20-\x7E]/g, '_');
  const type = inline ? 'inline' : 'attachment';
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

async function handleDownload(url, request) {
  const bvid = url.searchParams.get('bvid');
  const aid = url.searchParams.get('aid');
  const cid = url.searchParams.get('cid');
  const qn = Number(url.searchParams.get('qn')) || 64;
  const title = (url.searchParams.get('title') || '').trim();
  const part = (url.searchParams.get('part') || '').trim();
  const inline = url.searchParams.get('inline') === '1';
  const cookie = url.searchParams.get('cookie') || '';

  if (!cid || (!bvid && !aid)) throw new AppError(400, '缺少 bvid/aid 或 cid');

  // 分P名已包含在标题里（或相反）时不再重复拼接
  const redundant = !part || part === title || title.includes(part) || part.includes(title);
  const filename =
    sanitizeFilename(redundant ? title || `bilibili-${bvid || aid}` : `${title} - ${part}`) + '.mp4';

  const data = await biliApi(playUrl({ bvid, aid, cid, qn, fnval: 1, cookie }), cookie);
  const durl = data && data.durl && data.durl[0];
  if (!durl) {
    throw new AppError(502, '未获取到可直接下载的 MP4 流。Worker 版本不含 ffmpeg，仅支持 720P 及以下');
  }

  const remote = durl.url || (durl.backup_url && durl.backup_url[0]);
  const headers = { 'User-Agent': UA, Referer: REFERER, Origin: 'https://www.bilibili.com' };
  if (request.headers.get('range')) headers.Range = request.headers.get('range');

  const up = await fetch(remote, { headers, redirect: 'follow' });
  if (!up.ok) throw new AppError(502, `视频源返回 HTTP ${up.status}`);

  const out = new Headers({
    'Content-Type': 'video/mp4',
    'Accept-Ranges': 'bytes',
    'Content-Disposition': contentDisposition(filename, inline),
    'Cache-Control': 'no-store',
    ...CORS,
  });
  const len = up.headers.get('content-length');
  const range = up.headers.get('content-range');
  if (len) out.set('Content-Length', len);
  if (range) out.set('Content-Range', range);

  return new Response(up.body, { status: up.status === 206 ? 206 : 200, headers: out });
}

/* ------------------------------------------------------------------ 路由 */

const IMG_HOSTS = /(^|\.)(hdslb\.com|bilivideo\.com|bilibili\.com)$/i;

async function handle(request) {
  const url = new URL(request.url);
  const p = url.pathname;

  if (p === '/api/health') {
    return json({ ok: true, ffmpeg: false, runtime: 'cloudflare-workers' });
  }

  if (p === '/api/parse') {
    const cookie = url.searchParams.get('cookie') || '';
    const id = await resolveInput(url.searchParams.get('url') || '');

    const viewUrl = new URL('https://api.bilibili.com/x/web-interface/view');
    if (id.bvid) viewUrl.searchParams.set('bvid', id.bvid);
    else viewUrl.searchParams.set('aid', id.aid);

    const video = mapVideo(await biliApi(viewUrl.toString(), cookie));
    if (!video.pages.length) {
      video.pages = [{ cid: video.cid, page: 1, part: video.title, duration: video.duration }];
    }

    // URL 里的 ?p= 优先
    const page = video.pages.find((x) => x.page === id.page) || video.pages[0];
    const qualities = await getQualities({ bvid: video.bvid, aid: video.aid, cid: page.cid }, cookie).catch(
      () => ({ list: [], hasMp4: false, hasDash: false, ffmpeg: false, duration: page.duration * 1000 })
    );

    return json({ ok: true, video, currentPage: page, qualities });
  }

  if (p === '/api/qualities') {
    const bvid = url.searchParams.get('bvid');
    const aid = url.searchParams.get('aid');
    const cid = url.searchParams.get('cid');
    if (!cid || (!bvid && !aid)) throw new AppError(400, '缺少 bvid/aid 或 cid');
    const q = await getQualities({ bvid, aid, cid }, url.searchParams.get('cookie') || '');
    return json({ ok: true, qualities: q });
  }

  if (p === '/api/download') {
    return handleDownload(url, request);
  }

  if (p === '/api/image') {
    const target = url.searchParams.get('url');
    if (!target) throw new AppError(400, '缺少 url');
    let u;
    try {
      u = new URL(target);
    } catch {
      throw new AppError(400, 'url 无效');
    }
    if (!/^https?:$/.test(u.protocol) || !IMG_HOSTS.test(u.hostname)) {
      throw new AppError(403, '仅允许代理 B 站图片资源');
    }
    const res = await fetch(u.toString(), { headers: { 'User-Agent': UA, Referer: REFERER } });
    if (!res.ok) throw new AppError(502, `图片获取失败（HTTP ${res.status}）`);
    const out = new Headers({
      'Content-Type': res.headers.get('content-type') || 'image/jpeg',
      'Cache-Control': 'public, max-age=86400',
      ...CORS,
    });
    const len = res.headers.get('content-length');
    if (len) out.set('Content-Length', len);
    return new Response(res.body, { status: 200, headers: out });
  }

  throw new AppError(404, 'Not Found');
}

export default {
  async fetch(request) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS });
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return json({ ok: false, error: '仅支持 GET' }, 405);
    }
    try {
      return await handle(request);
    } catch (err) {
      const status = err instanceof AppError ? err.status : 500;
      const msg = err instanceof AppError ? err.message : '服务器内部错误：' + (err && err.message);
      return json({ ok: false, error: msg }, status);
    }
  },
};
