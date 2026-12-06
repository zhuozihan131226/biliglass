/* =========================================================
   BiliGlass 前端逻辑
   ========================================================= */
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const el = {
    urlInput: $('urlInput'),
    clearBtn: $('clearBtn'),
    extractBtn: $('extractBtn'),
    cookieInput: $('cookieInput'),
    advToggle: $('advToggle'),
    advanced: $('advanced'),
    status: $('status'),
    result: $('result'),
    cover: $('cover'),
    playBtn: $('playBtn'),
    durationBadge: $('durationBadge'),
    tname: $('tname'),
    bvid: $('bvid'),
    title: $('title'),
    authorLink: $('authorLink'),
    face: $('face'),
    authorName: $('authorName'),
    authorSub: $('authorSub'),
    stats: $('stats'),
    desc: $('desc'),
    copyDesc: $('copyDesc'),
    pageBlock: $('pageBlock'),
    pageSelect: $('pageSelect'),
    qualitySeg: $('qualitySeg'),
    downloadBtn: $('downloadBtn'),
    downloadLabel: $('downloadLabel'),
    previewBtn: $('previewBtn'),
    openBili: $('openBili'),
    progress: $('progress'),
    progressText: $('progressText'),
    progressPct: $('progressPct'),
    progressBar: $('progressBar'),
    progressSize: $('progressSize'),
    cancelBtn: $('cancelBtn'),
    playerModal: $('playerModal'),
    playerBackdrop: $('playerBackdrop'),
    playerClose: $('playerClose'),
    player: $('player'),
    playerTitle: $('playerTitle'),
    history: $('history'),
    historyGrid: $('historyGrid'),
    clearHistory: $('clearHistory'),
    themeToggle: $('themeToggle'),
    ffmpegStatus: $('ffmpegStatus'),
    toastHost: $('toastHost'),
  };

  /* ---------------------------------------------------------- 状态 */
  let video = null; // 当前视频
  let page = null; // 当前分P
  let qualities = null; // 清晰度列表
  let selectedQn = 0;
  let abortCtl = null;
  const HISTORY_KEY = 'biliglass.history.v1';
  const THEME_KEY = 'biliglass.theme';
  const COOKIE_KEY = 'biliglass.sessdata';

  /* ---------------------------------------------------------- 服务寻址 */

  /**
   * 页面可能不是由本服务直接提供的（GitHub Pages 静态页、IDE 静态预览）。
   * 探测顺序：config.js 里的 apiBase → 当前站点 → 本机默认端口。
   */
  let API_BASE = '';
  let apiReady = null; // 探测完成的 Promise，API 调用前先等它
  const LOCAL_FALLBACK = 'http://127.0.0.1:3210';
  const apiUrl = (p) => API_BASE + p;

  /**
   * 离线提示要分场景：本地开发给运行指引，公网访问者不该看到「运行 node server.js」。
   * 判定依据是本机回退地址是否同源 —— 页面由本地服务提供时才有意义。
   */
  const isLocalPage = (() => {
    try {
      const h = location.hostname;
      return h === 'localhost' || h === '127.0.0.1' || h === '' || location.protocol === 'file:';
    } catch {
      return false;
    }
  })();

  const OFFLINE_HINT = isLocalPage
    ? '连接不到后端服务。请在项目目录运行 node server.js，然后打开 http://127.0.0.1:3210'
    : '后端服务暂时不可用，请稍后重试。';

  const OFFLINE_FOOTER = isLocalPage ? '本地服务未启动' : '云端后端未就绪';

  async function detectApiBase() {
    const configured = (window.BILIGLASS_CONFIG && window.BILIGLASS_CONFIG.apiBase) || '';
    // 公网页面不该去探测访问者本机的端口：既会失败，也会把 127.0.0.1 的探测报错打进控制台
    const candidates = configured ? [configured] : isLocalPage ? ['', LOCAL_FALLBACK] : [''];

    for (const base of candidates) {
      try {
        const r = await fetch(base + '/api/health');
        if (r.ok) {
          API_BASE = base;
          return true;
        }
      } catch {}
    }

    // 都连不上：有配置就保留配置（便于报错时提示正确的部署状态）
    if (configured) API_BASE = configured;
    return false;
  }

  /* ---------------------------------------------------------- 工具 */

  const fmtDuration = (sec) => {
    sec = Number(sec) || 0;
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = Math.floor(sec % 60);
    const pad = (n) => String(n).padStart(2, '0');
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
  };

  const fmtCount = (n) => {
    n = Number(n) || 0;
    if (n >= 100000000) return (n / 100000000).toFixed(1).replace(/\.0$/, '') + '亿';
    if (n >= 10000) return (n / 10000).toFixed(1).replace(/\.0$/, '') + '万';
    return String(n);
  };

  const fmtSize = (bytes) => {
    if (!bytes || bytes <= 0) return '--';
    const u = ['B', 'KB', 'MB', 'GB'];
    let i = 0;
    let v = bytes;
    while (v >= 1024 && i < u.length - 1) {
      v /= 1024;
      i++;
    }
    return `${v.toFixed(i === 0 ? 0 : 1)} ${u[i]}`;
  };

  const fmtDate = (ts) => {
    if (!ts) return '';
    const d = new Date(ts * 1000);
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  };

  const imgProxy = (url) => (url ? apiUrl('/api/image?url=' + encodeURIComponent(url)) : '');

  /** 图片加载失败时退化为透明占位，避免出现破图 */
  const fallbackImg = (img) => {
    img.onerror = null;
    img.src =
      'data:image/svg+xml;charset=utf-8,' +
      encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="200"><rect width="320" height="200" fill="#dfe6f5"/><path d="M138 78v44l38-22z" fill="#a9b8d6"/></svg>'
      );
  };

  const escapeHtml = (s) =>
    String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function toast(msg) {
    const t = document.createElement('div');
    t.className = 'toast';
    t.textContent = msg;
    el.toastHost.appendChild(t);
    setTimeout(() => {
      t.classList.add('out');
      setTimeout(() => t.remove(), 380);
    }, 2400);
  }

  function setStatus(msg, isError) {
    el.status.textContent = msg || '';
    el.status.classList.toggle('error', !!isError);
  }

  function setLoading(on) {
    el.extractBtn.classList.toggle('loading', on);
    el.extractBtn.disabled = on;
    el.extractBtn.querySelector('.btn-label').textContent = on ? '解析中…' : '提取视频';
  }

  /* ---------------------------------------------------------- 主题 */

  function initTheme() {
    const saved = localStorage.getItem(THEME_KEY);
    const prefersDark = window.matchMedia && matchMedia('(prefers-color-scheme: dark)').matches;
    const theme = saved || (prefersDark ? 'dark' : 'light');
    document.documentElement.setAttribute('data-theme', theme);
  }

  el.themeToggle.addEventListener('click', () => {
    const cur = document.documentElement.getAttribute('data-theme');
    const next = cur === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    localStorage.setItem(THEME_KEY, next);
  });

  /* ---------------------------------------------------------- 解析 */

  async function api(path) {
    if (apiReady) await apiReady;
    let res;
    try {
      res = await fetch(apiUrl(path));
    } catch {
      // 网络层失败 = 服务没起来或地址不对
      throw new Error(OFFLINE_HINT);
    }
    let json;
    try {
      json = await res.json();
    } catch {
      throw new Error(`服务返回异常（HTTP ${res.status}）`);
    }
    if (!res.ok || !json.ok) throw new Error(json.error || `请求失败（HTTP ${res.status}）`);
    return json;
  }

  async function extract() {
    const input = el.urlInput.value.trim();
    if (!input) {
      setStatus('请先粘贴一个 B 站视频链接', true);
      el.urlInput.focus();
      return;
    }

    setLoading(true);
    setStatus('正在解析视频信息…');

    try {
      const cookie = el.cookieInput.value.trim();
      const qs = new URLSearchParams({ url: input });
      if (cookie) qs.set('cookie', `SESSDATA=${cookie}`);

      const data = await api('/api/parse?' + qs.toString());
      video = data.video;
      page = data.currentPage;
      qualities = data.qualities;

      // 记住 cookie（仅本机）
      if (cookie) localStorage.setItem(COOKIE_KEY, cookie);
      else localStorage.removeItem(COOKIE_KEY);

      renderVideo();
      renderPages();
      renderQualities();

      el.result.hidden = false;
      el.result.style.animation = 'none';
      void el.result.offsetWidth;
      el.result.style.animation = '';

      setStatus(`解析成功 · 共 ${video.pages.length} 个分P`);
      saveHistory(video, input);

      requestAnimationFrame(() => {
        el.result.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      });
    } catch (e) {
      setStatus(e.message || '解析失败', true);
    } finally {
      setLoading(false);
    }
  }

  /* ---------------------------------------------------------- 渲染 */

  function renderVideo() {
    el.cover.onerror = () => fallbackImg(el.cover);
    el.cover.src = imgProxy(video.pic);
    el.cover.alt = video.title;
    el.durationBadge.textContent = fmtDuration(page.duration || video.duration);
    el.tname.textContent = video.tname || '视频';
    el.bvid.textContent = video.bvid || `av${video.aid}`;
    el.title.textContent = video.title;
    el.title.title = video.title;

    el.face.onerror = () => {
      el.face.onerror = null;
      el.face.removeAttribute('src');
    };
    el.face.src = imgProxy(video.owner.face);
    el.face.alt = video.owner.name;
    el.authorName.textContent = video.owner.name || '未知作者';
    el.authorSub.textContent = 'UP 主 · ' + fmtDate(video.pubdate);
    el.authorLink.href = video.owner.url || '#';
    el.authorLink.hidden = !video.owner.url;

    const s = video.stat;
    const items = [
      ['播放', fmtCount(s.view)],
      ['弹幕', fmtCount(s.danmaku)],
      ['点赞', fmtCount(s.like)],
      ['投币', fmtCount(s.coin)],
      ['收藏', fmtCount(s.favorite)],
      ['分享', fmtCount(s.share)],
    ];
    el.stats.innerHTML = items
      .map(([k, v]) => `<div class="stat"><b>${escapeHtml(v)}</b><span>${k}</span></div>`)
      .join('');

    // 简介
    const desc = video.desc || '';
    el.desc.textContent = desc || '这个视频没有填写简介。';
    el.desc.classList.toggle('empty', !desc);

    // 长简介折叠
    const oldToggle = el.desc.parentElement.querySelector('.desc-toggle');
    if (oldToggle) oldToggle.remove();
    el.desc.classList.remove('expanded');
    el.desc.parentElement.classList.remove('desc-fade');

    if (desc.length > 150) {
      el.desc.parentElement.classList.add('desc-fade');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'link-btn desc-toggle';
      btn.textContent = '展开全部';
      btn.addEventListener('click', () => {
        const expanded = el.desc.classList.toggle('expanded');
        el.desc.parentElement.classList.toggle('expanded', expanded);
        btn.textContent = expanded ? '收起' : '展开全部';
      });
      el.desc.after(btn);
    }

    el.openBili.href = `https://www.bilibili.com/video/${video.bvid || 'av' + video.aid}`;
    if (video.pages.length > 1) el.openBili.href += `?p=${page.page}`;
  }

  function renderPages() {
    const multi = video.pages.length > 1;
    el.pageBlock.hidden = !multi;
    if (!multi) {
      el.pageSelect.innerHTML = '';
      return;
    }
    el.pageSelect.innerHTML = video.pages
      .map(
        (p) =>
          `<option value="${p.cid}" data-page="${p.page}" ${p.cid === page.cid ? 'selected' : ''}>P${p.page} · ${escapeHtml(
            p.part || '未命名'
          )}（${fmtDuration(p.duration)}）</option>`
      )
      .join('');
  }

  function renderQualities() {
    const list = (qualities && qualities.list) || [];
    if (!list.length) {
      el.qualitySeg.innerHTML = `<span class="seg-empty">暂无可用清晰度</span>`;
      selectedQn = 0;
      return;
    }

    // 优先选中：能直出 MP4 的最高档；否则最高档
    const mp4Top = list.find((q) => q.mp4);
    const chosen = mp4Top || list[0];
    selectedQn = chosen.qn;

    el.qualitySeg.innerHTML = list
      .map((q) => {
        const bits = [];
        // label 里已含分辨率时不再重复，只补帧率
        if (q.fps && Number(q.fps) > 30) bits.push(Math.round(Number(q.fps)) + '帧');
        const sub = q.mp4 ? '直出' : qualities.ffmpeg ? '合并' : '需 ffmpeg';
        return `<button type="button" class="seg-item" role="radio" aria-checked="${
          q.qn === selectedQn
        }" data-qn="${q.qn}" title="${escapeHtml(q.label || '')}">
          ${escapeHtml(q.label || q.qn + 'P')}
          <small>${bits.length ? escapeHtml(bits.join(' · ')) + ' · ' : ''}${sub}</small>
        </button>`;
      })
      .join('');

    el.qualitySeg.querySelectorAll('.seg-item').forEach((btn) => {
      btn.addEventListener('click', () => {
        selectedQn = Number(btn.dataset.qn);
        el.qualitySeg.querySelectorAll('.seg-item').forEach((b) => b.setAttribute('aria-checked', String(b === btn)));
      });
    });
  }

  /* ---------------------------------------------------------- 分P切换 */

  el.pageSelect.addEventListener('change', async () => {
    const opt = el.pageSelect.selectedOptions[0];
    const cid = Number(el.pageSelect.value);
    page = video.pages.find((p) => p.cid === cid) || page;
    el.durationBadge.textContent = fmtDuration(page.duration);

    try {
      const qs = new URLSearchParams({ cid: String(cid) });
      if (video.bvid) qs.set('bvid', video.bvid);
      else qs.set('aid', String(video.aid));
      const cookie = el.cookieInput.value.trim();
      if (cookie) qs.set('cookie', `SESSDATA=${cookie}`);

      const data = await api('/api/qualities?' + qs.toString());
      qualities = data.qualities;
      renderQualities();
      setStatus(`已切换到 P${opt.dataset.page} · ${page.part || ''}`);
    } catch (e) {
      setStatus(e.message, true);
    }
  });

  /* ---------------------------------------------------------- 下载 */

  function buildDownloadUrl(inline) {
    const qs = new URLSearchParams({
      cid: String(page.cid),
      qn: String(selectedQn || 64),
      title: video.title || '',
      part: page.part || '',
    });
    if (video.bvid) qs.set('bvid', video.bvid);
    else qs.set('aid', String(video.aid));
    if (inline) qs.set('inline', '1');
    const cookie = el.cookieInput.value.trim();
    if (cookie) qs.set('cookie', `SESSDATA=${cookie}`);
    return apiUrl('/api/download?' + qs.toString());
  }

  async function download() {
    if (!video || !page) return;
    if (apiReady) await apiReady;
    const url = buildDownloadUrl(false);
    const filename = `${video.title}${partSuffix(' - ')}`.replace(/[\\/:*?"<>|]/g, ' ').trim() + '.mp4';

    abortCtl = new AbortController();
    el.progress.hidden = false;
    el.downloadBtn.disabled = true;
    el.downloadLabel.textContent = '下载中…';
    setProgress(0, '正在连接视频源…', 0, 0);

    try {
      let res;
      try {
        res = await fetch(url, { signal: abortCtl.signal });
      } catch (e) {
        if (e.name === 'AbortError') throw e;
        throw new Error(OFFLINE_HINT);
      }
      if (!res.ok) {
        let msg = `下载失败（HTTP ${res.status}）`;
        try {
          const j = await res.json();
          if (j.error) msg = j.error;
        } catch {}
        throw new Error(msg);
      }

      const total = Number(res.headers.get('Content-Length')) || 0;
      const reader = res.body.getReader();
      const chunks = [];
      let loaded = 0;
      let lastTick = 0;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        loaded += value.length;
        const now = performance.now();
        if (now - lastTick > 80) {
          lastTick = now;
          setProgress(total ? (loaded / total) * 100 : 0, total ? '正在下载…' : '正在接收数据…', loaded, total);
        }
      }

      setProgress(100, '正在写入文件…', loaded, loaded || total);
      const blob = new Blob(chunks, { type: 'video/mp4' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 30000);

      setProgress(100, '下载完成', loaded, loaded);
      toast('已保存到下载文件夹');
      setTimeout(() => {
        el.progress.hidden = true;
      }, 2200);
    } catch (e) {
      if (e.name === 'AbortError') {
        setProgress(0, '已取消', 0, 0);
        setTimeout(() => (el.progress.hidden = true), 1200);
      } else {
        setProgress(0, e.message || '下载失败', 0, 0);
        setStatus(e.message || '下载失败', true);
      }
    } finally {
      el.downloadBtn.disabled = false;
      el.downloadLabel.textContent = '下载 MP4';
      abortCtl = null;
    }
  }

  function setProgress(pct, text, loaded, total) {
    const p = Math.max(0, Math.min(100, pct || 0));
    el.progressBar.style.width = p + '%';
    el.progressPct.textContent = total ? Math.round(p) + '%' : '';
    el.progressText.textContent = text;
    el.progressSize.textContent = total ? `${fmtSize(loaded)} / ${fmtSize(total)}` : loaded ? fmtSize(loaded) : '--';
  }

  el.downloadBtn.addEventListener('click', download);
  el.cancelBtn.addEventListener('click', () => abortCtl && abortCtl.abort());

  /* ---------------------------------------------------------- 预览 */

  /** 分P名已包含在标题里（或相反）时不再重复拼接 */
  function partSuffix(sep) {
    const p = (page && page.part ? page.part : '').trim();
    const t = (video && video.title ? video.title : '').trim();
    if (!p || p === t || t.includes(p) || p.includes(t)) return '';
    return `${sep}${p}`;
  }

  function openPlayer() {
    if (!video || !page) return;
    el.playerTitle.textContent = `${video.title}${partSuffix(' — ')}`;
    el.player.src = buildDownloadUrl(true);
    el.playerModal.hidden = false;
    document.body.style.overflow = 'hidden';
    el.player.play().catch(() => {});
  }

  function closePlayer() {
    el.player.pause();
    el.player.removeAttribute('src');
    el.player.load();
    el.playerModal.hidden = true;
    document.body.style.overflow = '';
  }

  el.playBtn.addEventListener('click', openPlayer);
  el.previewBtn.addEventListener('click', openPlayer);
  el.playerClose.addEventListener('click', closePlayer);
  el.playerBackdrop.addEventListener('click', closePlayer);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !el.playerModal.hidden) closePlayer();
  });

  /* ---------------------------------------------------------- 复制简介 */

  el.copyDesc.addEventListener('click', async () => {
    const text = video && video.desc;
    if (!text) return toast('没有可复制的简介');
    try {
      await navigator.clipboard.writeText(text);
      toast('简介已复制');
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      toast('简介已复制');
    }
  });

  /* ---------------------------------------------------------- 历史 */

  function loadHistory() {
    try {
      return JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]');
    } catch {
      return [];
    }
  }

  function saveHistory(v, input) {
    const list = loadHistory().filter((x) => x.bvid !== v.bvid);
    list.unshift({
      bvid: v.bvid,
      aid: v.aid,
      title: v.title,
      pic: v.pic,
      owner: v.owner.name,
      face: v.owner.face,
      duration: v.duration,
      input,
      ts: Date.now(),
    });
    localStorage.setItem(HISTORY_KEY, JSON.stringify(list.slice(0, 12)));
    renderHistory();
  }

  function renderHistory() {
    const list = loadHistory();
    el.history.hidden = !list.length;
    if (!list.length) return;

    el.historyGrid.innerHTML = list
      .map(
        (h, i) => `
      <button class="h-item glass" type="button" data-idx="${i}">
        <span class="h-thumb">
          <img src="${imgProxy(h.pic)}" alt="" loading="lazy" data-fallback="1" />
          <span>${fmtDuration(h.duration)}</span>
        </span>
        <span class="h-title">${escapeHtml(h.title)}</span>
        <span class="h-author">
          <img src="${imgProxy(h.face)}" alt="" loading="lazy" data-fallback="1" />
          ${escapeHtml(h.owner || '')}
        </span>
      </button>`
      )
      .join('');

    el.historyGrid.querySelectorAll('img[data-fallback]').forEach((img) => {
      img.addEventListener('error', () => fallbackImg(img));
    });

    el.historyGrid.querySelectorAll('.h-item').forEach((btn) => {
      btn.addEventListener('click', () => {
        const h = list[Number(btn.dataset.idx)];
        if (!h) return;
        el.urlInput.value = h.input || `https://www.bilibili.com/video/${h.bvid || 'av' + h.aid}`;
        el.clearBtn.hidden = false;
        window.scrollTo({ top: 0, behavior: 'smooth' });
        extract();
      });
    });
  }

  el.clearHistory.addEventListener('click', () => {
    localStorage.removeItem(HISTORY_KEY);
    renderHistory();
    toast('记录已清空');
  });

  /* ---------------------------------------------------------- 交互绑定 */

  el.extractBtn.addEventListener('click', extract);
  el.urlInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') extract();
  });
  el.urlInput.addEventListener('input', () => {
    el.clearBtn.hidden = !el.urlInput.value;
  });
  el.clearBtn.addEventListener('click', () => {
    el.urlInput.value = '';
    el.clearBtn.hidden = true;
    el.urlInput.focus();
  });

  document.querySelectorAll('[data-sample]').forEach((btn) => {
    btn.addEventListener('click', () => {
      el.urlInput.value = btn.dataset.sample;
      el.clearBtn.hidden = false;
      extract();
    });
  });

  el.advToggle.addEventListener('click', () => {
    const open = el.advanced.hidden;
    el.advanced.hidden = !open;
    el.advToggle.setAttribute('aria-expanded', String(open));
  });

  // 粘贴即自动提取
  el.urlInput.addEventListener('paste', () => {
    setTimeout(() => {
      const v = el.urlInput.value.trim();
      if (/^https?:\/\/|^BV[0-9A-Za-z]{10}$|^av\d+$/i.test(v)) extract();
    }, 60);
  });

  /* ---------------------------------------------------------- 启动 */

  initTheme();
  renderHistory();

  const savedCookie = localStorage.getItem(COOKIE_KEY);
  if (savedCookie) el.cookieInput.value = savedCookie;

  /**
   * 公网页面的文案不能照搬本地版：「装进本地硬盘」「数据不出本机」在线上并不成立
   * （视频流经 Cloudflare 代理，且无 ffmpeg 合并高清晰度）。按环境改写。
   */
  if (!isLocalPage) {
    const hero = document.getElementById('heroTitle');
    const pTitle = document.getElementById('privacyTitle');
    const pText = document.getElementById('privacyText');
    const mText = document.getElementById('mp4Text');
    if (hero) hero.innerHTML = '把 B 站视频<br />一键存成 MP4';
    if (pTitle) pTitle.textContent = '不依赖本机';
    if (pText)
      pText.textContent =
        '打开网页即可使用，无需安装任何东西。视频流经 Cloudflare 边缘节点转发，直连 B 站。';
    if (mText) mText.textContent = '720P 及以下直接输出完整 MP4，浏览器直接下载。更高清晰度需本地运行以启用 ffmpeg 合并。';
  }

  // 探测服务：图片/下载链接都依赖这个结果，所以要在渲染前完成
  apiReady = detectApiBase().then(async (online) => {
    if (!online) {
      el.ffmpegStatus.textContent = OFFLINE_FOOTER;
      setStatus(OFFLINE_HINT, true);
      return;
    }
    try {
      const j = await (await fetch(apiUrl('/api/health'))).json();
      el.ffmpegStatus.textContent =
        j.runtime === 'cloudflare-workers'
          ? '云端版 · 最高 720P'
          : j.ffmpeg
            ? 'ffmpeg 已就绪 · 支持 1080P 及以上'
            : '未检测到 ffmpeg · 最高 720P';
    } catch {
      el.ffmpegStatus.textContent = '';
    }
  });
})();
