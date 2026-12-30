# @sysce/nodehttp

<div align="center">
  <a href="https://www.npmjs.com/package/@sysce/nodehttp"><img src="https://img.shields.io/npm/v/@sysce/nodehttp.svg?maxAge=3600&label=npm" alt="npm latest version" /></a>
  <a href="https://www.npmjs.com/package/@sysce/nodehttp"><img src="https://img.shields.io/npm/v/@sysce/nodehttp/nightly.svg?maxAge=3600&label=npm%20nightly" alt="npm nightly version" /></a>
  <a href="https://github.com/Fracital/nodehttp/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/Fracital/nodehttp/ci.yml?branch=main&style=flat&label=ci" alt="CI status" /></a>
  <a href="https://github.com/Fracital/nodehttp/issues"><img src="https://img.shields.io/github/issues/Fracital/nodehttp?style=flat&color=orange" alt="GitHub issues" /></a>
  <a href="./api.md"><img src="https://img.shields.io/badge/docs-api.md-blue?style=flat" alt="API reference" /></a>
  <a href="https://github.com/Fracital/nodehttp/stargazers"><img src="https://img.shields.io/github/stars/Fracital/nodehttp?style=flat&color=orange" alt="GitHub stars" /></a>
  <a href="./package.json"><img src="https://img.shields.io/badge/license-GPL--3.0-blue?style=flat" alt="License: GPL-3.0" /></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node-%3E%3D20-brightgreen?style=flat" alt="Node.js >= 20" /></a>
</div>

Lightweight Express alternative for Node.js with custom and native HTTP/HTTPS
servers, middleware, static and template serving, and bundled WebSockets.

Built by [Fracital](https://github.com/Fracital) and published as
[`@sysce/nodehttp`](https://www.npmjs.com/package/@sysce/nodehttp). Zero
runtime dependencies on Node 20+.

## Status

`1.9.x` is the maintenance line for `@sysce/nodehttp`. There will not be a
`2.0.0` release or major new features. For active HTTP, WebSocket, and QUIC
development in C11, migrate to [holyWisp](https://github.com/Fracital/holyWisp).

## Documentation

- [API reference](./api.md): every export, option, method, and 1.9.2 behavior note
- [Benchmarks](./BENCHMARKS.md): 3-round paired rotated HTTP and WebSocket results against Express, Fastify, Hono, `node:http`, and `ws`
- [Why nodehttp](#why-nodehttp): dependency footprint, included features, and benchmark summary
- [Installation](#installation): `holywisp` CLI and legacy npm install
- [Quick start](#quick-start): minimal HTTP server with JSON parsing and static files
- [Examples](#examples): click counter, cookies, middleware, WebSockets, templates, HTTPS
- [Custom vs native server mode](#custom-vs-native-server-mode): `net`/`tls` parser vs `http`/`https`
- [Tests and benchmarks](#tests-and-benchmarks): running the local test suite and benchmark

## Features

- Express-style routing (`get`, `post`, `use`, `all`, `ws`, and all 35 HTTP/WebDAV methods in `reader.js`).
- Two server modes: a custom HTTP/1.0 and HTTP/1.1 parser on `net`/`tls` (`native: false`, default) or Node's built-in `http`/`https` modules (`native: true`).
- Built-in WebSocket route handling via `server.ws(...)` in both `native: false` and `native: true` modes, backed by the bundled RFC 6455 stack in `lib/`.
- Static file serving (`nodehttp.static`) with MIME lookup, ETag, `last-modified`, `max-age`, dotfile rules, single-range HTTP `Range` (`206` / `416`), and compression (`gzip`, `deflate`, `br`) for `< 6 MB` compressible files and `>= 6 MB` streams.
- Executable templates (`<?js ... ?>` and `<?= ... ?>`) for `.php` and `.jhtml` files by default.
- Directory listings via `nodehttp.listing(folder)`.
- Case-insensitive `Headers`, `CookieStore`, GMT date helpers (`nodehttp.date`), and `nodehttp.fetch` (`globalThis.fetch`).

## Why nodehttp

- **Zero runtime dependencies on Node 20+**: `@sysce/nodehttp` installs 0 direct and 0 transitive runtime packages, compared to 28 direct / 64 transitive in Express 5.3.0 and 15 direct / 45 transitive in Fastify 5.12.5.
- **One package for HTTP, static files, templates, and WebSockets**: HTTP/1.0 and HTTP/1.1 routing, static serving (`Range` 206/416, ETag, Brotli/gzip/deflate, 32 MiB bounded LRU file cache), `<?js` / `<?=` templates, directory listings, and RFC 6455 WebSockets are all built in without extra plugins.
- **Top throughput in loopback benchmarks**: `nodehttp 1.9.2` (custom mode) ranks #1 across plaintext (`16,771 req/s`), JSON (`16,344 req/s`), 20-route routing (`13,200 req/s`), and WebSocket 1 KiB echo (`22,258 msg/s`) in 3-round paired rotated runs on Node `v24.24.0`.

## Benchmarks

Full methodology, environment details, charts, and 1.9.1 vs 1.9.2 evolution tables are in [BENCHMARKS.md](./BENCHMARKS.md).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./bench/charts/http-rps-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="./bench/charts/http-rps.png" />
  <img src="./bench/charts/http-rps.png" alt="HTTP throughput comparison across nodehttp, node:http, Hono, Fastify, and Express" />
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./bench/charts/ws-echo-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="./bench/charts/ws-echo.png" />
  <img src="./bench/charts/ws-echo.png" alt="WebSocket 1 KiB echo throughput and latency comparison across nodehttp and ws" />
</picture>

Medians of 3 paired rotated rounds on Node `v24.24.0` (16 keep-alive connections, 0 errors; best value per row in **bold**):

| Workload | nodehttp 1.9.2 (custom) | node:http | hono 4.13.16 | fastify 5.12.5 | express 5.3.0 | ws 8.23.2 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Plaintext `GET /ping` (req/s) | **16,771** | 13,399 | 12,494 | 12,389 | 9,860 | n/a |
| JSON `GET /json` (req/s) | **16,344** | 16,043 | 10,975 | 10,550 | 8,444 | n/a |
| 20-route `GET /route-19` (req/s) | **13,200** | 9,037 | 10,542 | 5,153 | 7,040 | n/a |
| Static 4 KiB HTML (req/s) | 4,714 | **6,861** | 2,890 | 5,433 | 3,473 | n/a |
| WebSocket 1 KiB echo (msg/s) | **22,258** | n/a | n/a | n/a | n/a | 14,922 |
| Runtime dependencies (transitive) | **0** | 0 | 0 | 45 | 64 | 0 |

## Installation

### Quickstart with holyWisp (recommended)

Install the unified `holywisp` CLI (Linux, macOS, Windows):

```sh
# Linux / macOS
curl -fsSL https://raw.githubusercontent.com/Fracital/holyWisp/master/install.sh | sh
```

```powershell
# Windows (PowerShell)
irm https://raw.githubusercontent.com/Fracital/holyWisp/master/install.ps1 | iex
```

Install dependencies from the registry (`https://pm.eli.gift/`):

```sh
holywisp pm install
```

### Legacy npm usage

If you prefer npm directly:

```sh
npm i @sysce/nodehttp
```

## Quick start

```js
const path = require('path');
const nodehttp = require('@sysce/nodehttp');

const server = new nodehttp.Server({
	port: process.env.PORT || 8080,
	address: '0.0.0.0',
	log: true,
});

server.get('/api', (req, res) => {
	res.send('Hello world!');
});

server.post('/api', (req, res) => {
	// req.body is parsed for text/plain, application/json,
	// and application/x-www-form-urlencoded.
	res.json({ received: req.body });
});

server.use(nodehttp.static(path.join(__dirname, 'public')));
```

## Examples

### Click counter with server-side state and URL redirect

This example stores click history and step size on the server (`counterState`),
reads the current count from `?count=0` in `req.url.searchParams`, and redirects
each button press to the next `?count=` URL. No client-side JavaScript is
needed.

```js
const nodehttp = require('@sysce/nodehttp');

const server = new nodehttp.Server({
	port: process.env.PORT || 8080,
	address: '127.0.0.1',
	log: true,
});

// Server-side state shared across requests.
const counterState = {
	step: 1,
	totalClicks: 0,
	lastUpdated: null,
};

function parseCount(searchParams) {
	const raw = Number.parseInt(searchParams.get('count'), 10);
	return Number.isFinite(raw) && raw >= 0 ? raw : 0;
}

server.get('/', (req, res) => {
	res.redirect('/counter?count=0');
});

server.get('/counter', (req, res) => {
	const count = parseCount(req.url.searchParams);
	const lastUpdated = counterState.lastUpdated || 'never';

	res.headers.set('content-type', 'text/html; charset=utf-8');
	res.send(`<!doctype html>
<html>
<head>
	<meta charset="utf-8">
	<title>nodehttp click counter</title>
</head>
<body>
	<h1>Count: ${count}</h1>
	<p>Server-side step: ${counterState.step}</p>
	<p>Total server clicks: ${counterState.totalClicks}</p>
	<p>Last click: ${lastUpdated}</p>
	<form method="get" action="/counter/click" style="display:inline">
		<input type="hidden" name="count" value="${count}">
		<button type="submit">+${counterState.step}</button>
	</form>
	<a href="/counter/click?count=${count}">Click link (+${counterState.step})</a>
	<a href="/counter?count=0">Reset</a>
</body>
</html>`);
});

server.get('/counter/click', (req, res) => {
	const current = parseCount(req.url.searchParams);
	const nextCount = current + counterState.step;

	counterState.totalClicks += 1;
	counterState.lastUpdated = new Date().toISOString();

	res.redirect('/counter?count=' + nextCount);
});
```

Request flow:

1. `GET /counter` reads `?count=` (defaults to `0`) and renders the page with a button pointing to `/counter/click?count=0`.
2. Clicking the button requests `GET /counter/click?count=0`.
3. The server increments `counterState.totalClicks`, computes `nextCount = current + counterState.step`, and responds with `302 Found` and `location: /counter?count=1`.
4. The browser follows the redirect to `GET /counter?count=1` and displays the updated count alongside the server-side totals.

### Cookies and visit tracking

`req.cookies` is a `CookieStore` parsed from the incoming `cookie` header.
Changes made with `req.cookies.set()` are appended as `set-cookie` headers when
`res.end()`, `res.send()`, or `res.write_head()` runs.

```js
server.get('/visits', (req, res) => {
	const previous = Number.parseInt(req.cookies.get('visits'), 10) || 0;
	const visits = previous + 1;

	req.cookies.set('visits', String(visits), {
		path: '/',
		'max-age': 86400,
		httponly: true,
		samesite: 'Lax',
	});

	res.json({ visits });
});
```

### Middleware, wildcards, regex routes, and error pages

`server.use()` runs middleware in registration order until a handler ends the
response without calling `next()`. Route patterns support exact paths, trailing
`*` wildcards, and regular expressions.

```js
// Request logger middleware.
server.use((req, res, next) => {
	console.log(`${req.method} ${req.url.pathname}`);
	next();
});

// Wildcard route matching any path under /files/.
server.get('/files/*', (req, res) => {
	res.json({ relative: req.relative });
});

// Regex route with an error response helper.
server.get(/^\/items\/(\d+)$/, (req, res) => {
	const id = Number.parseInt(req.url.pathname.split('/').pop(), 10);
	if (id === 0) {
		return res.error(404, 'Item not found');
	}
	res.json({ id });
});
```

### WebSockets

Register a WebSocket route with `server.ws(path, callback)`. The callback
receives a wrapped request object with `send()`, `close()`, and event emitter
methods for `message` (a `Buffer`), `close`, `drain`, `pause`, and `resume`.

```js
const clients = new Set();

server.ws('/ws', ws => {
	clients.add(ws);

	ws.on('message', data => {
		const msg = data.toString();
		for (const client of clients) {
			client.send(msg);
		}
	});

	ws.on('close', () => {
		clients.delete(ws);
	});
});
```

For lower-level control (origins, subprotocols, broadcasting, or client
connections), require `./lib/websocket` directly. See [api.md](./api.md) for the
full class list.

### Static files, directory listings, and executable templates

`nodehttp.static(root, options)` serves files from `root` and executes files
whose extensions match `options.execute` (default `['.php', '.jhtml']`).

```js
const path = require('path');

server.use(
	nodehttp.static(path.join(__dirname, 'public'), {
		index: ['index.html', 'index.php'],
		execute: ['.php', '.jhtml'],
		etag: true,
		max_age: 31536000,
		dot_files: 'ignore',
	})
);

server.use('/files', nodehttp.listing(path.join(__dirname, 'files')));
```

Inside a `.jhtml` or `.php` template, `<?js ... ?>` runs async JavaScript and
`<?= ... ?>` writes the expression result. Always sanitize query values with
`html.sanitize()` before writing them into HTML:

```html
<h1>Request path: <?= html.sanitize(req.url.pathname) ?></h1>
<?js
const name = req.url.searchParams.get('name') || 'world';
echo('<p>Hello, ' + html.sanitize(name) + '!</p>');
echo('<p>Server port: ' + server.config.port + '</p>');
?>
```

### HTTPS and reverse proxy headers

Pass `ssl` with TLS credentials to listen over HTTPS, and set `trust_proxy` to
CIDR ranges or presets (`loopback`, `linklocal`, `uniquelocal`) so
`req.forwarded` parses `x-forwarded-*`, `cf-connecting-ip`, and `x-real-ip`
from trusted proxies only.

```js
const fs = require('fs');
const nodehttp = require('@sysce/nodehttp');

const server = new nodehttp.Server({
	port: 443,
	ssl: {
		key: fs.readFileSync('/path/to/privkey.pem'),
		cert: fs.readFileSync('/path/to/fullchain.pem'),
	},
	trust_proxy: ['loopback'],
});

server.get('/whoami', (req, res) => {
	res.json({
		ip: req.forwarded.ip,
		protocol: req.forwarded.protocol,
		trusted: req.forwarded.trust,
	});
});
```

## Custom vs native server mode

`new nodehttp.Server(config)` defaults to `native: false`:

| Option / behavior | `native: false` (default) | `native: true` |
| --- | --- | --- |
| Transport | Node `net` / `tls` sockets (`setNoDelay(true)`) | Node `http` / `https` server |
| HTTP parser | Incremental `reader.create_request_parser` | Node built-in HTTP parser |
| Response writer | `Response` (corked HTTP/1.1 writes, HTTP/1.0 `content-length`) | `NativeResponseInterface` |
| Keep-alive config | `keep_alive: { timeout: 8000, requests: 1000 }` | Managed by Node `http` |
| Request body cap | `config.max_body` or `reader.max_body` (`413` on overflow) | `config.max_body` or `reader.max_body` (`413` on overflow) |
| WebSockets | Supported via `server.ws()` | Supported via `server.ws()` |
| Ephemeral port & shutdown | `port: 0` and `await server.close()` | `port: 0` and `await server.close()` |

```js
const nativeServer = new nodehttp.Server({
	port: 8080,
	native: true,
});
```

## API overview

| Export | Description |
| --- | --- |
| `Server` | HTTP/HTTPS server extending `Router` (supports `native`, `ssl`, `trust_proxy`, `keep_alive`, `close()`) |
| `Router` | Route table and dispatcher (`get`, `post`, `use`, `all`, `ws`, and 35 HTTP/WebDAV methods) |
| `Request` | Raw request wrapper (`headers`, `method`, `url`, `body`, `forwarded`, `protocol`, `secure`) |
| `Response` | Custom socket HTTP/1.0 and HTTP/1.1 response (`status`, `write_head`, `write`, `end`, `error`) |
| `static` | Static file middleware with ETag, `max_age`, compression, and `.php`/`.jhtml` execution |
| `listing` | HTML directory listing middleware |
| `date` | HTTP GMT date formatter, parser, and comparator |
| `fetch` | Alias for `globalThis.fetch` (Node 20+ built-in) |
| `wrap` | Wrapper map (`wrap.nodehttp` is the default request/response wrapper) |

See [api.md](./api.md) for every export, option, method, and 1.9.2 behavior
note.

## Tests and benchmarks

Zero external dependencies are required on Node 20+.

```sh
node --test test/*.test.js
node bench/http-bench.js
```

## License

GPL-3.0
