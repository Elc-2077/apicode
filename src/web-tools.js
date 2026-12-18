/**
 * Web 工具：网页抓取（web_fetch）与网页搜索（web_search）。
 *
 * - web_fetch：GET 一个 URL，跟随重定向，HTML 转纯文本（去脚本/样式/标签，解实体），返回标题与正文（有长度上限）。
 * - web_search：默认走 DuckDuckGo HTML 端点（无需 API Key），解析标题/链接/摘要；也可用
 *   APICODE_SEARCH_URL 指向自建 SearxNG（JSON 格式），或用 APICODE_SEARCH_PROVIDER=searxng。
 * 网络请求都带超时；代理遵循 HTTPS_PROXY / HTTP_PROXY（Undici 环境变量在 Node 24 下默认生效）。
 */

const MAX_TEXT = 30000;

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '—', ndash: '–', hellip: '…', copy: '©', reg: '®', trade: '™', laquo: '«', raquo: '»', middot: '·' };

function decodeEntities(s) {
  return String(s || '').replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (m, code) => {
    if (code[0] === '#') {
      const n = code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      if (Number.isFinite(n) && n > 0 && n <= 0x10ffff) { try { return String.fromCodePoint(n); } catch (e) { return m; } }
      return m;
    }
    const k = code.toLowerCase();
    return k in ENTITIES ? ENTITIES[k] : m;
  });
}

/** HTML → 纯文本（粗略但够用：保留块级换行） */
function htmlToText(html) {
  let s = String(html == null ? '' : html);
  s = s.replace(/<!--[\s\S]*?-->/g, ' ');
  s = s.replace(/<(script|style|noscript|svg|template)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');
  s = s.replace(/<\/?(p|div|br|li|ul|ol|tr|table|h[1-6]|section|article|header|footer|pre|blockquote)\b[^>]*>/gi, '\n');
  s = s.replace(/<[^>]+>/g, ' ');
  s = decodeEntities(s);
  s = s.replace(/[ \t\u00a0]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return s;
}

function extractTitle(html) {
  const m = String(html || '').match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return m ? decodeEntities(m[1]).replace(/\s+/g, ' ').trim() : '';
}

function clipText(s, n) {
  s = String(s == null ? '' : s);
  return s.length > n ? s.slice(0, n) + `\n... [已截断，原长 ${s.length} 字符]` : s;
}

async function fetchWithTimeout(url, opts = {}) {
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new Error('当前 Node 版本不支持 fetch');
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 20000;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  if (timer && typeof timer.unref === 'function') timer.unref();
  try {
    const res = await fetchImpl(url, {
      method: opts.method || 'GET',
      headers: Object.assign({ 'User-Agent': 'Mozilla/5.0 (compatible; apicode-cli)', 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8' }, opts.headers || {}),
      body: opts.body,
      signal: ctrl.signal,
      redirect: 'follow'
    });
    const buf = Buffer.from(await res.arrayBuffer());
    return { status: res.status, ok: res.ok, url: res.url || url, contentType: res.headers.get('content-type') || '', buffer: buf };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 抓取网页并转成可读文本。
 * @returns {Promise<{ok:boolean, url:string, status?:number, title?:string, text?:string, contentType?:string, error?:string}>}
 */
async function webFetch(url, opts = {}) {
  let u = String(url || '').trim();
  if (!u) return { ok: false, url: u, error: '缺少 url' };
  if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
  try {
    const res = await fetchWithTimeout(u, opts);
    if (!res.ok) return { ok: false, url: res.url, status: res.status, error: `HTTP ${res.status}` };
    const ct = res.contentType.toLowerCase();
    const raw = res.buffer.toString('utf8');
    let text;
    let title = '';
    if (ct.includes('text/html') || ct.includes('application/xhtml') || (!ct && /<html/i.test(raw.slice(0, 500)))) {
      title = extractTitle(raw);
      text = htmlToText(raw);
    } else if (ct.includes('application/json')) {
      try { text = JSON.stringify(JSON.parse(raw), null, 2); } catch (e) { text = raw; }
    } else if (ct.startsWith('text/') || ct.includes('xml') || ct.includes('javascript')) {
      text = raw;
    } else {
      return { ok: true, url: res.url, status: res.status, contentType: ct, title: '', text: `[非文本内容 ${ct || '未知类型'}，${res.buffer.length} 字节]` };
    }
    const max = Number(opts.maxChars) > 0 ? Number(opts.maxChars) : MAX_TEXT;
    text = clipText(text, max);
    return { ok: true, url: res.url, status: res.status, contentType: ct, title, text };
  } catch (e) {
    const msg = e && e.name === 'AbortError' ? '请求超时' : (e && e.message ? e.message : String(e));
    return { ok: false, url: u, error: msg };
  }
}

/** 解析 DuckDuckGo HTML 结果页 */
function parseDuckDuckGoHtml(html) {
  const out = [];
  const chunks = String(html || '').split(/class="result__body|class="result results_links/);
  for (const chunk of chunks.slice(1)) {
    const am = chunk.match(/<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
    if (!am) continue;
    let href = decodeEntities(am[1]);
    const um = href.match(/[?&]uddg=([^&]+)/);
    if (um) { try { href = decodeURIComponent(um[1]); } catch (e) { /* keep */ } }
    const title = htmlToText(am[2]).trim();
    const sm = chunk.match(/class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|td)>/i);
    const snippet = sm ? htmlToText(sm[1]).trim() : '';
    if (title && href) out.push({ title, url: href, snippet });
    if (out.length >= 10) break;
  }
  return out;
}

/**
 * 搜索网页。
 * @returns {Promise<{ok:boolean, query:string, results?:Array<{title,url,snippet}>, error?:string}>}
 */
async function webSearch(query, opts = {}) {
  const q = String(query || '').trim();
  if (!q) return { ok: false, query: q, error: '缺少查询词' };
  const limit = Number(opts.limit) > 0 ? Math.min(20, Number(opts.limit)) : 8;
  try {
    if (process.env.APICODE_SEARCH_URL || opts.searxngUrl) {
      const base = String(opts.searxngUrl || process.env.APICODE_SEARCH_URL).replace(/\/+$/, '');
      const res = await fetchWithTimeout(`${base}/search?q=${encodeURIComponent(q)}&format=json`, opts);
      if (!res.ok) return { ok: false, query: q, error: `搜索服务 HTTP ${res.status}` };
      const data = JSON.parse(res.buffer.toString('utf8'));
      const results = (Array.isArray(data.results) ? data.results : []).slice(0, limit).map(r => ({
        title: String(r.title || ''), url: String(r.url || ''), snippet: String(r.content || r.snippet || '')
      }));
      return { ok: true, query: q, results };
    }
    const res = await fetchWithTimeout('https://html.duckduckgo.com/html/', Object.assign({
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'q=' + encodeURIComponent(q)
    }, opts));
    if (!res.ok) return { ok: false, query: q, error: `DuckDuckGo HTTP ${res.status}` };
    const results = parseDuckDuckGoHtml(res.buffer.toString('utf8')).slice(0, limit);
    return { ok: true, query: q, results };
  } catch (e) {
    const msg = e && e.name === 'AbortError' ? '请求超时' : (e && e.message ? e.message : String(e));
    return { ok: false, query: q, error: msg };
  }
}

/** 格式化成给模型看的结果文本 */
function formatSearchResult(r) {
  if (!r.ok) return `❌ 搜索失败：${r.error}`;
  if (!r.results.length) return `未找到「${r.query}」的相关结果。`;
  return r.results.map((x, i) => `${i + 1}. ${x.title}\n   ${x.url}${x.snippet ? '\n   ' + x.snippet : ''}`).join('\n');
}

function formatFetchResult(r) {
  if (!r.ok) return `❌ 抓取失败：${r.error}`;
  return `标题: ${r.title || '(无)'}\nURL: ${r.url}\n\n${r.text || '(无正文)'}`;
}

module.exports = { webFetch, webSearch, htmlToText, extractTitle, parseDuckDuckGoHtml, formatSearchResult, formatFetchResult, decodeEntities, clipText };
