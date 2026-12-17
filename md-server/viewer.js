// The md-server pages: the list of documents, and one document shown as rich or plain text.
// Rendering follows the Markdown Viewer (../markdown-viewer/app.js) and uses its libraries.

const $ = (id) => document.getElementById(id);
const store = {
  get(key) { try { return localStorage.getItem(`md-server:${key}`); } catch { return null; } },
  set(key, value) { try { localStorage.setItem(`md-server:${key}`, value); } catch { /* private mode */ } },
};

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/* ---- Theme: auto / light / dark ---- */

let themePref = store.get('theme') || 'auto';
function applyTheme() {
  const dark = themePref === 'dark' || (themePref === 'auto' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  $('theme').textContent = `Theme: ${themePref}`;
}
$('theme').addEventListener('click', () => {
  themePref = { auto: 'light', light: 'dark', dark: 'auto' }[themePref];
  store.set('theme', themePref);
  applyTheme();
  if (document.body.dataset.page === 'doc') renderRich();
});
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);
applyTheme();

/* ---- The list of documents ---- */

if (document.body.dataset.page === 'index') {
  for (const el of document.querySelectorAll('.when')) {
    const m = /^changed (.+)$/.exec(el.dataset.when);
    if (m) el.textContent = `changed ${new Date(m[1]).toLocaleString()}`;
  }
  $('filter').addEventListener('input', () => {
    const q = $('filter').value.trim().toLowerCase();
    for (const li of document.querySelectorAll('#docs li')) li.hidden = !li.textContent.toLowerCase().includes(q);
  });
}

/* ---- One document ---- */

const loaded = new Map();
function loadScript(src) {
  if (!loaded.has(src)) {
    loaded.set(src, new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.onload = resolve;
      s.onerror = () => { loaded.delete(src); reject(new Error(`Could not load ${src}`)); };
      document.head.append(s);
    }));
  }
  return loaded.get(src);
}
function loadStyle(href) {
  if (loaded.has(href)) return;
  const l = document.createElement('link');
  l.rel = 'stylesheet';
  l.href = href;
  document.head.append(l);
  loaded.set(href, true);
}

// $$ ... $$ blocks and $...$ inline math, rendered later by KaTeX. The placeholder shows the raw
// TeX, so the text is still readable if KaTeX can't load.
const mathBlock = {
  name: 'mathBlock',
  level: 'block',
  start(src) { return /^\$\$/m.exec(src)?.index; },
  tokenizer(src) {
    const m = /^\$\$([\s\S]+?)\$\$[^\S\n]*(?:\n|$)/.exec(src);
    if (m) return { type: 'mathBlock', raw: m[0], text: m[1].trim() };
    return undefined;
  },
  renderer(token) {
    return `<div class="math-block" data-tex="${escapeHtml(token.text)}">${escapeHtml(`$$${token.text}$$`)}</div>\n`;
  },
};
const mathInline = {
  name: 'mathInline',
  level: 'inline',
  start(src) { const i = src.indexOf('$'); return i < 0 ? undefined : i; },
  tokenizer(src) {
    // No space just inside the dollars and no digit right after, so "$5 and $10" stays text.
    const m = /^\$(?![\s$])((?:\\.|[^\\$\n])+?)(?<!\s)\$(?!\d)/.exec(src);
    if (m) return { type: 'mathInline', raw: m[0], text: m[1] };
    return undefined;
  },
  renderer(token) {
    return `<span class="math-inline" data-tex="${escapeHtml(token.text)}">${escapeHtml(`$${token.text}$`)}</span>`;
  },
};

let slug = '';
let text = '';
let mtime = 0;
let view = 'rich';
let renderGen = 0;

function setStatus(message) {
  $('status').textContent = message || '';
  $('status').classList.toggle('show', Boolean(message));
}

function buildToc() {
  const toc = $('toc');
  toc.textContent = '';
  const used = new Set();
  for (const h of $('rich').querySelectorAll('h1, h2, h3')) {
    const base = h.textContent.trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '') || 'section';
    let id = base;
    for (let n = 2; used.has(id); n++) id = `${base}-${n}`;
    used.add(id);
    h.id = id;
    const a = document.createElement('a');
    a.href = `#${id}`;
    a.textContent = h.textContent;
    a.dataset.level = h.tagName.slice(1);
    a.addEventListener('click', () => { $('more').open = false; });
    toc.append(a);
  }
  $('toc-title').hidden = !toc.children.length;
}

async function renderRich() {
  const gen = ++renderGen;
  const rich = $('rich');
  // Markdown may contain raw HTML, so sanitize before inserting it into the page.
  rich.innerHTML = DOMPurify.sanitize(marked.parse(text));
  for (const a of rich.querySelectorAll('a[href]')) {
    if (!a.getAttribute('href').startsWith('#')) {
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
    }
  }
  // Pictures next to the Markdown file are fetched through the server.
  for (const img of rich.querySelectorAll('img[src]')) {
    const src = img.getAttribute('src');
    if (!/^([a-z][a-z0-9+.-]*:|\/|#)/i.test(src)) img.src = `/d/${slug}/f/${src.replace(/^\.\//, '')}`;
  }
  buildToc();

  const maths = rich.querySelectorAll('[data-tex]');
  if (maths.length) {
    try {
      loadStyle('/vendor/katex/katex.min.css');
      await loadScript('/vendor/katex/katex.min.js');
      if (gen !== renderGen) return;
      for (const el of maths) {
        katex.render(el.dataset.tex, el, { displayMode: el.classList.contains('math-block'), throwOnError: false });
      }
    } catch (err) {
      setStatus(`Math could not be rendered: ${err.message}`);
    }
  }
  const diagrams = rich.querySelectorAll('pre.mermaid-src');
  if (diagrams.length) {
    try {
      // Mermaid is large, so it is only loaded when a document contains a diagram.
      await loadScript('/vendor/mermaid/mermaid.min.js');
    } catch (err) {
      setStatus(`Diagrams could not be rendered: ${err.message}`);
      return;
    }
    const theme = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'default';
    mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme });
    let n = 0;
    for (const pre of diagrams) {
      if (gen !== renderGen) return;
      const id = `mermaid-${gen}-${++n}`;
      const div = document.createElement('div');
      try {
        div.innerHTML = (await mermaid.render(id, pre.textContent)).svg;
        div.className = 'mermaid-diagram';
      } catch (err) {
        document.getElementById(id)?.remove();
        document.getElementById(`d${id}`)?.remove();
        div.className = 'render-error';
        div.textContent = `Diagram error: ${(err && err.message) || err}`;
      }
      if (pre.isConnected) pre.replaceWith(div);
    }
  }
}

function showView(next, { remember = true } = {}) {
  view = next === 'plain' ? 'plain' : 'rich';
  $('rich').hidden = view !== 'rich';
  $('plain').hidden = view !== 'plain';
  $('view-rich').setAttribute('aria-selected', String(view === 'rich'));
  $('view-plain').setAttribute('aria-selected', String(view === 'plain'));
  $('copy').title = view === 'rich' ? 'Copy the document with its formatting, for email or documents' : 'Copy the Markdown text';
  if (remember) {
    store.set('view', view);
    const url = new URL(location.href);
    url.searchParams.set('view', view);
    history.replaceState(null, '', url);
  }
}

async function load({ keepScroll = false } = {}) {
  const y = scrollY;
  try {
    const res = await fetch(`/d/${slug}/raw`, { cache: 'no-store' });
    if (!res.ok) throw new Error(await res.text());
    text = await res.text();
    setStatus('');
  } catch (err) {
    setStatus(err.message || 'The document could not be loaded.');
    return;
  }
  $('plain').textContent = text;
  await renderRich();
  if (keepScroll) scrollTo(0, y);
  else if (location.hash) document.getElementById(decodeURIComponent(location.hash.slice(1)))?.scrollIntoView();
}

// Reload when the file changes on disk, while the page is in front.
async function checkForChange() {
  if (document.hidden) return;
  try {
    const res = await fetch(`/d/${slug}/meta`, { cache: 'no-store' });
    if (!res.ok) { setStatus(res.status === 404 ? 'The file is missing, or this document was closed.' : ''); return; }
    const meta = await res.json();
    if (mtime && meta.mtime !== mtime) await load({ keepScroll: true });
    mtime = meta.mtime;
  } catch {
    setStatus('The server is not answering. Showing the last copy.');
  }
}

// Copies what is on screen: the formatted document in Rich, the Markdown text in Plain.
function copyBySelection(el) {
  // For browsers that refuse the clipboard API: select the content and use the older copy command.
  const sel = getSelection();
  const range = document.createRange();
  range.selectNodeContents(el);
  sel.removeAllRanges();
  sel.addRange(range);
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { /* not allowed */ }
  sel.removeAllRanges();
  return ok;
}

async function copy() {
  const button = $('copy');
  const done = (label) => { button.textContent = label; setTimeout(() => { button.textContent = 'Copy'; }, 1500); };
  const el = view === 'rich' ? $('rich') : $('plain');
  try {
    if (view === 'rich' && window.ClipboardItem) {
      await navigator.clipboard.write([new ClipboardItem({
        'text/html': new Blob([el.innerHTML], { type: 'text/html' }),
        'text/plain': new Blob([el.innerText], { type: 'text/plain' }),
      })]);
    } else if (view === 'rich') {
      if (!copyBySelection(el)) throw new Error('blocked');
    } else {
      await navigator.clipboard.writeText(text);
    }
    done('Copied');
  } catch {
    done(copyBySelection(el) ? 'Copied' : 'Copy was blocked');
  }
}

if (document.body.dataset.page === 'doc') {
  slug = document.body.dataset.slug;
  marked.use({
    gfm: true,
    extensions: [mathBlock, mathInline],
    renderer: {
      code({ text: code, lang }) {
        const language = (lang || '').trim().split(/\s+/)[0].toLowerCase();
        if (language === 'mermaid') return `<pre class="mermaid-src">${escapeHtml(code)}</pre>\n`;
        if (language && hljs.getLanguage(language)) {
          const html = hljs.highlight(code, { language, ignoreIllegals: true }).value;
          return `<pre><code class="hljs language-${escapeHtml(language)}">${html}</code></pre>\n`;
        }
        return `<pre><code class="hljs">${escapeHtml(code)}</code></pre>\n`;
      },
    },
  });

  const asked = new URLSearchParams(location.search).get('view');
  showView(asked || store.get('view') || 'rich', { remember: Boolean(asked) });
  $('view-rich').addEventListener('click', () => showView('rich'));
  $('view-plain').addEventListener('click', () => showView('plain'));
  $('copy').addEventListener('click', copy);

  $('wrap').checked = store.get('wrap') !== 'off';
  const applyWrap = () => $('plain').classList.toggle('nowrap', !$('wrap').checked);
  $('wrap').addEventListener('change', () => { store.set('wrap', $('wrap').checked ? 'on' : 'off'); applyWrap(); });
  applyWrap();

  document.addEventListener('click', (e) => { if (!$('more').contains(e.target)) $('more').open = false; });

  load().then(checkForChange);
  setInterval(checkForChange, 3000);
  document.addEventListener('visibilitychange', checkForChange);
}
