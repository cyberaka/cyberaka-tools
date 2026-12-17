#!/usr/bin/env node
// Shows Markdown files from this computer in a web browser, as rich text or plain text.
// One small HTTP server; files are added and removed from the command line while it runs.
// No dependencies; needs Node 18+. Rendering reuses ../markdown-viewer (libraries and styles).

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const VIEWER = path.join(HERE, '..', 'markdown-viewer');
const VENDOR = path.join(VIEWER, 'vendor');
const DEFAULT_PORT = 8098;
const MAX_DOC_BYTES = 5 * 1024 * 1024;

const USAGE = `Usage: node serve.mjs <command> [options]

Commands:
  serve            run the server in this terminal (the default; Ctrl+C stops it)
  start            run the server in the background
  open FILE...     show a Markdown file (starts the server if needed) and print its link
  close NAME...    stop showing a document (NAME is the last part of its link)
  list             list the documents being shown
  stop             stop the server

Options:
  --port N         port to listen on (default ${DEFAULT_PORT}, or the one last used)
  --host ADDR      address to listen on (default 127.0.0.1, this computer only;
                   0.0.0.0 lets other devices on your network open the pages)
  --name NAME      with "open": the name to use in the link (default: the file name)
  --home DIR       where the server keeps its list and log (default ~/.md-server)

Pages: /  lists the documents, /latest  shows the newest, /d/NAME  shows one
(add ?view=plain for plain text), /d/NAME/raw  is the file itself.`;

// ---- Arguments ----

function fail(message) {
  console.error(message);
  process.exit(1);
}

function parseArgs(argv) {
  const opts = { command: 'serve', rest: [] };
  const commands = new Set(['serve', 'start', 'open', 'close', 'list', 'stop']);
  let sawCommand = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      if (argv[i + 1] === undefined) fail(`${arg} needs a value.`);
      return argv[++i];
    };
    if (arg === '-h' || arg === '--help') opts.help = true;
    else if (arg === '--port' || arg === '-p') opts.port = Number(value());
    else if (arg === '--host') opts.host = value();
    else if (arg === '--name') opts.name = value();
    else if (arg === '--home') opts.home = value();
    else if (arg.startsWith('-')) fail(`Unknown option ${arg}.`);
    else if (!sawCommand && commands.has(arg)) { opts.command = arg; sawCommand = true; }
    else if (!sawCommand) fail(`Unknown command ${arg}.\n\n${USAGE}`);
    else opts.rest.push(arg);
  }
  if (opts.port !== undefined && !(Number.isInteger(opts.port) && opts.port >= 0 && opts.port < 65536)) {
    fail('--port must be a number from 0 to 65535.');
  }
  return opts;
}

// ---- Saved state: the port, the control token and the list of documents ----

function homeDir(opts) {
  return path.resolve(opts.home || process.env.MD_SERVER_HOME || path.join(os.homedir(), '.md-server'));
}

function readState(home) {
  try {
    const state = JSON.parse(fs.readFileSync(path.join(home, 'state.json'), 'utf8'));
    if (state && Array.isArray(state.docs)) return state;
  } catch { /* first run, or an unreadable file: start fresh */ }
  return { docs: [] };
}

function writeState(home, state) {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const file = path.join(home, 'state.json');
  const tmp = `${file}.${process.pid}.tmp`;
  // The token lets a command control the server, so only the owner may read the file.
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// ---- Small helpers ----

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function slugify(name) {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  return slug || 'doc';
}

const TYPES = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
};
const IMAGE_TYPES = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.svg']);

// True when `file` is inside `dir` once links are followed, so "../" and symlinks can't escape.
function inside(dir, file) {
  try {
    const realDir = fs.realpathSync(dir);
    const realFile = fs.realpathSync(file);
    return realFile.startsWith(realDir + path.sep);
  } catch {
    return false;
  }
}

function connectHost(host) {
  return !host || host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
}

function baseUrl(host, port) {
  const h = connectHost(host);
  return `http://${h.includes(':') ? `[${h}]` : h}:${port}`;
}

// ---- The pages ----

// The Markdown Viewer keeps its colours and rendered-Markdown styles in one <style> block.
// Reading it from there keeps both tools looking the same.
function docStyle() {
  try {
    const html = fs.readFileSync(path.join(VIEWER, 'index.html'), 'utf8');
    const m = /<style id="doc-style">([\s\S]*?)<\/style>/.exec(html);
    if (m) return m[1];
  } catch { /* fall through */ }
  return ':root{--bg:#fff;--fg:#1f2328;--muted:#656d76;--border:#d0d7de;--panel:#f6f8fa;--accent:#0969da;--code-bg:rgba(175,184,193,.2)}';
}

function page({ title, body, attrs = '' }) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<script src="/assets/theme.js"></script>
<link rel="stylesheet" href="/assets/doc-style.css">
<link rel="stylesheet" href="/assets/viewer.css">
</head>
<body ${attrs}>
${body}
<script src="/vendor/marked/marked.umd.js"></script>
<script src="/vendor/dompurify/purify.min.js"></script>
<script src="/vendor/highlight/highlight.min.js"></script>
<script src="/assets/viewer.js"></script>
</body>
</html>`;
}

function docPage(doc) {
  const name = path.basename(doc.path);
  return page({
    title: name,
    attrs: `data-page="doc" data-slug="${escapeHtml(doc.slug)}"`,
    body: `<header>
  <a class="home" href="/" title="All documents">←</a>
  <h1 id="title" title="${escapeHtml(doc.path)}">${escapeHtml(name)}</h1>
  <div class="seg" role="tablist" aria-label="View">
    <button id="view-rich" role="tab">Rich</button>
    <button id="view-plain" role="tab">Plain</button>
  </div>
  <details class="menu" id="more">
    <summary aria-label="More">⋯</summary>
    <div class="menu-items">
      <button id="copy">Copy</button>
      <label class="check"><input type="checkbox" id="wrap" checked> Wrap plain text</label>
      <a href="/d/${escapeHtml(doc.slug)}/raw" target="_blank" rel="noopener">Open the file itself</a>
      <button id="theme"></button>
      <div class="menu-title" id="toc-title" hidden>Contents</div>
      <nav id="toc" aria-label="Contents"></nav>
    </div>
  </details>
</header>
<div id="status" role="status"></div>
<main>
  <article id="rich" class="markdown"></article>
  <pre id="plain" hidden></pre>
</main>`,
  });
}

function indexPage(docs) {
  const rows = docs
    .slice()
    .sort((a, b) => b.opened - a.opened)
    .map((d) => {
      let when = 'file is missing';
      try { when = `changed ${new Date(fs.statSync(d.path).mtimeMs).toISOString()}`; } catch { /* keep "missing" */ }
      return `<li><a href="/d/${escapeHtml(d.slug)}"><b>${escapeHtml(path.basename(d.path))}</b>
<span class="where">${escapeHtml(path.dirname(d.path))}</span>
<span class="when" data-when="${escapeHtml(when)}">${escapeHtml(when)}</span></a></li>`;
    })
    .join('\n');
  return page({
    title: 'Markdown documents',
    attrs: 'data-page="index"',
    body: `<header>
  <h1>Markdown documents</h1>
  <button id="theme"></button>
</header>
<main class="index">
  <input id="filter" type="search" placeholder="Filter by name or folder" autocomplete="off">
  ${docs.length ? `<ul id="docs">${rows}</ul>` : '<p class="empty">Nothing is open. Add a file with: <code>node serve.mjs open FILE.md</code></p>'}
</main>`,
  });
}

// ---- The server ----

function serve(opts) {
  const home = homeDir(opts);
  const state = readState(home);
  state.token ||= crypto.randomBytes(24).toString('hex');
  const host = opts.host || '127.0.0.1';
  const wantPort = opts.port ?? state.port ?? DEFAULT_PORT;
  const loopbackOnly = ['127.0.0.1', '::1', 'localhost'].includes(host);
  const css = docStyle();

  const save = () => writeState(home, state);
  const find = (slug) => state.docs.find((d) => d.slug === slug);

  function send(res, status, type, body, extra = {}) {
    res.writeHead(status, {
      'Content-Type': type,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      // Pages run only this server's scripts; Markdown is also sanitized before it is shown.
      'Content-Security-Policy': "default-src 'self'; img-src 'self' data: https:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; frame-ancestors 'none'",
      ...extra,
    });
    res.end(body);
  }
  const text = (res, status, body) => send(res, status, 'text/plain; charset=utf-8', body);
  const json = (res, status, body) => send(res, status, 'application/json; charset=utf-8', JSON.stringify(body));

  function sendFile(res, file) {
    fs.readFile(file, (err, data) => {
      if (err) return text(res, 404, 'Not found.');
      send(res, 200, TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream', data);
    });
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on('data', (c) => {
        size += c.length;
        if (size > 64 * 1024) { reject(new Error('Request too large.')); req.destroy(); } else chunks.push(c);
      });
      req.on('end', () => {
        try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { reject(new Error('Bad JSON.')); }
      });
      req.on('error', reject);
    });
  }

  function addDoc(file, name) {
    const abs = path.resolve(file);
    let stat;
    try { stat = fs.statSync(abs); } catch { throw new Error(`No such file: ${abs}`); }
    if (!stat.isFile()) throw new Error(`Not a file: ${abs}`);
    if (stat.size > MAX_DOC_BYTES) throw new Error(`Too large (over ${MAX_DOC_BYTES / 1024 / 1024} MB): ${abs}`);
    let doc = state.docs.find((d) => d.path === abs);
    if (!doc) {
      const base = slugify(name || path.basename(abs, path.extname(abs)));
      let slug = base;
      for (let n = 2; find(slug); n++) slug = `${base}-${n}`;
      doc = { slug, path: abs };
      state.docs.push(doc);
    }
    doc.opened = Date.now();
    save();
    return doc;
  }

  async function api(req, res, route) {
    const given = Buffer.from(String(req.headers['x-md-token'] || ''));
    const want = Buffer.from(state.token);
    if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) return json(res, 403, { error: 'Not allowed.' });
    try {
      if (route === 'list' && req.method === 'GET') return json(res, 200, { docs: state.docs });
      if (req.method !== 'POST') return json(res, 405, { error: 'Use POST.' });
      const body = await readBody(req);
      if (route === 'open') return json(res, 200, { doc: addDoc(String(body.path || ''), body.name && String(body.name)) });
      if (route === 'close') {
        const before = state.docs.length;
        state.docs = state.docs.filter((d) => d.slug !== body.slug);
        save();
        return json(res, 200, { closed: before - state.docs.length });
      }
      if (route === 'stop') {
        json(res, 200, { stopping: true });
        server.close();
        setTimeout(() => process.exit(0), 100);
        return undefined;
      }
      return json(res, 404, { error: 'Unknown command.' });
    } catch (err) {
      return json(res, 400, { error: err.message });
    }
  }

  const server = http.createServer((req, res) => {
    let url;
    try { url = new URL(req.url, 'http://x'); } catch { return text(res, 400, 'Bad request.'); }
    // When listening on this computer only, refuse other host names, so a web page elsewhere
    // can't reach the server by pointing its own name at 127.0.0.1.
    if (loopbackOnly) {
      let name = '';
      try { name = new URL(`http://${req.headers.host}`).hostname; } catch { /* refused below */ }
      if (!['127.0.0.1', 'localhost', '[::1]'].includes(name)) return text(res, 403, 'Open this page as http://127.0.0.1.');
    }
    let p;
    try { p = decodeURIComponent(url.pathname); } catch { return text(res, 400, 'Bad request.'); }

    if (p.startsWith('/api/')) return void api(req, res, p.slice(5));
    if (req.method !== 'GET' && req.method !== 'HEAD') return text(res, 405, 'Method not allowed.');

    if (p === '/') return send(res, 200, 'text/html; charset=utf-8', indexPage(state.docs));
    if (p === '/latest') {
      const newest = state.docs.slice().sort((a, b) => b.opened - a.opened)[0];
      return send(res, 302, 'text/plain; charset=utf-8', '', { Location: newest ? `/d/${newest.slug}${url.search}` : '/' });
    }
    if (p === '/assets/doc-style.css') return send(res, 200, TYPES['.css'], css);
    if (p === '/assets/viewer.css' || p === '/assets/viewer.js' || p === '/assets/theme.js') {
      return sendFile(res, path.join(HERE, path.basename(p)));
    }
    if (p.startsWith('/vendor/')) {
      const file = path.join(VENDOR, p.slice(8));
      return inside(VENDOR, file) ? sendFile(res, file) : text(res, 404, 'Not found.');
    }

    const m = /^\/d\/([a-z0-9][a-z0-9-]*)(\/.*)?$/.exec(p);
    if (m) {
      const doc = find(m[1]);
      const rest = m[2] || '';
      if (!doc) return text(res, 404, 'That document is not open.');
      if (rest === '' || rest === '/') return send(res, 200, 'text/html; charset=utf-8', docPage(doc));
      if (rest === '/raw' || rest === '/meta') {
        let stat;
        try { stat = fs.statSync(doc.path); } catch { return text(res, 404, 'The file is missing or was moved.'); }
        if (rest === '/meta') return json(res, 200, { mtime: stat.mtimeMs, size: stat.size, name: path.basename(doc.path) });
        if (stat.size > MAX_DOC_BYTES) return text(res, 413, 'The file is too large to show.');
        return fs.readFile(doc.path, (err, data) => (err ? text(res, 404, 'The file could not be read.') : text(res, 200, data)));
      }
      // Pictures the document refers to, from its own folder only.
      if (rest.startsWith('/f/')) {
        const dir = path.dirname(doc.path);
        const file = path.join(dir, rest.slice(3));
        if (IMAGE_TYPES.has(path.extname(file).toLowerCase()) && inside(dir, file)) return sendFile(res, file);
      }
    }
    return text(res, 404, 'Not found.');
  });

  server.on('error', (err) => {
    fail(err.code === 'EADDRINUSE' ? `Port ${wantPort} is already in use. Is the server already running? Try "list", or pick another with --port.` : `Could not start: ${err.message}`);
  });
  server.listen(wantPort, host, () => {
    state.port = server.address().port;
    state.host = host;
    save();
    console.log(`Markdown server: ${baseUrl(host, state.port)}/   (Ctrl+C or "stop" to stop)`);
    if (!loopbackOnly) console.log('Other devices on your network can open these pages. Anyone who can reach this address can read the open documents.');
  });
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(0));
}

// ---- Commands that talk to the running server ----

async function call(home, method, route, body) {
  const state = readState(home);
  if (!state.port || !state.token) return { down: true };
  try {
    const res = await fetch(`${baseUrl(state.host, state.port)}/api/${route}`, {
      method,
      headers: { 'x-md-token': state.token, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(3000),
    });
    const data = await res.json();
    if (!res.ok) return { error: data.error || `The server answered ${res.status}.` };
    return { data, base: baseUrl(state.host, state.port) };
  } catch {
    return { down: true };
  }
}

async function startInBackground(opts) {
  const home = homeDir(opts);
  if (!(await call(home, 'GET', 'list')).down) return;
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const log = fs.openSync(path.join(home, 'server.log'), 'a', 0o600);
  const args = [fileURLToPath(import.meta.url), 'serve', '--home', home];
  if (opts.port !== undefined) args.push('--port', String(opts.port));
  if (opts.host) args.push('--host', opts.host);
  spawn(process.execPath, args, { detached: true, stdio: ['ignore', log, log] }).unref();
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (!(await call(home, 'GET', 'list')).down) return;
  }
  fail(`The server did not start. See ${path.join(home, 'server.log')}.`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) return console.log(USAGE);
  const home = homeDir(opts);
  const need = (r) => {
    if (r.down) fail('The server is not running. Start it with: node serve.mjs start');
    if (r.error) fail(r.error);
    return r;
  };

  if (opts.command === 'serve') return serve(opts);
  if (opts.command === 'start') {
    await startInBackground(opts);
    return console.log(`Markdown server: ${need(await call(home, 'GET', 'list')).base}/`);
  }
  if (opts.command === 'open') {
    if (!opts.rest.length) fail('Which file? Usage: node serve.mjs open FILE.md');
    if (opts.name && opts.rest.length > 1) fail('--name works with one file at a time.');
    await startInBackground(opts);
    for (const file of opts.rest) {
      const r = need(await call(home, 'POST', 'open', { path: path.resolve(file), name: opts.name }));
      console.log(`${r.base}/d/${r.data.doc.slug}`);
    }
    return undefined;
  }
  if (opts.command === 'close') {
    if (!opts.rest.length) fail('Which document? Usage: node serve.mjs close NAME');
    for (const slug of opts.rest) {
      const r = need(await call(home, 'POST', 'close', { slug }));
      console.log(r.data.closed ? `Closed ${slug}.` : `Nothing called ${slug} is open.`);
    }
    return undefined;
  }
  if (opts.command === 'list') {
    const r = need(await call(home, 'GET', 'list'));
    if (!r.data.docs.length) console.log(`Nothing is open. (${r.base}/)`);
    for (const d of r.data.docs) console.log(`${r.base}/d/${d.slug}\t${d.path}`);
    return undefined;
  }
  if (opts.command === 'stop') {
    const r = await call(home, 'POST', 'stop', {});
    return console.log(r.down ? 'The server was not running.' : 'Stopped.');
  }
  return undefined;
}

main();
