# nodehttp

Lightweight Express alternative for Node.js with custom and native HTTP/HTTPS
servers, middleware, static and template serving, and bundled WebSockets.

| Package | Docs | Source |
| --- | --- | --- |
| [@sysce/nodehttp on npm](https://www.npmjs.com/package/@sysce/nodehttp) | [API reference](./api.md) | [Fracital/nodehttp](https://github.com/Fracital/nodehttp) |

## Features

- Express-style routing (`get`, `post`, `use`, `all`, `ws`, and all 35 HTTP/WebDAV methods in `reader.js`).
- Two server modes: a custom HTTP/1.0 and HTTP/1.1 parser on `net`/`tls` (`native: false`, default) or Node's built-in `http`/`https` modules (`native: true`).
- Built-in WebSocket route handling via `server.ws(...)`, backed by the bundled stack in `lib/`.
- Static file serving (`nodehttp.static`) with MIME lookup, ETag, `last-modified`, `max-age`, dotfile rules, and streaming compression (`gzip`, `deflate`, `br`).
- Executable templates (`<?js ... ?>` and `<?= ... ?>`) for `.php` and `.jhtml` files by default.
- Directory listings via `nodehttp.listing(folder)`.
- Case-insensitive `Headers`, `CookieStore`, GMT date helpers (`nodehttp.date`), and `nodehttp.fetch` (`globalThis.fetch` on Node 20+, with `node-fetch` fallback).

## Installation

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

## WebSockets

Register a WebSocket route with `server.ws(path, callback)`. The callback
receives a wrapped request object with `send()`, `close()`, and event emitter
methods for `message` (a `Buffer`), `close`, `drain`, `pause`, and `resume`.

```js
server.ws('/ws', ws => {
	ws.on('message', data => {
		ws.send('echo: ' + data.toString());
	});

	ws.on('close', () => {
		console.log('client disconnected');
	});
});
```

For lower-level control (origins, subprotocols, broadcasting, or client
connections), require `./lib/websocket` directly. See [api.md](./api.md) for the
full class list.

## Static files and templates

`nodehttp.static(root, options)` serves files from `root` and executes files
whose extensions match `options.execute` (default `['.php', '.jhtml']`).

```js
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

Inside a template file, `<?js ... ?>` runs async JavaScript and `<?= ... ?>`
writes the expression result:

```html
<h1>Request path: <?= req.url.pathname ?></h1>
<?js
echo('<p>Server port: ' + server.config.port + '</p>');
?>
```

## Custom vs native server mode

`new nodehttp.Server(config)` defaults to `native: false`:

- **`native: false` (default):** runs directly on Node `net` or `tls` sockets
  using the incremental HTTP/1.x parser `reader.create_request_parser` and
  `Response`. Supports `Content-Length`, `Transfer-Encoding: chunked`,
  pipelining, `400`/`413`/`431` limits, and `config.keep_alive`
  (`timeout: 8000` ms, `requests: 75`).
- **`native: true`:** wraps Node's `http` or `https` server via
  `NativeResponseInterface` and `HTTPNativeRequest.read_data` (10 MB body cap).

Both modes accept `port: 0` for an ephemeral port and expose `server.close()`,
which returns a Promise.

```js
const nativeServer = new nodehttp.Server({
	port: 8080,
	native: true,
});
```

## Tests and benchmarks

Zero external dependencies are required on Node 20+.

```sh
node --test test/*.test.js
node bench/http-bench.js
```

See [api.md](./api.md) for every export, option, method, and 1.9.1 behavior
note.

## License

GPL-3.0
