# nodehttp API reference

Complete reference for `@sysce/nodehttp` version `1.9.2`. Every signature and
default below reflects the actual source files on disk.

## Module exports (`index.js`)

| Export | Type | Description |
| --- | --- | --- |
| `Request` | class | Raw request object passed to wrappers |
| `Response` | class | Custom HTTP/1.0 and HTTP/1.1 socket response |
| `Router` | class | Route table and dispatcher (extends `EventEmitter`) |
| `Server` | class | HTTP/HTTPS server extending `Router` |
| `wrap` | object | Wrapper map: `{ nodehttp, express }` |
| `date` | object | Re-export of `./nhwrap/date` |
| `fetch` | function | Alias for `globalThis.fetch` (Node 20+ built-in) |
| `listing` | function | Re-export of `nhwrap.listing` |
| `static` | function | Re-export of `nhwrap.static` |

`exports.wrap.express` is a deprecated unimplemented stub (`HTTPExpressRequest`
and `HTTPExpressResponse`) retained for 1.9.x compatibility. Only
`exports.wrap.nodehttp` is implemented.

---

### `class Request extends EventEmitter`

Constructed by `Server` for each incoming HTTP request.

```js
new Request(server, data)
```

| Parameter | Type | Description |
| --- | --- | --- |
| `server` | `Server` | Owning server instance |
| `data` | `object` | Parsed request data from `reader.read_request` or `HTTPNativeRequest.read_data` |

#### Properties

| Property | Type | Description |
| --- | --- | --- |
| `headers` | `object` | Lowercased header map from `data.headers` |
| `server` | `Server` | Owning server instance |
| `method` | `string` | HTTP method (e.g. `'GET'`, `'POST'`) |
| `version` | `number` | HTTP version (`1` or `1.1`) |
| `protocol` | `string` | `'https:'` when `data.encrypted` is truthy, otherwise `'http:'` |
| `secure` | `boolean` | `true` when `this.protocol == 'https:'` |
| `ip` | `string` | `data.remoteAddress` |
| `connection` | `string \| undefined` | Set to `this.headers.connection` for both HTTP/1.0 and HTTP/1.1 |
| `url` | `string` | Raw request URL from `data.url` |
| `forwarded` | `object` | `{ host, ips, ip, protocol, trust }` |
| `body` | `Buffer \| string \| object` | Parsed body (see below) |

`forwarded` fields:

- `trust`: boolean indicating whether `this.ip` matches an entry in `server.config.trust_proxy` or `server.config['trust-proxy']` (expanding `Request.proxy_preset` keys) using CIDR matching for IPv4, IPv6, and IPv4-mapped `::ffff:` addresses. When `trust_proxy` is empty, proxy matching is skipped.
- `host`, `ips`, `ip`, `protocol`: `x-forwarded-host`, `x-forwarded-for`, `cf-connecting-ip`, `x-real-ip`, and `x-forwarded-proto` are read only when `forwarded.trust` is `true` (`forwarded.ips` is parsed lazily on first access). Otherwise `host` falls back to `headers['host'] || 'unknown'`, `ips` is `[]`, `ip` is `this.ip`, and `protocol` is `this.protocol`.

Body parsing based on `headers['content-type'].split(';')[0]`:

- `'text/plain'`: `this.body.toString()`.
- `'application/json'`: `JSON.parse(this.body)`; falls back to `{}` on error.
- `'application/x-www-form-urlencoded'`: `Object.fromEntries([...new URLSearchParams(this.body.toString()).entries()])`.
- Any other content type (or missing header): remains a `Buffer`.

#### `Request.proxy_preset`

Static lookup object used when checking `server.config.trust_proxy`:

```js
Request.proxy_preset = {
	loopback: ['127.0.0.1/8', '::1/128'],
	linklocal: ['169.254.0.0/16', 'fe80::/10'],
	uniquelocal: ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', 'fc00::/7'],
};
```

Entries expand recursively when matched against `this.ip` with CIDR support
for IPv4, IPv6, and `::ffff:` addresses.

---

### `class Response extends EventEmitter`

Low-level HTTP/1.0 and HTTP/1.1 response backed by a raw `net.Socket` or `tls.TLSSocket`.

```js
new Response(request, socket)
```

| Parameter | Type | Description |
| --- | --- | --- |
| `request` | `Request` | Associated request object |
| `socket` | `net.Socket \| tls.TLSSocket` | Client socket |

#### Properties

| Property | Type | Description |
| --- | --- | --- |
| `socket` | `net.Socket \| tls.TLSSocket` | Underlying socket |
| `request` | `Request` | Associated request |
| `headers` | `object` | Outgoing headers. For HTTP/1.1, initialized with `connection: 'keep-alive'` and `'keep-alive': 'timeout=<seconds>'`. `transfer-encoding: chunked` is added only when streaming without `content-length`. |
| `version` | `number` | Copied from `request.version` |
| `head_sent` | `boolean` | Set to `true` after `write_head` runs |
| `body_sent` | `boolean` | Set to `true` after `end` runs |
| `write_buffers` | `Array` | Buffer queue used only when `version == 1` |
| `[reader.http_impl]` | `object` | Internal state: `{ status: 200, message: 'OK', connection, content_length, transfer_encoding }` |

#### Methods

##### `write_head(status, headers = this.headers)`

Writes the HTTP status line and serialized headers to `this.socket`. When `status` changes from the current status code, updates the reason phrase from `reader.status_codes[status]` (or `'OK'`). Throws `Error('Response headers already sent')` if `this.head_sent` is already `true`. Rejects header names or values containing CR, LF, or NUL (`[\r\n\0]`) and enforces mutual exclusion of `transfer-encoding` and `content-length`. Array header values emit one header line per element.

##### `status(code, message)`

Sets the status code and reason phrase in `this[reader.http_impl]`. Defaults `message` to `reader.status_codes[code]` or `'OK'`.

##### `error(code, message, title = code)`

Sets status to `code`, sets `headers['content-type'] = 'text/html'`, and calls `this.end(...)` with a minimal HTML error page. `title` and `message` are HTML-escaped to prevent XSS. If `message` is an `Error`, formats it with `util.format(message)` inside `<pre>`.

##### `write(data)`

Writes a `string` or `Buffer` chunk. Calls `write_head` automatically for HTTP/1.1 if headers have not been sent. Throws `Error('Response ended')` if `this.body_sent` is `true`, and `TypeError` if `data` is not a string or `Buffer`. Returns `this` without writing if byte length is `0`. Uses chunked encoding framing when `version == 1.1` and `transfer_encoding == 'chunked'` without calling `Buffer.concat`. Buffers chunks in `this.write_buffers` for HTTP/1.0 so `content-length` can be computed before sending headers.

##### `end(data)`

Guards against double `end()` calls, optionally writes `data` when `data !== undefined`, and finalizes the response:

- HTTP/1.1 single-shot fast path: when `head_sent` is `false` and `end(data)` is called directly without prior `write()` calls, sets an exact `content-length` header and writes headers and body in one shot (coalescing bodies `<= 16 KiB` into a single `Buffer` write).
- HTTP/1.1 general path: sends headers if not yet sent; ends the socket if `connection != 'keep-alive'` on either response or request; writes `'0\r\n\r\n'` if chunked; otherwise throws `Error('No content-length specified')` when `content_length == null`.
- HTTP/1.0: concatenates `this.write_buffers`, sets `headers['content-length']` to the true byte length, calls `write_head` once, and writes the body before closing the socket.

Sets `this.body_sent = true` and emits `'end'`.

#### Events

| Event | Arguments | Description |
| --- | --- | --- |
| `'end'` | none | Emitted after `end()` completes |

---

### `class NativeResponseInterface extends Response`

Internal subclass of `Response` used when `Server` is created with `native: true`. Wraps Node's `http.ServerResponse` (stored on `this.socket`). Not exported directly on `index.js`.

Overrides:

- `write_head(status, headers)`: delegates to `this.socket.writeHead(status, headers)`.
- `write(data)`: delegates to `this.socket.write(data)` after sending head if needed.
- `end(data)`: delegates to `this.socket.end(data)` after sending head if needed, sets `this.body_sent = true`.

---

### `class Router extends EventEmitter`

Manages registered routes and internal aliases.

```js
new Router()
```

#### Properties

| Property | Type | Description |
| --- | --- | --- |
| `routes` | `Array<object>` | Entries of `{ method, type, path, callback, wrap }` |
| `aliases` | `Map` | Internal alias map populated by `alias()` |

#### Dynamically registered HTTP methods

The module attaches lowercase methods to `Router.prototype` for `'WS'`, `['USE', '*']`, `['ALL', '*']`, and every method in `reader.methods`:

`ws`, `use`, `all`, `acl`, `bind`, `checkout`, `connect`, `copy`, `delete`, `get`, `head`, `link`, `lock`, `m-search`, `merge`, `mkactivity`, `mkcalendar`, `mkcol`, `move`, `notify`, `options`, `patch`, `post`, `pri`, `propfind`, `proppatch`, `purge`, `put`, `rebind`, `report`, `search`, `source`, `subscribe`, `trace`, `unbind`, `unlink`, `unlock`, `unsubscribe`.

Signature for each generated method:

```js
router.<method>(...args)
```

Arguments are matched by type regardless of position:

| Argument match | Field | Default |
| --- | --- | --- |
| First `function` | `callback` | Required; throws `Error('Specify a callback')` if missing |
| First `string \| RegExp` | `path` | `undefined` (matches all paths) |
| First non-`RegExp` `object` | `wrap` | `exports.wrap.nodehttp` |

Returns `callback`.

#### `route(request, response, index = 0, err)`

Synchronous dispatcher that finds the next matching route starting at `index`, using an O(1) static route map for exact path routes (`HEAD` falls back to `GET`).

- WebSocket upgrade detection: `request.method == 'GET' && request.headers.upgrade !== undefined && /\bupgrade\b/i.test(request.headers['connection'] || '') && /^websocket$/i.test(request.headers['upgrade'])`. Matches routes with `method == 'WS'`.
- Applies `this.aliases` rewriting before route matching.
- HTTP matching: matches when `route.method == '*'`, `route.method == req_method`, or (`req_method == 'HEAD' && route.method == 'GET'`), using the precompiled `route.matcher` from `reader.compile_route`.
- For WebSocket routes, instantiates `WebSocketRequest` with `server.config.ws` defaults (`{ maxReceivedFrameSize: 0x10000, maxReceivedMessageSize: 0x100000, closeTimeout: 5000, disableNagleAlgorithm: true, assembleFragments: true }`), calls `readHandshake()` and `accept()`, attaches `send` and `close` from the accepted `WebSocketConnection` onto a wrapped `HTTPNodehttpRequest`, relays `message` (as a `Buffer`), `close`, `drain`, `pause`, and `resume`, and runs `callback(req_wrap)`. WebSocket handshake errors reject the upgrade with `400`.
- For HTTP routes, wraps `request` and `response` with `route.wrap.request` and `route.wrap.response` inside `try/catch`, cross-links `wrap_res.request = wrap_req` and `wrap_req.response = wrap_res`, and invokes `callback(wrap_req, wrap_res, next)`.
- `next()` advances to `end + 1` and stops if `response.body_sent` is `true`.
- Sync throws and rejected promises are logged with `console.error`: if `!response.head_sent`, sends `500` via `response.error(500)`; if `response.head_sent && !response.body_sent`, destroys the underlying socket.
- If no route matches and `!response.body_sent && !response.head_sent`, calls `response.error(404)`.

#### `alias(path, alias)`

Stores `this.aliases.set(path, alias)` and returns `this`. `route()` rewrites matching request paths before route dispatch.

---

### `class Server extends Router`

Creates and immediately listens on either a custom `net`/`tls` server (`native: false`) or Node's `http`/`https` server (`native: true`).

```js
new Server(config = {})
```

#### Config options

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `port` | `number` | `443` if `ssl` is set, else `80` | Port to listen on (`0` binds an ephemeral port) |
| `address` | `string` | `'0.0.0.0'` | Bind address |
| `ssl` | `object` | `undefined` | TLS options passed to `tls.Server` or `https.Server`; presence enables HTTPS |
| `log` | `boolean` | `false` | Logs `Listening on <url>` once on `'bound'` |
| `debug` | `boolean` | `false` | Prints `[id] ...` debug messages to stdout |
| `native` | `boolean` | `false` | Uses `http`/`https` when `true`, or custom `net`/`tls` reader when `false` |
| `trust_proxy` | `Array<string>` | `[]` | Trusted proxy IPs or `Request.proxy_preset` keys |
| `max_body` | `number` | `reader.max_body` (`1e7`) | Max request body size in bytes (`413` on overflow), enforced in both `native: false` and `native: true` |
| `keep_alive` | `object` | `{ timeout: 8000, requests: 1000 }` | Keep-alive settings when `native` is `false` (shallow-merged with defaults so setting one key preserves the other) |
| `keep_alive.timeout` | `number` | `8000` | Idle socket timeout in milliseconds (enforced by a single `unref()`'d sweep interval, cleared on `close()`) |
| `keep_alive.requests` | `number` | `1000` | Exact max requests per socket before closing (matches nginx `keepalive_requests 1000`) |
| `ws` | `object` | `{ maxReceivedFrameSize: 0x10000, maxReceivedMessageSize: 0x100000, closeTimeout: 5000, disableNagleAlgorithm: true, assembleFragments: true }` | Options merged into `WebSocketRequest` config for `server.ws()` routes |

In `native: false` mode, pipelined HTTP/1.1 requests on a single socket are serialized through a per-socket queue so responses are written in request order. On a WebSocket upgrade, `parser.drain()` extracts any unread pipelined WebSocket frame bytes and hands them back to the socket via `socket.unshift()`. In `native: true` mode, the `upgrade` listener strictly checks for WebSocket upgrades before dispatching to `server.ws()`.

#### Properties

| Property | Type | Description |
| --- | --- | --- |
| `config` | `object` | Merged configuration object |
| `ssl` | `boolean` | `typeof config.ssl == 'object' && config.ssl != null` |
| `server` | `net.Server \| tls.Server \| http.Server \| https.Server` | Underlying Node server |
| `debug_trace` | `Array` | Last 5 debug entries pushed by `debug()` (populated only when `config.debug` is `true`) |

#### Methods

##### `debug(id, ...data)`

Returns immediately when `this.config.debug` is falsy. When `this.config.debug` is `true`, appends `data` to `this.debug_trace` (trimming older entries to keep up to 5-6 items) and logs `[id] ...`.

##### `close()`

Closes the underlying server, destroys open custom sockets or closes idle native connections, and returns a Promise that resolves once closed.

#### Events

| Event | Arguments | Description |
| --- | --- | --- |
| `'bound'` | `url: URL` | Emitted when the server starts listening (`0.0.0.0` is displayed as `127.0.0.1`) |

#### Native mode body limit and WebSockets

When `native: true`, `HTTPNativeRequest.read_data` enforces `server.config.max_body` (default `reader.max_body`, 10 MB) and responds with `413` on overflow. `server.ws()` is supported in `native: true` mode via the Node HTTP `upgrade` event.

#### Example

```js
const nodehttp = require('@sysce/nodehttp');

const server = new nodehttp.Server({
	port: 8080,
	address: '127.0.0.1',
	log: true,
});

server.get('/hello', (req, res) => {
	res.json({ ok: true, ip: req.forwarded.ip });
});

server.ws('/socket', ws => {
	ws.on('message', buf => {
		ws.send('echo: ' + buf.toString());
	});
});
```

---

## Request parser and helpers (`reader.js`)

| Export | Type | Description |
| --- | --- | --- |
| `methods` | `Array<string>` | 35 uppercase HTTP/WebDAV method names |
| `http_impl` | `Symbol` | Internal symbol linking wrappers to underlying request/response objects |
| `pathname(url)` | function | Extracts `URL.pathname` using base `'http:0'`; returns `url` on parse error |
| `make_regex(path, flags)` | function | Escapes regex metacharacters, converts `*` to `.*?`, anchors with `^` |
| `string_or_regex(input, meta)` | function | Converts non-`*` pattern to regex (appends `*` for `meta == 'USE'`) or returns string |
| `test_strex(input, match, meta)` | function | Returns `true` if `!match \|\| match == '*'`; handles `RegExp`, `USE`, wildcard strings, and exact equality |
| `compile_route(route_path, type)` | function | Precompiles a route pattern into a matcher function used by `Router.route` |
| `create_request_parser(options)` | function | Incremental RFC 9112 HTTP/1.x stream parser returning `{ feed(chunk), stop(), drain() }`. Buffers partial headers, `Content-Length`, `Transfer-Encoding: chunked`, and pipelined requests; returns `400` on malformed/smuggled requests, `413` over `max_body`, and `431` over `max_header_size`. `drain()` returns and clears any unread buffered bytes. |
| `max_body` | `number` | `1e7` (10 MB) |
| `read_response(data)` | function | Parses raw HTTP response bytes into `{ status, message, http, headers, errors, body }` |
| `read_request(data, socket)` | function | Parses raw HTTP request bytes into `{ method, url, http, headers, errors, body, encrypted, remoteAddress }` |
| `status_codes` | `object` | Map of HTTP status codes (100-511) to reason phrases |

`create_request_parser` enforces RFC 9112 validation and rejects with `400` on: both `Transfer-Encoding` and `Content-Length` present, non-`chunked` `Transfer-Encoding`, whitespace before `:`, `obs-fold` continuation lines, non-`tchar` header names, bare CR/LF/NUL in header values, extra request-line tokens, missing/duplicate/invalid `Host` on HTTP/1.1, invalid or conflicting `Content-Length`, and oversized or unsafe chunk hex sizes. Parsed `headers` maps use `Object.create(null)`.

`read_response` slices up to `max_body * 10` bytes; `read_request` slices up to `max_body` bytes. Both slice `result.body` from `headers_end + 4` (or an empty `Buffer` when no header terminator is present). `read_request` lowercases header names and records malformed lines in `result.errors`; `read_response` preserves original header case.

`methods` list:

`ACL`, `BIND`, `CHECKOUT`, `CONNECT`, `COPY`, `DELETE`, `GET`, `HEAD`, `LINK`, `LOCK`, `M-SEARCH`, `MERGE`, `MKACTIVITY`, `MKCALENDAR`, `MKCOL`, `MOVE`, `NOTIFY`, `OPTIONS`, `PATCH`, `POST`, `PRI`, `PROPFIND`, `PROPPATCH`, `PURGE`, `PUT`, `REBIND`, `REPORT`, `SEARCH`, `SOURCE`, `SUBSCRIBE`, `TRACE`, `UNBIND`, `UNLINK`, `UNLOCK`, `UNSUBSCRIBE`.

---

## Default wrapper (`nhwrap/index.js`)

Exported on `index.js` as `wrap.nodehttp`.

| Export | Type | Description |
| --- | --- | --- |
| `request` | class | `HTTPNodehttpRequest` |
| `response` | class | `HTTPNodehttpResponse` |
| `static` | function | Static file and template middleware factory |
| `listing` | function | Directory listing middleware factory |
| `ReqURL` | class | `URL` subclass with `path` getter |

### `class ReqURL extends URL`

Adds one getter:

- `get path()`: returns `this.href.substr(this.origin.length)` (pathname + search + hash).

### `class HTTPNodehttpRequest extends EventEmitter`

Wraps a raw `Request` stored at `this[reader.http_impl]`.

| Property / Getter | Type | Description |
| --- | --- | --- |
| `headers` | `Headers` | Lazy case-insensitive header wrapper (instantiated on first access) |
| `time` | `Date` | Lazy request receipt timestamp |
| `cookies` | `CookieStore` | Lazy cookie store parsed from `headers.get('cookie')` |
| `url` | `ReqURL` | Lazy normalized URL (collapses repeated slashes/backslashes only before `?`/`#`, falling back to `localhost` on parse failure) |
| `relative` (getter) | `string` | Path relative to `this.route.path` resolved via `path.posix.resolve` |
| `method`, `route`, `server`, `body`, `forwarded`, `secure` | proxied | Getters and setters proxied to `this[reader.http_impl]` |

When handling a WebSocket route, `Router.prototype.route` also attaches `send(data)` and `close(code, reason)` and emits `'message'` (receiving a `Buffer`), `'close'`, `'drain'`, `'pause'`, and `'resume'`.

### `class HTTPNodehttpResponse extends EventEmitter`

Wraps a raw `Response` or `NativeResponseInterface` stored at `this[reader.http_impl]`.

| Property / Getter | Type | Description |
| --- | --- | --- |
| `headers` | `Headers` | Lazy case-insensitive header wrapper (instantiated on first access; `json()`, `redirect()`, `write_head()`, and `send_file()` write directly to the underlying header map when untouched) |
| `execute_sent` | `boolean` | Set to `true` when `execute()` runs |
| `head_sent`, `body_sent`, `end`, `write` | proxied | Proxied to `this[reader.http_impl]` |
| `status(code, message)` | method | Prototype method delegating to `this[reader.http_impl].status(code, message)` |

#### Static properties and methods

- `HTTPNodehttpResponse.mimes`: Map of 90+ lowercase file extensions (without leading dot) to MIME types (including `html`, `css`, `js`, `json`, `png`, `svg`, `webp`, `woff`, `wasm`, `ttf`, `mp4`, `webm`, `pdf`, `zip`, and others). Defaults to `'application/octet-stream'` when an extension is not listed.
- `HTTPNodehttpResponse.template_cache_max`: Maximum number of compiled template entries held in the bounded LRU cache (default `256`).
- `HTTPNodehttpResponse.clear_template_cache()`: Empties the compiled template LRU cache.
- `HTTPNodehttpResponse.file_cache_max_bytes`: Maximum total bytes held in the bounded LRU static file cache for non-executable files `<= 512 KiB` (default `32 * 1024 * 1024`, 32 MiB). Stores raw bytes, ETag, `Last-Modified`, and compressed variants (Brotli quality 4, gzip, deflate) keyed by file path, `mtimeMs`, and size.
- `HTTPNodehttpResponse.clear_file_cache()`: Empties the static file LRU cache and resets its byte counter to `0`.

#### Methods

##### `etag(data)`

Returns a quoted SHA-1 entity tag: `'"' + byteLengthHex + '-' + sha1Base64.substring(0, 27) + '"'`.

##### `send(data)`

If `typeof data == 'number'`, calls `this.status(data)` and `this.end()`. Otherwise calls `this.end(data)`.

##### `json(data)`

Sets `content-type` to `'application/json'` and calls `this.send(JSON.stringify(data))`.

##### `redirect(...args)`

Finds the first `string` argument as the URL (throws `Error('Invalid URL.')` if missing or if the URL contains CR, LF, or NUL) and the first `number` argument as the status code (default `302`). Sets `location` and calls `this.end()`.

##### `write_head(status, headers)`

Appends every entry in `this.request.cookies.modifications` as a `set-cookie` header. Converts `Headers` instances using `Object.fromEntries([...headers.entriesAll()])`, then delegates to `this[reader.http_impl].write_head(status, headers)`.

##### `parse_accept(string)`

Parses comma-separated accept headers into a `Map` sorted descending by numeric quality weight, stripping leading `x-` prefixes.

##### `compress(body)`

Parses `accept-encoding` with `parse_accept()` and picks the highest-quality (`q`) supported encoding among `'br'` (when `this.version > 1`), `'gzip'`, and `'deflate'`. Honors `'identity'` when its `q` value is greater than or equal to the best supported encoding. If no encoding is selected, pipes a stream directly or calls `this.end(body)`. Otherwise sets `content-encoding` (or `content-coding` for HTTP/1.0) and pipes through the corresponding `zlib` transform stream.

##### `do_cache(do_etag, modified)`

Skips caching when `cache-control` (HTTP/1.1) or `pragma` (HTTP/1.0) matches `/\bno-cache\b/i`. Evaluates `if-none-match` (`*`, weak `W/` tags, and comma-separated tag lists) with RFC 7232 section 3.3 precedence over `if-modified-since` when `do_etag` is truthy. Otherwise parses `if-modified-since` and requires a valid non-`NaN` date before sending `304` and returning `true`.

##### `send_file(file, options = {})`

Serves a file from disk with status `200` and `date` header.

- If `options.execute` is an array containing the file extension, sets `content-type` to `'text/html'` and runs the template through the cached file executor with `options.global`.
- Otherwise sets `content-type` from `HTTPNodehttpResponse.mimes[ext.substr(1)] || 'application/octet-stream'`.
- Sets `last-modified` unless `options.last_modified == false`.
- Sets `cache-control: max-age=<options.max_age>` if `!isNaN(options.max_age)`.
- Awaits `options.set_headers(this, file, stats)` if it is a function.
- Calls `this.do_cache(false, stats.mtimeMs)`.
- For `HEAD` requests on non-executable files, sets `content-length` and ends the response without reading or compressing the file.
- For non-executable files, sets `accept-ranges: bytes` unless `options.accept_ranges === false`. When `options.accept_ranges !== false` and a single byte range (`bytes=start-end`, `bytes=start-`, or `bytes=-suffix`) is requested, streams the slice with status `206`, `content-range`, and `content-length` (removing `transfer-encoding` and skipping compression). Out-of-range or invalid single ranges return `416` with `content-range: bytes */<size>`. Multi-range or unknown units fall back to `200`.
- For files `< 6e6` bytes (6 MB), reads the full file (using the bounded LRU `file_cache` for files `<= 512 KiB`). When `options.compress !== false`, `stats.size >= 1024`, and the MIME type is compressible, sets `vary: Accept-Encoding`, compresses one-shot with `br` (quality 4), `gzip`, or `deflate` per `accept-encoding`, and sets `content-encoding` (or `content-coding` on HTTP/1.0). Sets `etag` unless `options.etag == false`, checks `do_cache`, and calls `this.end(data)`.
- For files `>= 6e6` bytes, streams the file through `this.compress(...)` when `options.compress !== false` and the MIME type is compressible (setting `vary: Accept-Encoding` and handling stream errors), or pipes the raw file stream otherwise.

##### `execute_base(ctx, filename)`

Builds the sandbox globals passed into executed templates and `require()`d modules:

| Global | Type | Description |
| --- | --- | --- |
| `__dirname` | `string` | `path.dirname(filename)` |
| `__filename` | `string` | Full template/module path |
| `global` | `object` | Shared context object `ctx` |
| `count(obj)` | function | Returns length for arrays/strings or key count for objects |
| `file(rel)` | function | Resolves `rel` against `__dirname` |
| `html` | object | `{ sanitize(str), redirect(url) }`; `sanitize(str)` escapes the 5 HTML entities (`&`, `<`, `>`, `"`, `'`), and `redirect(url)` escapes `url` with `sanitize(url)` before rendering the meta refresh tag |
| `fetch` | function | Alias for `globalThis.fetch` |
| `setTimeout`, `setInterval`, `clearTimeout`, `clearInterval` | functions | Standard Node timers |
| `process` | object | Node `process` |
| `req` | `HTTPNodehttpRequest` | Current request |
| `res` | `HTTPNodehttpResponse` | Current response |
| `server` | `Server` | Owning server |
| `nodehttp` | object | `nhwrap` exports |
| `fs` | object | Node `fs` module |
| `path` | object | Node `path` module |
| `btoa(str)` | function | UTF-8 to base64 |
| `atob(str)` | function | Base64 to UTF-8 |
| `include(file)` | async function | Reads and executes another template (wraps `.js` files in `<?js ... ?>`), sharing `ctx` |
| `require(spec)` | function | Sandboxed CommonJS `require` rooted at `__dirname` with per-request cache |
| `filemtime(file)` | async function | Returns `mtimeMs` for `base.file(file)` |
| `handle_uncaught(err)` | function | Echoes HTML-sanitized error inside `<pre>` and logs to `console.error` |
| `echo(...args)` | function | Formats each arg with `util.format`, calls `this.write(...)`, returns `true` |
| `header(raw, replace = true, status)` | function | Parses status lines and HTTP headers directly. `replace = true` calls `headers.set()`; `replace = false` calls `headers.append()`. Explicit numeric `status` takes precedence over a parsed status line, which takes precedence over `302` for `Location`. |

##### `execute(source, body, end_auto, ctx = {})`

Sets `this.execute_sent = true`, builds `base = this.execute_base(ctx, source)`, compiles `body` with `syntax(body.toString(), source, true)`, and runs it inside an `AsyncFunction` with `this` bound to `ctx`. Compiled templates are cached in a bounded LRU map (`HTTPNodehttpResponse.template_cache_max = 256`, cleared with `HTTPNodehttpResponse.clear_template_cache()`), keyed by path, `mtimeMs`, size, and context keys for file execution (`send_file`, `include`, `listing`, and `static` error pages) and by source, body content, and context keys for direct `execute()` calls. On error, logs to `console.error` and writes a sanitized `<pre>` error block. Calls `this.end()` if `end_auto` is truthy.

### `static(root, options = {})`

Returns middleware `(req, res, next)` that serves files from `root`.

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `root` | `string` | `root` arg | Base directory on disk |
| `index` | `Array<string> \| false` | `['index.html', 'index.php']` | Directory index candidates |
| `execute` | `Array<string>` | `['.php', '.jhtml']` | Extensions executed via `res.execute` |
| `etag` | `boolean` | `true` | Enables ETag generation |
| `compress` | `boolean` | `true` | Enables one-shot compression for `< 6 MB` compressible files (`>= 1 KB`) |
| `accept_ranges` | `boolean` | `true` | Enables `accept-ranges: bytes` and single-range `206`/`416` responses |
| `fallthrough` | `boolean` | `true` | Calls `next()` on missing/forbidden files when no custom error page is set |
| `error` | `string \| false` | `false` | Path to executable error template receiving `{ error: { title, code, message } }` |
| `last_modified` | `boolean` | `true` | Sends `last-modified` header |
| `redirect` | `boolean` | `true` | 301-redirects directory index requests lacking a trailing slash |
| `dot_files` | `'ignore' \| 'allow' \| 'deny'` | `'ignore'` | `'ignore'` returns 404, `'deny'` returns 403, `'allow'` serves dotfiles. Checks every segment of the relative path (blocking `/.git/config` and `/.env/foo`, including after index resolution). |
| `max_age` | `number` | `31536000` | Value for `cache-control: max-age=...` (1 year in seconds) |
| `set_headers` | `function` | `undefined` | Optional `async (res, file, stats)` hook passed to `send_file` |
| `global` | `object` | `undefined` | Optional template context passed to `execute` |

### `listing(folder)`

Returns middleware `(req, res, next)` that renders `nhwrap/listing.php` when the resolved path is a directory inside `folder`, blocks path traversal outside `folder`, or calls `next()` otherwise.

`static`, `listing`, and `execute_base`'s `include()` all enforce boundary-checked path resolution via `safe_resolve`.

---

## Headers (`nhwrap/headers.js`)

Case-insensitive header map backing `HTTPNodehttpRequest.headers` and `HTTPNodehttpResponse.headers`.

```js
new Headers(data = {})
```

| Method | Return | Description |
| --- | --- | --- |
| `get(header)` | `string \| null` | Joined value (`', '`) or `null` if absent |
| `getAll(header)` | `Array \| null` | Array of values or `null` if absent |
| `has(header)` | `boolean` | Case-insensitive existence check |
| `delete(header)` | `boolean` | Deletes header, returns result of `delete` |
| `set(header, value)` | `void` | Sets value (replaces existing value, including arrays). Rejects CR, LF, or NUL (`[\r\n\0]`) in header names and values. |
| `append(header, value)` | `void` | Sets if absent, else concatenates into an array. Rejects CR, LF, or NUL (`[\r\n\0]`) in header names and values. |
| `forEach(callback, thisArg)` | `void` | Iterates `(value, header, this)` |
| `keys()` | generator | Yields lowercased header names |
| `entries()` | generator | Yields `[header, get(header)]` |
| `entriesAll()` | generator | Yields `[header, getAll(header)]` |
| `values()` | generator | Yields `get(header)` |
| `[Symbol.iterator]()` | generator | Alias for `entries()` |
| `normal_header(header)` | `string` | Lowercases header; throws `TypeError` if not a string |
| `normal_value(value)` | `any` | Recursively maps arrays; returns scalars unchanged |

---

## Cookies (`nhwrap/cookies.js`)

```js
new CookieStore(value)
```

### Instance properties and methods

| Member | Description |
| --- | --- |
| `value` | Parsed cookie map keyed by cookie name |
| `modifications` | Array of serialized `set-cookie` strings queued for `write_head` |
| `read(value)` | Merges `CookieStore.parse_object(value, true)` into `this.value` |
| `equals_cookie(c1, c2)` | Compares `name` property of cookie objects or strings |
| `get(cookie)` | Returns a shallow copy of the matching cookie object, or `undefined` |
| `getAll(cookie)` | Returns an array of matching cookie object copies, or `undefined` |
| `delete(cookie)` | Removes the first match from `this.value` and pushes `${c}=;` to `modifications` |
| `set(name, value, options)` | Accepts `(name, value, options)` or a cookie object (`name`, `value`, `path`, `domain`, `expires`, `maxAge`/`max_age`, `httpOnly`/`http_only`, `secure`, `sameSite`/`samesite`). Keys `this.value` by `cookie.name` and pushes `CookieStore.format(cookie)` to `modifications` |

### Static properties and methods

| Member | Description |
| --- | --- |
| `CookieStore.max_size` | `4096` (max formatted cookie length) |
| `CookieStore.parse(string)` | Parses semicolon-delimited cookies (splitting on the first `=` to preserve `=` in base64/JWT values) and attributes (`domain`, `expires`, `path`, `httponly` -> `http_only`, `samesite` -> `sameSite`, `secure`, `priority`) into an array of objects |
| `CookieStore.format(parsed)` | Formats a cookie object (or array of objects) into a `; `-joined `Set-Cookie` string without trailing semicolon, truncated to `max_size`. Supports `sameSite`/`samesite`, `httpOnly`/`http_only`, `maxAge`/`max_age`, `path`, `domain`, `expires`, and `secure` |
| `CookieStore.parse_object(string, detail)` | Returns `{ [name]: detail ? cookieObj : cookieValue }` |
| `CookieStore.format_object(object)` | Formats a map of cookies via `CookieStore.format` without mutating input entries |

---

## Date utilities (`nhwrap/date.js`)

Re-exported on `index.js` as `nodehttp.date`.

| Export | Description |
| --- | --- |
| `days` | `['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']` |
| `months` | `['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']` |
| `format(date)` | Formats a `Date` or epoch ms as `'Day, DD Mon YYYY HH:MM:SS GMT'` using UTC fields (including `getUTCMonth()`) |
| `parse(date)` | Parses a GMT header string, epoch ms, or `Date` using `Date.UTC(...)` with milliseconds set to `0`; returns `new Date(NaN)` on malformed input |
| `compare(date1, date2)` | Returns `true` if `parse(date1)` is strictly greater than `parse(date2)` (second precision, guarding invalid dates) |

---

## Template compiler (`nhwrap/syntax.js`)

```js
const syntax = require('@sysce/nodehttp/nhwrap/syntax');
const jsSource = syntax(templateString, sourceName, handleError);
```

Compiles mixed HTML and embedded JavaScript into a single strict-mode JS body that calls `echo(...)`:

- `<?js ... ?>`: strips the first token after `<?` (`js`) and emits the remaining code verbatim.
- `<?= ... ?>`: strips `=` and emits `echo(<expression>);`.
- Outside tags: splits on line breaks and emits `echo("line1\n"+\n"line2");`.
- Appends `//# sourceURL=<sourceName>` when `sourceName` is provided.
- `handleError` is accepted but unused.

---

## Directory listing template (`nhwrap/listing.php`)

Executed by `nhwrap.listing(folder)` with `{ folder: current }` as context.

- Renders an HTML table with sortable **Name**, **Size**, and **Date modified** columns (click or Enter/Space to toggle sort order).
- Sets the page heading and `<title>` to `Index of <req.url.pathname>`.
- Shows a `[parent directory]` link when `req.url.pathname != '/'`.
- Lists entries from `fs.promises.readdir(folder)` using `fs.promises.stat`, catching per-entry `stat()` errors (dangling symlinks or `EACCES`) and skipping broken entries, sorting directories before files symmetrically and formatting sizes in decimal units (`0 B`, `1 B`, `KB`, `MB`, `GB`, `TB`, `PB`).
- Skips `.` and `..` client-side. Adds `draggable='true'` with `DownloadURL` drag data on files.

---

## Bundled WebSocket stack (`lib/`)

`lib/websocket.js` exports:

| Export | Module |
| --- | --- |
| `server` | `WebSocketServer` |
| `client` | `WebSocketClient` |
| `router` | `WebSocketRouter` |
| `frame` | `WebSocketFrame` |
| `request` | `WebSocketRequest` |
| `connection` | `WebSocketConnection` |
| `w3cwebsocket` | `W3CWebSocket` |
| `deprecation` | `Deprecation` |
| `version` | `package.json` version string |

### `W3CWebSocket` (`lib/W3CWebSocket.js`)

Browser-compatible WebSocket client backed by `WebSocketClient` and `yaeti.EventTarget`.

```js
new W3CWebSocket(url, protocols, origin, headers, requestOptions, clientConfig)
```

- Always forces `clientConfig.assembleFragments = true`.
- Ready-state constants (both static and on prototype): `CONNECTING` (`0`), `OPEN` (`1`), `CLOSING` (`2`), `CLOSED` (`3`).
- Read-only getters: `url`, `readyState`, `protocol`, `extensions`, `bufferedAmount` (always `0`).
- Read/write property: `binaryType` (default `'buffer'`; setter stores value without validation).
- Methods:
  - `send(data)`: sends UTF-8 string, `Buffer`, `ArrayBuffer`, or `ArrayBufferView`. Throws if `readyState !== OPEN`.
  - `close(code, reason)`: initiates close handshake; if still `CONNECTING`, emits `error` and `close` (1006) immediately and closes once connected.
- Events (via `addEventListener` / `on*`): `'open'`, `'message'` (`event.data`), `'error'`, `'close'` (`code`, `reason`, `wasClean`).
- Since `1.9.1`, `onMessage` passes `message.utf8Data` for UTF-8 frames and `message.binaryData` for binary frames. `lib/WebSocketServer.js` uses bundled `./debug`, `lib/WebSocketRequest.js` and `lib/WebSocketClient.js` use WHATWG `URL`, and `lib/utils.js` / `lib/FastBufferList.js` use `Buffer.from` / `Buffer.allocUnsafe` with zero Node 24 deprecation warnings.

### `WebSocketRequest` (`lib/WebSocketRequest.js`)

Represents an incoming HTTP Upgrade handshake.

```js
new WebSocketRequest(socket, httpRequest, serverConfig)
```

- Properties: `socket`, `httpRequest`, `resource`, `resourceURL`, `host`, `key`, `webSocketVersion` (`8` or `13`), `origin`, `requestedProtocols`, `protocolFullCaseMap`, `requestedExtensions`, `cookies`, `remoteAddress`, `remoteAddresses`, `serverConfig`.
- Methods:
  - `readHandshake()`: parses URL, validates `Host`, `Sec-WebSocket-Key`, and `Sec-WebSocket-Version` (throws error with `httpCode: 426` for unsupported versions), reads `Origin`, `Sec-WebSocket-Protocol`, `X-Forwarded-For` (unless `serverConfig.ignoreXForwardedFor`), extensions (if `serverConfig.parseExtensions`), and cookies (if `serverConfig.parseCookies`).
  - `parseExtensions(extensionsString)`: parses extension names and parameters into arrays.
  - `parseCookies(str)`: parses `Cookie` header into `[{ name, value }]`.
  - `accept(acceptedProtocol, allowedOrigin, cookies)`: sends `101 Switching Protocols`, validates optional subprotocol and `Set-Cookie` objects (`name`, `value`, `path`, `domain`, `expires`, `maxage`, `secure`, `httponly`), returns a `WebSocketConnection`. May only be called once.
  - `reject(status = 403, reason, extraHeaders)`: writes rejection HTTP response with `X-WebSocket-Reject-Reason` and ends the socket.
- Events: `'requestAccepted'` (`connection`), `'requestRejected'` (`request`), `'requestResolved'` (`request`).

### `WebSocketConnection` (`lib/WebSocketConnection.js`)

Active WebSocket connection wrapping a TCP/TLS socket. Enforces RFC 6455 section 5.1 masking on client-to-server frames (dropping with `1002` on unmasked client frames), checks `maxReceivedMessageSize` on the first fragment and caps continuation fragments at `1024`, rejects 1-byte close payloads and wire status `1015`, caps outgoing UTF-8 close reasons to 123 bytes without splitting multi-byte codepoints, allows 125-byte `ping()`/`pong()` payloads, uses `node:buffer` `isUtf8` with a fallback validator, and destroys the socket when `closeTimeout` expires.

#### Close reason constants

`CLOSE_REASON_NORMAL` (1000), `CLOSE_REASON_GOING_AWAY` (1001), `CLOSE_REASON_PROTOCOL_ERROR` (1002), `CLOSE_REASON_UNPROCESSABLE_INPUT` (1003), `CLOSE_REASON_RESERVED` (1004), `CLOSE_REASON_NOT_PROVIDED` (1005), `CLOSE_REASON_ABNORMAL` (1006), `CLOSE_REASON_INVALID_DATA` (1007), `CLOSE_REASON_POLICY_VIOLATION` (1008), `CLOSE_REASON_MESSAGE_TOO_BIG` (1009), `CLOSE_REASON_EXTENSION_REQUIRED` (1010), `CLOSE_REASON_INTERNAL_SERVER_ERROR` (1011), `CLOSE_REASON_TLS_HANDSHAKE_FAILED` (1015). Also `CLOSE_DESCRIPTIONS` mapping each code to a string.

#### Methods

| Method | Description |
| --- | --- |
| `send(data, cb)` | Calls `sendBytes` for `Buffer`, otherwise `sendUTF` |
| `sendUTF(data, cb)` | Sends UTF-8 text frame (fragmented if above threshold) |
| `sendBytes(data, cb)` | Sends binary frame (`Buffer` required) |
| `ping(data)` | Sends ping control frame (truncates payload > 125 bytes) |
| `pong(binaryPayload)` | Sends pong control frame |
| `pause()` / `resume()` | Pauses/resumes underlying socket and frame parsing |
| `close(reasonCode = 1000, description)` | Initiates clean close handshake |
| `drop(reasonCode = 1002, description, skipCloseFrame)` | Forcefully closes and destroys socket |
| `sendFrame(frame, cb)` | Masks (if client) and writes a `WebSocketFrame` |
| `sendCloseFrame(reasonCode, description, cb)` | Writes a close frame and ends the socket |

#### Events

| Event | Arguments | Description |
| --- | --- | --- |
| `'message'` | `{ type: 'utf8', utf8Data }` or `{ type: 'binary', binaryData }` | Emitted when a complete message is received (`assembleFragments: true`) |
| `'frame'` | `frame: WebSocketFrame` | Emitted for each frame when `assembleFragments: false` |
| `'ping'` | `cancel: function, data: Buffer` | Calling `cancel()` suppresses the automatic pong |
| `'pong'` | `data: Buffer` | Received pong payload |
| `'close'` | `reasonCode: number, description: string` | Emitted once when the connection closes |
| `'error'` | `error: Error` | Socket error |
| `'drain'`, `'pause'`, `'resume'` | none | Relayed socket stream events |

### `WebSocketServer` (`lib/WebSocketServer.js`)

Attaches to one or more Node `http.Server` / `https.Server` instances to handle `upgrade` events.

```js
new WebSocketServer(config)
```

| Config option | Default | Description |
| --- | --- | --- |
| `httpServer` | `null` | Required `http.Server` / `https.Server` (or array) |
| `maxReceivedFrameSize` | `0x10000` (64 KiB) | Max incoming frame size |
| `maxReceivedMessageSize` | `0x100000` (1 MiB) | Max assembled message size |
| `fragmentOutgoingMessages` | `true` | Split large outgoing messages |
| `fragmentationThreshold` | `0x4000` (16 KiB) | Outgoing frame split threshold |
| `keepalive` | `true` | Enable idle keepalive pings |
| `keepaliveInterval` | `20000` | Keepalive ping interval (ms) |
| `dropConnectionOnKeepaliveTimeout` | `true` | Drop unresponsive peers |
| `keepaliveGracePeriod` | `10000` | Wait after ping before dropping (ms) |
| `useNativeKeepalive` | `false` | Use TCP keep-alive instead of WS ping/pong |
| `assembleFragments` | `true` | Assemble fragmented messages before emitting `'message'` |
| `autoAcceptConnections` | `false` | Accept all upgrades automatically |
| `ignoreXForwardedFor` | `false` | Ignore `X-Forwarded-For` header |
| `parseCookies` | `true` | Parse `Cookie` header |
| `parseExtensions` | `true` | Parse `Sec-WebSocket-Extensions` header |
| `disableNagleAlgorithm` | `true` | Calls `socket.setNoDelay(true)` |
| `closeTimeout` | `5000` | Close handshake timeout (ms) |

Methods: `mount(config)`, `unmount()`, `closeAllConnections()`, `broadcast(data)`, `broadcastUTF(utfData)`, `broadcastBytes(binaryData)`, `shutDown()`.

Events: `'request'` (`WebSocketRequest`), `'connect'` (`WebSocketConnection`), `'close'` (`connection, reasonCode, description`), `'upgradeError'` (`error`).

### `WebSocketClient` (`lib/WebSocketClient.js`)

```js
new WebSocketClient(config)
```

Defaults: `maxReceivedFrameSize: 0x100000` (1 MiB), `maxReceivedMessageSize: 0x800000` (8 MiB), `fragmentOutgoingMessages: true`, `fragmentationThreshold: 0x4000` (16 KiB), `webSocketVersion: 13` (8 or 13), `assembleFragments: true`, `disableNagleAlgorithm: true`, `closeTimeout: 5000`, `tlsOptions: {}`.

Methods:
- `connect(requestUrl, protocols, origin, headers, extraRequestOptions)`
- `abort()`

Events: `'connect'` (`WebSocketConnection`), `'connectFailed'` (`Error`), `'httpResponse'` (`response, client`).

### `WebSocketRouter` (`lib/WebSocketRouter.js`)

Mounts path/protocol handlers onto a `WebSocketServer`.

```js
new WebSocketRouter({ server })
```

Methods: `attachServer(server)`, `detachServer()`, `mount(path, protocol, callback)`, `unmount(path, protocol)`, `pathToRegExp(path)`, `findHandlerIndex(pathString, protocol)`.

### `WebSocketRouterRequest` (`lib/WebSocketRouterRequest.js`)

Passed to `WebSocketRouter` callbacks. Properties: `webSocketRequest`, `protocol` (or `null`), `origin`, `resource`, `resourceURL`, `httpRequest`, `remoteAddress`, `webSocketVersion`, `requestedExtensions`, `cookies`.

Methods: `accept(origin, cookies)`, `reject(status, reason, extraHeaders)`.
Events: `'requestAccepted'`, `'requestRejected'`.

### `WebSocketFrame` (`lib/WebSocketFrame.js`)

Low-level RFC 6455 frame parser/serializer.

```js
new WebSocketFrame(maskBytes, frameHeader, config)
```

Methods: `addData(bufferList)`, `throwAwayPayload(bufferList)`, `toBuffer(nullMask)`, `toString()`.
Key fields: `fin`, `rsv1`, `rsv2`, `rsv3`, `mask`, `opcode`, `length`, `binaryPayload`, `closeStatus`, `protocolError`, `frameTooLarge`, `invalidCloseFrameLength`, `parseState`.
