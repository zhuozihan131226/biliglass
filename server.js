/**
 * B站视频提取服务 — 零依赖 Node HTTP 服务
 *
 *   GET /api/parse?url=...            解析链接 → 视频信息 + 分P + 清晰度
 *   GET /api/qualities?bvid&cid       查询某一分P的可用清晰度
 *   GET /api/download?bvid&cid&qn     下载 MP4（durl 直出 或 DASH+ffmpeg 合并）
 *   GET /api/image?url=               图片代理（封面 / 头像）
 *   GET /                             静态前端
 */
const http = require('http');
const https = require('https');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { URL } = require('url');

const PORT = Number(process.env.PORT) || 3210;
const HOST = process.env.HOST || '127.0.0.1';
const PUBLIC_DIR = path.join(__dirname, 'public');
const TMP_DIR = path.join(os.tmpdir(), 'bili-liquid-glass');

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const REFERER = 'https://www.bilibili.com/';
const ORIGIN = 'https://www.bilibili.com';

/* ------------------------------------------------------------------ utils */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

/** B 站 API 统一请求头 */
function biliHeaders(cookie) {
  const h = {
    'User-Agent': UA,
    Referer: REFERER,
    Origin: ORIGIN,
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    // 匿名态下带上 buvid，避免部分接口风控
    Cookie: `buvid3=${randomBuvid()}; b_nut=${Math.floor(Date.now() / 1000)}`,
  };
  if (cookie) h.Cookie = `${h.Cookie}; ${cookie}`;
  return h;
}

function randomBuvid() {
  const hex = () =>
    Math.floor(Math.random() * 0x10000)
      .toString(16)
      .padStart(4, '0')
      .toUpperCase();
  return `${hex()}${hex()}-${hex()}-${hex()}-${hex()}-${hex()}${hex()}${hex()}`;
}

/** 带超时的 https GET，返回 Buffer */
function httpsGet(url, { headers = {}, timeout = 20000, range } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const opts = {
      method: 'GET',
      hostname: u.hostname,
      port: u.port || 443,
      path: u.pathname + u.search,
      headers: { ...headers },
    };
    if (range) opts.headers.Range = range;

    const req = https.request(opts, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.setTimeout(timeout, () => {
      req.destroy(new Error('请求超时'));
    });
    req.on('error', reject);
    req.end();
  });
}

async function biliApi(url, cookie) {
  const { status, body } = await httpsGet(url, { headers: biliHeaders(cookie) });
  if (status !== 200) throw new AppError(502, `B站接口返回 HTTP ${status}`);
  let json;
  try {
    json = JSON.parse(body.toString('utf8'));
  } catch {
    throw new AppError(502, 'B站接口返回了无法解析的内容');
  }
  if (json.code !== 0) {
    const msg = json.message || '未知错误';
    const map = {
      '-404': ['未找到该视频，请检查链接是否正确', 404],
      '62002': ['该视频不可见（可能已被删除或设为私有）', 403],
      '62003': ['该视频正在审核中', 403],
      '62004': ['该视频审核未通过', 403],
      '62012': ['该视频仅作者自己可见', 403],
      '-412': ['请求过于频繁，请稍后再试', 429],
    };
    // view 接口对不存在的稿件返回 -400，这里单独识别，避免提示"参数有误"
    const text2 =
      json.code === -400 && /view/.test(url) ? '未找到该视频，请确认 BV 号 / 链接是否正确' : null;
    const [text, status2] = text2
      ? [text2, 404]
      : map[String(json.code)] || [`B站接口错误：${msg}（${json.code}）`, 502];
    throw new AppError(status2, text);
  }
  return json.data;
}

class AppError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

/* ------------------------------------------------------- 输入链接 → 视频 ID */

/** 从任意字符串里抠出 bvid / aid，以及 ?p= 分P */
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

/** 解析用户输入：支持 b23.tv 短链、完整 URL、BV 号、av 号 */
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
  const allowed = /(^|\.)(b23\.tv|bilibili\.com|bilivideo\.com)$/i.test(host);
  if (!allowed) throw new AppError(400, '仅支持 B 站（bilibili.com / b23.tv）链接');

  // 跟随短链重定向
  const finalUrl = await new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = https.request(
      {
        method: 'GET',
        hostname: u.hostname,
        path: u.pathname + u.search,
        headers: { 'User-Agent': UA },
      },
      (res) => {
        const loc = res.headers.location;
        if (loc && res.statusCode >= 300 && res.statusCode < 400) {
          res.destroy();
          return resolve(new URL(loc, url).toString());
        }
        res.destroy();
        resolve(url);
      }
    );
    req.setTimeout(15000, () => req.destroy(new Error('短链解析超时')));
    req.on('error', reject);
    req.end();
  });

  const id = extractId(finalUrl);
  if (!id) throw new AppError(400, '短链未能解析出视频地址，请尝试粘贴完整链接');
  return id;
}

/* ------------------------------------------------------------ 清晰度 / 流 */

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

function pickVideo(dash, qn) {
  const vids = (dash.video || []).filter((v) => v.baseUrl || v.base_url);
  if (!vids.length) return null;
  // 优先 H.264（兼容性最好），其次 HEVC
  const sorted = [...vids].sort((a, b) => {
    const score = (v) => (/avc1/i.test(v.codecs || '') ? 0 : /hev1|hvc1/i.test(v.codecs || '') ? 1 : 2);
    if (score(a) !== score(b)) return score(a) - score(b);
    return (b.bandwidth || 0) - (a.bandwidth || 0);
  });
  const byQn = sorted.filter((v) => v.id === qn);
  if (byQn.length) return byQn[0];
  const lower = sorted.filter((v) => v.id <= qn).sort((a, b) => b.id - a.id);
  if (lower.length) return lower[0];
  return sorted.sort((a, b) => a.id - b.id)[0];
}

function pickAudio(dash) {
  const list = dash.audio || dash.dash_audio || [];
  const audios = list.filter((a) => a.baseUrl || a.base_url);
  if (!audios.length) return null;
  return [...audios].sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0))[0];
}

const urlOf = (o) => o.baseUrl || o.base_url;
const backupOf = (o) => {
  const b = o.backupUrl || o.backup_url;
  return b && b.length ? b[0] : null;
};

/**
 * 查询某一分P的可用清晰度。
 * 同时探测 durl(MP4 直出) 与 DASH(需 ffmpeg 合并) 两条通道。
 */
async function getQualities({ bvid, aid, cid }, cookie) {
  const base = new URL('https://api.bilibili.com/x/player/playurl');
  base.searchParams.set('cid', String(cid));
  base.searchParams.set('qn', '127');
  base.searchParams.set('fourk', '1');
  if (bvid) base.searchParams.set('bvid', bvid);
  else base.searchParams.set('avid', aid);

  // 通道 A：MP4 直出
  const mp4Url = new URL(base);
  mp4Url.searchParams.set('fnval', '1');
  mp4Url.searchParams.set('platform', 'html5');
  mp4Url.searchParams.set('high_quality', '1');
  let mp4 = null;
  try {
    mp4 = await biliApi(mp4Url.toString(), cookie);
  } catch {
    mp4 = null;
  }

  // 通道 B：DASH
  const dashUrl = new URL(base);
  dashUrl.searchParams.set('fnval', '4048');
  let dash = null;
  try {
    dash = await biliApi(dashUrl.toString(), cookie);
  } catch {
    dash = null;
  }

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
    // accept_quality 里的档位都可以按需请求直出 MP4
    qs.forEach((q, i) => {
      add(q, { mp4: true, label: descs[i] || QN_LABEL[q] || `${q}P` });
    });
    add(mp4.quality, { mp4: true, size: mp4.durl[0].size, label: descs[qs.indexOf(mp4.quality)] || QN_LABEL[mp4.quality] });
  }

  if (dash && dash.dash) {
    (dash.dash.video || []).forEach((v) => {
      const cur = map.get(v.id) || { qn: v.id, label: QN_LABEL[v.id] || `${v.id}P` };
      cur.dash = true;
      cur.width = v.width;
      cur.height = v.height;
      cur.fps = v.frameRate || v.frame_rate;
      cur.codecs = v.codecs;
      cur.label = QN_LABEL[v.id] || cur.label;
      map.set(v.id, cur);
    });
    if (dash.dash.audio) map.forEach((v) => (v.audio = true));
  }

  // 标注未登录限制
  const list = [...map.values()].sort((a, b) => b.qn - a.qn);
  const maxMp4 = list.filter((v) => v.mp4).reduce((m, v) => Math.max(m, v.qn), 0);
  const maxDash = list.filter((v) => v.dash).reduce((m, v) => Math.max(m, v.qn), 0);

  return {
    list,
    hasMp4: maxMp4 > 0,
    hasDash: maxDash > 0,
    ffmpeg: hasFfmpeg(),
    duration: (dash && dash.timelength) || (mp4 && mp4.timelength) || 0,
  };
}

/** 探测 ffmpeg 是否可用（缓存结果） */
let _ffmpeg = null;
function hasFfmpeg() {
  if (_ffmpeg !== null) return _ffmpeg;
  try {
    const r = require('child_process').spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    _ffmpeg = r.status === 0;
  } catch {
    _ffmpeg = false;
  }
  return _ffmpeg;
}

/* --------------------------------------------------------------- 视频信息 */

function fmtCount(n) {
  return Number(n || 0);
}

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
      view: fmtCount(stat.view),
      danmaku: fmtCount(stat.danmaku),
      reply: fmtCount(stat.reply),
      favorite: fmtCount(stat.favorite),
      coin: fmtCount(stat.coin),
      share: fmtCount(stat.share),
      like: fmtCount(stat.like),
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

/* ----------------------------------------------------------------- 下载 */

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

/** 代理远端文件到客户端，支持 Range */
function proxyStream(remoteUrl, req, res, { filename, inline, knownSize }) {
  const u = new URL(remoteUrl);
  const headers = {
    'User-Agent': UA,
    Referer: REFERER,
    Origin: ORIGIN,
    Accept: '*/*',
  };
  if (req.headers.range) headers.Range = req.headers.range;

  const upstream = https.request(
    { method: 'GET', hostname: u.hostname, path: u.pathname + u.search, headers },
    (up) => {
      if (up.statusCode >= 400) {
        up.destroy();
        if (!res.headersSent) sendJson(res, 502, { ok: false, error: `视频源返回 HTTP ${up.statusCode}` });
        return;
      }
      const out = {
        'Content-Type': 'video/mp4',
        'Accept-Ranges': 'bytes',
        'Content-Disposition': contentDisposition(filename, inline),
        'Cache-Control': 'no-store',
      };
      if (up.headers['content-length']) out['Content-Length'] = up.headers['content-length'];
      else if (knownSize && !req.headers.range) out['Content-Length'] = knownSize;
      if (up.headers['content-range']) out['Content-Range'] = up.headers['content-range'];

      res.writeHead(up.statusCode === 206 ? 206 : 200, out);
      up.pipe(res);
      up.on('error', () => res.destroy());
      res.on('close', () => up.destroy());
    }
  );
  upstream.setTimeout(30000, () => upstream.destroy(new Error('视频源连接超时')));
  upstream.on('error', (e) => {
    if (!res.headersSent) sendJson(res, 502, { ok: false, error: '连接视频源失败：' + e.message });
    else res.destroy();
  });
  upstream.end();
}

function downloadToFile(url, dest, cookie) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = https.request(
      {
        method: 'GET',
        hostname: u.hostname,
        path: u.pathname + u.search,
        headers: { 'User-Agent': UA, Referer: REFERER, Origin: ORIGIN },
      },
      (res) => {
        if (res.statusCode >= 400) {
          res.destroy();
          return reject(new AppError(502, `下载视频流失败（HTTP ${res.statusCode}）`));
        }
        const file = fs.createWriteStream(dest);
        res.pipe(file);
        file.on('finish', () => file.close(() => resolve()));
        file.on('error', reject);
        res.on('error', reject);
      }
    );
    req.setTimeout(60000, () => req.destroy(new Error('下载超时')));
    req.on('error', reject);
    req.end();
  });
}

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const p = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => {
      if (err.length < 4000) err += d.toString();
    });
    p.on('close', (code) => (code === 0 ? resolve() : reject(new AppError(500, 'ffmpeg 合并失败：' + err.slice(-400)))));
    p.on('error', (e) => reject(new AppError(500, 'ffmpeg 启动失败：' + e.message)));
  });
}

/** DASH → MP4（下载音视频轨后无损合并） */
async function dashToMp4({ bvid, aid, cid, qn }, cookie, res, filename, inline, req) {
  if (!hasFfmpeg()) throw new AppError(501, '服务器未安装 ffmpeg，无法合并高清晰度音视频轨');

  const u = new URL('https://api.bilibili.com/x/player/playurl');
  u.searchParams.set('cid', String(cid));
  u.searchParams.set('qn', String(qn));
  u.searchParams.set('fnval', '4048');
  u.searchParams.set('fourk', '1');
  if (bvid) u.searchParams.set('bvid', bvid);
  else u.searchParams.set('avid', aid);

  const data = await biliApi(u.toString(), cookie);
  const dash = data.dash;
  if (!dash) throw new AppError(502, '未获取到 DASH 视频流');

  const video = pickVideo(dash, qn);
  const audio = pickAudio(dash);
  if (!video) throw new AppError(502, '未找到可用视频轨');
  if (!audio) throw new AppError(502, '未找到可用音频轨');

  fs.mkdirSync(TMP_DIR, { recursive: true });
  const tag = `${cid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const vFile = path.join(TMP_DIR, `v-${tag}.m4s`);
  const aFile = path.join(TMP_DIR, `a-${tag}.m4s`);
  const oFile = path.join(TMP_DIR, `o-${tag}.mp4`);
  const cleanup = () => [vFile, aFile, oFile].forEach((f) => fs.rm(f, { force: true }, () => {}));

  try {
    await Promise.all([
      downloadToFile(urlOf(video), vFile, cookie).catch(async (e) => {
        const b = backupOf(video);
        if (!b) throw e;
        return downloadToFile(b, vFile, cookie);
      }),
      downloadToFile(urlOf(audio), aFile, cookie).catch(async (e) => {
        const b = backupOf(audio);
        if (!b) throw e;
        return downloadToFile(b, aFile, cookie);
      }),
    ]);

    await runFfmpeg([
      '-y', '-loglevel', 'error',
      '-i', vFile, '-i', aFile,
      '-map', '0:v:0', '-map', '1:a:0',
      '-c', 'copy', '-movflags', '+faststart',
      oFile,
    ]);

    const size = fs.statSync(oFile).size;
    const range = req.headers.range;
    const head = {
      'Content-Type': 'video/mp4',
      'Accept-Ranges': 'bytes',
      'Content-Disposition': contentDisposition(filename, inline),
      'Cache-Control': 'no-store',
    };

    if (range) {
      const m = /bytes=(\d*)-(\d*)/.exec(range);
      let start = m && m[1] ? parseInt(m[1], 10) : 0;
      let end = m && m[2] ? parseInt(m[2], 10) : size - 1;
      if (isNaN(start) || start >= size) start = 0;
      if (isNaN(end) || end >= size) end = size - 1;
      res.writeHead(206, {
        ...head,
        'Content-Range': `bytes ${start}-${end}/${size}`,
        'Content-Length': end - start + 1,
      });
      fs.createReadStream(oFile, { start, end }).pipe(res);
    } else {
      res.writeHead(200, { ...head, 'Content-Length': size });
      const stream = fs.createReadStream(oFile);
      stream.pipe(res);
      stream.on('close', cleanup);
      res.on('close', cleanup);
      return;
    }
    res.on('close', cleanup);
  } catch (e) {
    cleanup();
    throw e;
  }
}

/* ---------------------------------------------------------------- 路由 */

const IMG_HOSTS = /(^|\.)(hdslb\.com|bilivideo\.com|bilibili\.com)$/i;

async function handle(req, res, url) {
  const p = url.pathname;

  // ---------- 解析 ----------
  if (p === '/api/parse') {
    const input = url.searchParams.get('url') || '';
    const cookie = url.searchParams.get('cookie') || '';
    const id = await resolveInput(input);

    const viewUrl = new URL('https://api.bilibili.com/x/web-interface/view');
    if (id.bvid) viewUrl.searchParams.set('bvid', id.bvid);
    else viewUrl.searchParams.set('aid', id.aid);

    const data = await biliApi(viewUrl.toString(), cookie);
    const video = mapVideo(data);
    if (!video.pages.length) {
      video.pages = [{ cid: video.cid, page: 1, part: video.title, duration: video.duration }];
    }

    // 选定分P：URL 里的 ?p= 优先
    let page = video.pages.find((x) => x.page === id.page) || video.pages[0];

    const qualities = await getQualities({ bvid: video.bvid, aid: video.aid, cid: page.cid }, cookie).catch(() => ({
      list: [],
      hasMp4: false,
      hasDash: false,
      ffmpeg: hasFfmpeg(),
      duration: page.duration * 1000,
    }));

    return sendJson(res, 200, { ok: true, video, currentPage: page, qualities });
  }

  // ---------- 清晰度 ----------
  if (p === '/api/qualities') {
    const bvid = url.searchParams.get('bvid');
    const aid = url.searchParams.get('aid');
    const cid = url.searchParams.get('cid');
    if (!cid || (!bvid && !aid)) throw new AppError(400, '缺少 bvid/aid 或 cid');
    const q = await getQualities({ bvid, aid, cid }, url.searchParams.get('cookie') || '');
    return sendJson(res, 200, { ok: true, qualities: q });
  }

  // ---------- 下载 / 预览 ----------
  if (p === '/api/download') {
    const bvid = url.searchParams.get('bvid');
    const aid = url.searchParams.get('aid');
    const cid = url.searchParams.get('cid');
    const qn = Number(url.searchParams.get('qn')) || 64;
    const title = url.searchParams.get('title') || '';
    const part = url.searchParams.get('part') || '';
    const inline = url.searchParams.get('inline') === '1';
    const cookie = url.searchParams.get('cookie') || '';
    const prefer = url.searchParams.get('prefer') || 'auto'; // auto | mp4 | dash

    if (!cid || (!bvid && !aid)) throw new AppError(400, '缺少 bvid/aid 或 cid');

    const t = String(title || '').trim();
    const p = String(part || '').trim();
    // 分P名已包含在标题里（或相反）时不再重复拼接
    const redundant = !p || p === t || t.includes(p) || p.includes(t);
    const filename = sanitizeFilename(redundant ? t || `bilibili-${bvid || aid}` : `${t} - ${p}`) + '.mp4';

    // 先试 MP4 直出
    if (prefer !== 'dash') {
      const u = new URL('https://api.bilibili.com/x/player/playurl');
      u.searchParams.set('cid', String(cid));
      u.searchParams.set('qn', String(qn));
      u.searchParams.set('fnval', '1');
      u.searchParams.set('platform', 'html5');
      u.searchParams.set('high_quality', '1');
      u.searchParams.set('fourk', '1');
      if (bvid) u.searchParams.set('bvid', bvid);
      else u.searchParams.set('avid', aid);

      const data = await biliApi(u.toString(), cookie).catch(() => null);
      const durl = data && data.durl && data.durl[0];
      if (durl && (data.quality >= qn || prefer === 'mp4')) {
        const remote = durl.url || (durl.backup_url && durl.backup_url[0]);
        return proxyStream(remote, req, res, { filename, inline, knownSize: durl.size });
      }
    }

    // 退回 DASH + ffmpeg
    return dashToMp4({ bvid, aid, cid, qn }, cookie, res, filename, inline, req);
  }

  // ---------- 图片代理 ----------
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
    const { status, headers, body } = await httpsGet(u.toString(), {
      headers: { 'User-Agent': UA, Referer: REFERER },
    });
    if (status !== 200) throw new AppError(502, `图片获取失败（HTTP ${status}）`);
    res.writeHead(200, {
      'Content-Type': headers['content-type'] || 'image/jpeg',
      'Content-Length': body.length,
      'Cache-Control': 'public, max-age=86400',
    });
    return res.end(body);
  }

  if (p === '/api/health') {
    return sendJson(res, 200, { ok: true, ffmpeg: hasFfmpeg(), node: process.version });
  }

  // ---------- 静态文件 ----------
  if (p === '/' || p === '/index.html') {
    return serveStatic('index.html', res);
  }
  if (p.startsWith('/')) {
    const rel = decodeURIComponent(p.slice(1));
    if (rel.includes('..') || rel.startsWith('/')) throw new AppError(403, '禁止访问');
    const file = path.join(PUBLIC_DIR, rel);
    if (!file.startsWith(PUBLIC_DIR)) throw new AppError(403, '禁止访问');
    return serveStatic(rel, res);
  }

  throw new AppError(404, 'Not Found');
}

function serveStatic(rel, res) {
  const file = path.join(PUBLIC_DIR, rel);
  fs.readFile(file, (err, buf) => {
    if (err) return sendJson(res, 404, { ok: false, error: '文件不存在' });
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': buf.length,
      'Cache-Control': 'no-cache',
    });
    res.end(buf);
  });
}

/* ---------------------------------------------------------------- 启动 */

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  // 允许本机其它来源（如 IDE 的静态预览页）调用本服务
  const origin = req.headers.origin;
  if (origin && /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Range');
    res.setHeader(
      'Access-Control-Expose-Headers',
      'Content-Length, Content-Range, Content-Disposition, Accept-Ranges'
    );
    res.setHeader('Vary', 'Origin');
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return sendJson(res, 405, { ok: false, error: '仅支持 GET' });
  }
  Promise.resolve(handle(req, res, url)).catch((err) => {
    if (res.headersSent) return res.destroy();
    const status = err instanceof AppError ? err.status : 500;
    const msg = err instanceof AppError ? err.message : '服务器内部错误：' + (err && err.message);
    sendJson(res, status, { ok: false, error: msg });
  });
});

server.listen(PORT, HOST, () => {
  console.log(`\n  B站视频提取 · Liquid Glass`);
  console.log(`  ➜  http://${HOST}:${PORT}\n`);
  console.log(`  ffmpeg: ${hasFfmpeg() ? '已就绪（可合并 1080P 及以上）' : '未安装（仅支持 720P 及以下 MP4 直出）'}\n`);
});
