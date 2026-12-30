# AGENTS.md: nodehttp

Guidance for anyone, human or agent, working in this repo. Read it before making
changes. nodehttp is a lightweight Express alternative for Node.js with custom
and native HTTP/HTTPS servers, middleware, static and template serving, and a
bundled WebSocket stack. It is published to npm as `@sysce/nodehttp` from
`Fracital/nodehttp`.

## What nodehttp does

nodehttp implements an HTTP/1.0 and HTTP/1.1 server directly on `net`/`tls` by
default (`native: false`), or wraps Node's `http`/`https` modules when
`native: true` is passed to `new Server(config)`. It provides Express-style
routing (`get`, `post`, `use`, `all`, `ws`, and the remaining HTTP methods in
`reader.js`), static file serving, `<?js` / `<?=` template execution,
directory listing, cookie and header helpers, and a bundled RFC 6455 WebSocket
implementation under `lib/`.

## Architecture map

- `index.js`: public entry point. Exports `Request`, `Response`, `Router`,
  `Server`, `wrap`, `date`, `fetch` (`globalThis.fetch`), `listing`, and `static`.
  Also defines `NativeResponseInterface`, `HTTPNativeRequest`,
  `HTTPExpressRequest`, and `HTTPExpressResponse` internally.
- `reader.js`: HTTP method list (`methods`), `http_impl` symbol, URL and pattern
  helpers (`pathname`, `make_regex`, `string_or_regex`, `test_strex`),
  `max_body`, `read_request`, `read_response`, and `status_codes`.
- `nhwrap/index.js`: default request/response wrapper (`exports.wrap.nodehttp`).
  Defines `ReqURL`, `HTTPNodehttpRequest`, `HTTPNodehttpResponse`, `static`,
  and `listing`.
- `nhwrap/headers.js`: case-insensitive `Headers` class with `get`, `getAll`,
  `has`, `delete`, `set`, `append`, `forEach`, and iterators.
- `nhwrap/cookies.js`: `CookieStore` class with instance methods and static
  `parse`, `format`, `parse_object`, and `format_object` helpers.
- `nhwrap/date.js`: HTTP GMT date helpers (`days`, `months`, `format`, `parse`,
  `compare`).
- `nhwrap/syntax.js`: tokenizer and compiler for `<?js ... ?>` and
  `<?= ... ?>` executable templates.
- `nhwrap/listing.php`: HTML directory listing template executed by
  `nhwrap.listing`.
- `lib/`: bundled WebSocket stack (adapted from `WebSocket-Node`) and `yaeti`
  event shim (`Event`, `EventTarget`). Key entry points are
  `lib/websocket.js`, `lib/W3CWebSocket.js`, `lib/WebSocketServer.js`,
  `lib/WebSocketClient.js`, `lib/WebSocketRequest.js`,
  `lib/WebSocketConnection.js`, `lib/WebSocketRouter.js`,
  `lib/WebSocketRouterRequest.js`, and `lib/WebSocketFrame.js`.
- `BENCHMARKS.md`: canonical benchmark results and chart embeds mirrored with
  `readme.md` (`## Benchmarks`) and rendered by `holywisp pm-build`.

## Git commits

- Commit only when the user asks for a commit in the current turn.
- Commits are SSH-signed as `David Reed <reedswork@proton.me>`.
- No AI attribution anywhere. No `Co-Authored-By` trailer naming a model, tool,
  or agent, and no "Generated with" line in commit messages, PR descriptions, or
  files.
- Push only to `git@github.com:Fracital/nodehttp.git` (SSH as `e9x`). Never push
  through `github2`, `haveajew`, or `epsteinjeff`.
- The subject states what the code does after the change. Wrap the body at 72
  columns and state what was wrong, the cause, what changed, and what was
  tested.

## Writing, no slop

Every doc page, README, code comment, and commit message uses plain ASCII. No
em dashes, en dashes, curly quotes, or ellipsis characters.

- Sentence case headings. Plain verbs: is, has, does.
- None of: delve, pivotal, crucial, seamless, robust, testament, landscape,
  leverage, showcase, underscore, tapestry, vibrant, foster, garner, interplay,
  meticulous, additionally, ensuring, highlighting, empower, unlock, elevate,
  boasts, "serves as", "stands as", "not just", "not only", "in summary",
  "in conclusion", "important to note", "worth noting", "game-changer",
  "cutting-edge".
- Name the file, the option, the default, and the value. Cut vague sentences.
- Run this grep before handing off docs and fix every hit:

  ```sh
  grep -rnPi '\x{2014}|\x{2013}|[\x{201C}\x{201D}\x{2018}\x{2019}\x{2026}]|\b(delve|pivotal|crucial|seamless|robust|testament|landscape|leverage|showcase|underscore|tapestry|vibrant|foster|garner|interplay|meticulous|boasts|additionally|ensuring|highlighting|empower|unlock|elevate)\b|serves as|stands as|not just|not only|in summary|in conclusion|important to note|worth noting|game.changer|cutting.edge' AGENTS.md api.md readme.md BENCHMARKS.md
  ```

## Local tooling

- Never invoke `npm` directly in shell commands or briefs.
- Use `node`, `node --test`, and `holywisp` for local checks and execution.

## Release and nightly conventions

- `1.9.0` is the preserved forgotten release on the `release/1.9.0` branch.
  Keep it matching the historical `1.9.0` behavior.
- `1.9.1+` carries refactors, bug fixes, and optimizations on top of `1.9.0`.
- Nightly builds publish from `main` via `.github/workflows/release.yml` using
  npm OIDC Trusted Publishing.
