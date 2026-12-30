'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const nodehttp = require('../index');
const Headers = require('../nhwrap/headers');
const CookieStore = require('../nhwrap/cookies');
const date = require('../nhwrap/date');
const syntax = require('../nhwrap/syntax');
const nhwrap = require('../nhwrap');
const reader = require('../reader');

function createMockPair(options = {}) {
	const reqImpl = {
		method: options.method || 'GET',
		url: options.url || '/',
		headers: Object.assign({ host: 'localhost:8080' }, options.headers),
		route: options.route || null,
		server: options.server || {},
		body: options.body || Buffer.alloc(0),
		forwarded: { host: 'localhost:8080', ips: [], protocol: 'http', trust: false },
		secure: false,
	};

	const resImpl = {
		headers: Object.assign({}, options.resHeaders),
		version: options.version || 1.1,
		head_sent: false,
		body_sent: false,
		statusCode: 200,
		statusMessage: 'OK',
		written: [],
		headWrites: [],
		status(code, message) {
			this.statusCode = code;
			if (message !== undefined) this.statusMessage = message;
		},
		write_head(status, headers) {
			this.head_sent = true;
			this.headWrites.push({ status, headers: Object.assign({}, headers) });
		},
		write(data) {
			if (!this.head_sent) this.write_head(this.statusCode, this.headers);
			if (data !== undefined) this.written.push(Buffer.from(data));
		},
		end(data) {
			if (!this.head_sent) this.write_head(this.statusCode, this.headers);
			if (data !== undefined) this.write(data);
			this.body_sent = true;
		},
	};

	const req = new nhwrap.request(reqImpl);
	const res = new nhwrap.response(resImpl);
	req.response = res;
	res.request = req;

	return {
		req,
		res,
		reqImpl,
		resImpl,
		body() {
			return Buffer.concat(resImpl.written).toString('utf8');
		},
		rawBody() {
			return Buffer.concat(resImpl.written);
		},
	};
}

async function withTempDir(fn) {
	const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'nodehttp-nhwrap-'));
	try {
		return await fn(dir);
	} finally {
		await fs.promises.rm(dir, { recursive: true, force: true });
	}
}

test('Headers normalizes keys without mutating caller object', () => {
	const input = { 'Content-Type': 'text/plain', 'X-Multi': ['a', 'b'] };
	const h = new Headers(input);

	assert.equal(h.get('content-type'), 'text/plain');
	assert.equal(h.get('CONTENT-TYPE'), 'text/plain');
	assert.deepEqual(h.getAll('x-multi'), ['a', 'b']);

	h.set('Content-Type', 'application/json');
	assert.equal(input['Content-Type'], 'text/plain');
	assert.equal(h.get('content-type'), 'application/json');

	const clone = new Headers(h);
	clone.append('x-multi', 'c');
	assert.deepEqual(h.getAll('x-multi'), ['a', 'b']);
	assert.deepEqual(clone.getAll('x-multi'), ['a', 'b', 'c']);
});

test('Headers handles forEach, nested arrays, and prototype collisions', () => {
	const h = new Headers();
	assert.equal(h.has('toString'), false);
	assert.equal(h.has('constructor'), false);
	assert.equal(h.get('toString'), null);

	h.set('X-Test', ['one', ['two', 'three']]);
	assert.deepEqual(h.getAll('x-test'), ['one', ['two', 'three']]);

	h.set('toString', 'custom');
	assert.equal(h.has('toString'), true);
	assert.equal(h.get('tostring'), 'custom');

	const seen = [];
	const ctx = { tag: 'ctx' };
	h.forEach(function (value, key, self) {
		assert.equal(this, ctx);
		assert.equal(self, h);
		seen.push([key, value]);
	}, ctx);

	assert.deepEqual(seen, [
		['x-test', 'one, two,three'],
		['tostring', 'custom'],
	]);

	h.set('X-Test', ['replaced']);
	assert.deepEqual(h.getAll('x-test'), ['replaced']);
});

test('CookieStore parses base64/JWT values with = and formats cleanly', () => {
	const parsed = CookieStore.parse(
		'token=eyJhbGciOi==; Path=/app; Domain=example.com; Max-Age=3600; HttpOnly; Secure; SameSite=Lax; Expires=Wed, 21 Oct 2015 07:28:00 GMT'
	);
	assert.equal(parsed.length, 1);
	assert.equal(parsed[0].name, 'token');
	assert.equal(parsed[0].value, 'eyJhbGciOi==');
	assert.equal(parsed[0].path, '/app');
	assert.equal(parsed[0].domain, 'example.com');
	assert.equal(parsed[0].maxAge, 3600);
	assert.equal(parsed[0].http_only, true);
	assert.equal(parsed[0].secure, true);
	assert.equal(parsed[0].sameSite, 'lax');
	assert.equal(parsed[0].expires instanceof Date, true);

	const formatted = CookieStore.format(parsed[0]);
	assert.equal(formatted.endsWith(';'), false);
	assert.match(formatted, /^token=eyJhbGciOi==; Path=\/app; Domain=example\.com; Expires=Wed, 21 Oct 2015 07:28:00 GMT; Max-Age=3600; Secure; HttpOnly; SameSite=lax$/);

	const arrFormatted = CookieStore.format([
		{ name: 'a', value: '1', path: '/' },
		{ name: 'b', value: '2', httpOnly: true, sameSite: 'Strict', max_age: 60 },
	]);
	assert.equal(arrFormatted, 'a=1; Path=/; b=2; Max-Age=60; HttpOnly; SameSite=Strict');

	// Unbound call must work in strict mode
	const { format_object } = CookieStore;
	const orig = { sid: 'abc==' };
	assert.deepEqual(format_object(orig), ['sid=abc==']);
	assert.equal(orig.sid, 'abc==');
});

test('CookieStore.set keys by cookie name and accepts options or object', () => {
	const store = new CookieStore('init=1');
	store.set('a', 'val=1', { path: '/', httpOnly: true, secure: true, sameSite: 'Lax', maxAge: 120 });
	store.set({ name: 'b', value: 'two', samesite: 'None', http_only: true });

	assert.equal(store.get('a').value, 'val=1');
	assert.equal(store.get('b').value, 'two');
	assert.equal(store.value['[object Object]'], undefined);
	assert.equal(store.modifications.length, 2);
	assert.equal(store.modifications[0], 'a=val=1; Path=/; Max-Age=120; Secure; HttpOnly; SameSite=Lax');
	assert.equal(store.modifications[1], 'b=two; HttpOnly; SameSite=None');

	store.delete('init');
	assert.equal(store.get('init'), undefined);
	assert.equal(store.modifications[2], 'init=;');
});

test('date format, parse, and compare handle UTC and malformed input', () => {
	const d = new Date(Date.UTC(2024, 11, 31, 23, 59, 59));
	assert.equal(date.format(d), 'Tue, 31 Dec 2024 23:59:59 GMT');

	const jan31 = date.parse('Wed, 31 Jan 2024 12:00:00 GMT');
	assert.equal(jan31.getUTCFullYear(), 2024);
	assert.equal(jan31.getUTCMonth(), 0);
	assert.equal(jan31.getUTCDate(), 31);
	assert.equal(jan31.getUTCHours(), 12);

	const bad = date.parse('not-a-date');
	assert.equal(Number.isNaN(bad.getTime()), true);
	assert.equal(date.format(bad), '');

	assert.equal(date.compare('Wed, 31 Jan 2024 12:00:01 GMT', 'Wed, 31 Jan 2024 12:00:00 GMT'), true);
	assert.equal(date.compare('Wed, 31 Jan 2024 12:00:00 GMT', 'Wed, 31 Jan 2024 12:00:00 GMT'), false);
	assert.equal(date.compare('invalid', d), false);
	assert.equal(date.compare(d, 'invalid'), false);
});

test('syntax handles js, expression, empty, unclosed tags and preserves lines', () => {
	const tpl = 'line1\n<?= "hi" ?>\n<??><?js\nconst x = 42;\nreturn x;\n?>';
	const compiled = syntax(tpl, 'test.php');

	const out = [];
	const fn = new Function('echo', compiled);
	const ret = fn(val => out.push(val));
	assert.equal(ret, 42);
	assert.equal(out.join(''), 'line1\nhi\n');
	assert.match(compiled, /\/\/# sourceURL=test\.php$/);

	// Unclosed tag is still compiled instead of silently dropped
	const unclosedOut = [];
	new Function('echo', syntax('pre <?js echo("tail");'))(val => unclosedOut.push(val));
	assert.equal(unclosedOut.join(''), 'pre tail');

	// Verify line numbers match source
	const lineTpl = 'a\nb\nc\n<?js\nthrow new Error("boom");\n?>';
	const lineCompiled = syntax(lineTpl, 'line-check.php');
	const lines = lineCompiled.split('\n');
	const boomLine = lines.findIndex(line => line.includes('throw new Error("boom")')) + 1;
	assert.equal(boomLine, 5);
});

test('HTTPNodehttpResponse parse_accept sorts descending and strips x- prefix', () => {
	const { res } = createMockPair();
	const accept = res.parse_accept('identity;q=0.2, x-gzip;q=0.9, deflate;q=0.5, br;q=1.0');
	assert.deepEqual([...accept.entries()], [
		['br', 1],
		['gzip', 0.9],
		['deflate', 0.5],
		['identity', 0.2],
	]);
});

test('HTTPNodehttpResponse syncs headers and cookies on end()', () => {
	const { req, res, resImpl, body } = createMockPair();
	res.headers.set('content-type', 'application/json');
	req.cookies.set('session', 'xyz==', { path: '/', httpOnly: true });
	res.end('{"ok":true}');

	assert.equal(resImpl.headWrites.length, 1);
	assert.equal(resImpl.headWrites[0].headers['content-type'], 'application/json');
	assert.equal(resImpl.headWrites[0].headers['set-cookie'], 'session=xyz==; Path=/; HttpOnly');
	assert.equal(body(), '{"ok":true}');
});

test('execute_base count works and include blocks traversal', async () => {
	await withTempDir(async dir => {
		const outside = path.join(path.dirname(dir), 'outside-' + Date.now() + '.js');
		await fs.promises.writeFile(outside, 'echo("leaked");');
		try {
			await fs.promises.writeFile(path.join(dir, 'part.php'), '<?js echo(count([1, 2, 3]) + ":" + count("ab") + ":" + count({ a: 1 })); ?>');
			const { res, body } = createMockPair();
			const base = res.execute_base({}, path.join(dir, 'index.php'));

			assert.equal(base.count('hello'), 5);
			assert.equal(base.count([1, 2, 3]), 3);
			assert.equal(base.count({ a: 1, b: 2 }), 2);
			assert.throws(() => base.count(123), TypeError);

			await base.include('part.php');
			assert.equal(body(), '3:2:1');

			await assert.rejects(() => base.include('../' + path.basename(outside)), /Access denied/);
		} finally {
			await fs.promises.rm(outside, { force: true });
		}
	});
});

test('send_file resolves on 200, 304 etag/mtime, execute, and rejects on missing', async () => {
	await withTempDir(async dir => {
		const txt = path.join(dir, 'hello.txt');
		await fs.promises.writeFile(txt, 'hello world');

		// 200
		const p1 = createMockPair();
		await p1.res.send_file(txt, { etag: true, last_modified: true });
		assert.equal(p1.resImpl.statusCode, 200);
		assert.equal(p1.body(), 'hello world');
		const etag = p1.res.headers.get('etag');
		const lastMod = p1.res.headers.get('last-modified');
		assert.ok(etag);
		assert.ok(lastMod);

		// 304 via If-None-Match
		const p2 = createMockPair({ headers: { 'if-none-match': etag } });
		await p2.res.send_file(txt, { etag: true, last_modified: true });
		assert.equal(p2.resImpl.statusCode, 304);
		assert.equal(p2.body(), '');

		// 304 via If-Modified-Since
		const p3 = createMockPair({ headers: { 'if-modified-since': lastMod } });
		await p3.res.send_file(txt, { etag: true, last_modified: true });
		assert.equal(p3.resImpl.statusCode, 304);

		// execute template
		const php = path.join(dir, 'page.php');
		await fs.promises.writeFile(php, 'sum=<?= 2 + 3 ?>');
		const p4 = createMockPair();
		await p4.res.send_file(php, { execute: ['.php'] });
		assert.equal(p4.resImpl.statusCode, 200);
		assert.equal(p4.body(), 'sum=5');

		// missing file rejects with 404
		const p5 = createMockPair();
		await assert.rejects(() => p5.res.send_file(path.join(dir, 'missing.txt')), err => err === 404);
	});
});

test('static serves index, dotfiles, fallthrough, and blocks traversal', async () => {
	await withTempDir(async dir => {
		await fs.promises.writeFile(path.join(dir, 'index.html'), '<h1>Home</h1>');
		await fs.promises.writeFile(path.join(dir, '.secret'), 'topsecret');
		const sibling = dir + '2';
		await fs.promises.mkdir(sibling, { recursive: true });
		await fs.promises.writeFile(path.join(sibling, 'leak.txt'), 'nope');

		try {
			const mw = nhwrap.static(dir, { fallthrough: true });

			// trailing slash redirect for directory index
			const r1 = createMockPair({ url: '/static', route: { path: '/static' } });
			await mw(r1.req, r1.res, () => { throw new Error('unexpected next'); });
			assert.equal(r1.resImpl.statusCode, 301);
			assert.equal(r1.res.headers.get('location'), '/static/');

			// serve index
			const r2 = createMockPair({ url: '/static/', route: { path: '/static' } });
			await mw(r2.req, r2.res, () => { throw new Error('unexpected next'); });
			assert.equal(r2.resImpl.statusCode, 200);
			assert.equal(r2.body(), '<h1>Home</h1>');

			// dotfile ignore -> fallthrough
			let nextCalled = false;
			const r3 = createMockPair({ url: '/.secret', route: { path: '/' } });
			await mw(r3.req, r3.res, () => { nextCalled = true; });
			assert.equal(nextCalled, true);

			// path traversal blocked (sibling prefix trick)
			let travNext = false;
			const r4 = createMockPair({ url: '/static/%2e%2e/' + path.basename(sibling) + '/leak.txt', route: { path: '/static' } });
			await mw(r4.req, r4.res, () => { travNext = true; });
			assert.equal(travNext, true);
		} finally {
			await fs.promises.rm(sibling, { recursive: true, force: true });
		}
	});
});

test('listing renders 0-byte file, sorts dirs first, and blocks traversal', async () => {
	await withTempDir(async dir => {
		await fs.promises.writeFile(path.join(dir, 'empty.txt'), '');
		await fs.promises.writeFile(path.join(dir, 'one.txt'), 'a');
		await fs.promises.mkdir(path.join(dir, 'sub'));

		const mw = nhwrap.listing(dir);

		// valid listing
		const r1 = createMockPair({ url: '/files/', route: { path: '/files' } });
		await mw(r1.req, r1.res, () => { throw new Error('unexpected next'); });
		const html = r1.body();
		assert.equal(r1.resImpl.statusCode, 200);
		assert.match(html, /empty\.txt/);
		assert.match(html, /"0 B"/);
		assert.match(html, /"1 B"/);
		assert.ok(html.indexOf('"sub"') < html.indexOf('"empty.txt"'));

		// traversal blocked when req.relative tries to escape root
		const r2 = createMockPair({ url: '/files/', route: { path: '/files' } });
		Object.defineProperty(r2.req, 'relative', { value: '/%2e%2e/secret' });
		await mw(r2.req, r2.res, () => { throw new Error('unexpected next'); });
		assert.equal(r2.resImpl.statusCode, 403);

		// sibling prefix traversal blocked
		const r3 = createMockPair({ url: '/files/', route: { path: '/files' } });
		Object.defineProperty(r3.req, 'relative', { value: '/../' + path.basename(dir) + '2/secret' });
		await mw(r3.req, r3.res, () => { throw new Error('unexpected next'); });
		assert.equal(r3.resImpl.statusCode, 403);
	});
});

test('html.sanitize escapes only the 5 HTML entities and preserves plain ASCII', async () => {
	const { res, body } = createMockPair();
	const base = res.execute_base({}, path.join(__dirname, 'test.php'));

	assert.equal(base.html.sanitize('hello world 123'), 'hello world 123');
	assert.equal(
		base.html.sanitize(`<script attr="a" single='b'>&</script>`),
		'&lt;script attr=&quot;a&quot; single=&#39;b&#39;&gt;&amp;&lt;/script&gt;'
	);
	assert.equal(base.html.sanitize(null), 'null');
	assert.equal(base.html.sanitize(undefined), 'undefined');
	assert.equal(base.html.sanitize(42), '42');

	const origErr = console.error;
	console.error = () => {};
	try {
		await res.execute(path.join(__dirname, 'err.php'), '<?js throw new Error("<script>alert(1)</script>"); ?>', true);
	} finally {
		console.error = origErr;
	}
	const out = body();
	assert.match(out, /^<pre>/);
	assert.ok(out.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
	assert.equal(out.includes('&#115;'), false);
});

test('template cache reuses compiled files, invalidates on edit, separates ctx keys, and evicts LRU', async () => {
	await withTempDir(async dir => {
		nhwrap.response.clear_template_cache();
		const origMax = nhwrap.response.template_cache_max;
		const origReadFile = fs.promises.readFile;
		const readCounts = new Map();

		fs.promises.readFile = async (target, ...args) => {
			const key = String(target);
			readCounts.set(key, (readCounts.get(key) || 0) + 1);
			return origReadFile.call(fs.promises, target, ...args);
		};

		try {
			// Repeated send_file exec hits readFile only once
			const tpl = path.join(dir, 'page.php');
			await fs.promises.writeFile(tpl, 'v1=<?= a ?>');

			const p1 = createMockPair();
			await p1.res.send_file(tpl, { execute: ['.php'], global: { a: 1 } });
			assert.equal(p1.body(), 'v1=1');

			const p2 = createMockPair();
			await p2.res.send_file(tpl, { execute: ['.php'], global: { a: 2 } });
			assert.equal(p2.body(), 'v1=2');
			assert.equal(readCounts.get(tpl), 1);

			// Different ctx keys compile separately and bind accurately
			const tplCtx = path.join(dir, 'ctx.php');
			await fs.promises.writeFile(tplCtx, '<?js echo(typeof x !== "undefined" ? "x=" + x : "y=" + y); ?>');

			const c1 = createMockPair();
			await c1.res.send_file(tplCtx, { execute: ['.php'], global: { x: 10 } });
			assert.equal(c1.body(), 'x=10');

			const c2 = createMockPair();
			await c2.res.send_file(tplCtx, { execute: ['.php'], global: { y: 20 } });
			assert.equal(c2.body(), 'y=20');

			// Editing file invalidates cache and renders new output
			await fs.promises.writeFile(tpl, 'v2-longer=<?= a ?>');
			const p3 = createMockPair();
			await p3.res.send_file(tpl, { execute: ['.php'], global: { a: 3 } });
			assert.equal(p3.body(), 'v2-longer=3');
			assert.equal(readCounts.get(tpl), 2);

			// Repeated listing() hits readFile on listing.php only once
			const listingTpl = path.join(__dirname, '..', 'nhwrap', 'listing.php');
			const listingMw = nhwrap.listing(dir);
			const l1 = createMockPair({ url: '/', route: { path: '/' } });
			await listingMw(l1.req, l1.res, () => { throw new Error('unexpected next'); });
			const l2 = createMockPair({ url: '/', route: { path: '/' } });
			await listingMw(l2.req, l2.res, () => { throw new Error('unexpected next'); });
			assert.equal(readCounts.get(listingTpl), 1);

			// Direct res.execute() with modified body renders updated content
			const inlineSrc = path.join(dir, 'inline.php');
			const d1 = createMockPair();
			await d1.res.execute(inlineSrc, 'first=<?= n ?>', true, { n: 1 });
			assert.equal(d1.body(), 'first=1');

			const d2 = createMockPair();
			await d2.res.execute(inlineSrc, 'second=<?= n ?>', true, { n: 2 });
			assert.equal(d2.body(), 'second=2');

			// LRU eviction respects template_cache_max
			nhwrap.response.clear_template_cache();
			nhwrap.response.template_cache_max = 2;
			readCounts.clear();

			const fA = path.join(dir, 'a.php');
			const fB = path.join(dir, 'b.php');
			const fC = path.join(dir, 'c.php');
			await fs.promises.writeFile(fA, 'A');
			await fs.promises.writeFile(fB, 'B');
			await fs.promises.writeFile(fC, 'C');

			await createMockPair().res.send_file(fA, { execute: ['.php'] });
			await createMockPair().res.send_file(fB, { execute: ['.php'] });
			// Touch A so B becomes the oldest entry
			await createMockPair().res.send_file(fA, { execute: ['.php'] });
			// Inserting C evicts B
			await createMockPair().res.send_file(fC, { execute: ['.php'] });
			// A is still cached
			await createMockPair().res.send_file(fA, { execute: ['.php'] });
			assert.equal(readCounts.get(fA), 1);
			// B was evicted and must be re-read
			await createMockPair().res.send_file(fB, { execute: ['.php'] });
			assert.equal(readCounts.get(fB), 2);
		} finally {
			fs.promises.readFile = origReadFile;
			nhwrap.response.template_cache_max = origMax;
			nhwrap.response.clear_template_cache();
		}
	});
});

test('execute_base.header parses status lines and headers directly without clobbering status', () => {
	const src = path.join(__dirname, 'test.php');
	// Single header set, replace=true vs replace=false
	const p1 = createMockPair();
	const b1 = p1.res.execute_base({}, src);
	b1.header('X-Custom: one');
	assert.equal(p1.res.headers.get('x-custom'), 'one');
	b1.header('X-Custom: two', false);
	assert.deepEqual(p1.res.headers.getAll('x-custom'), ['one', 'two']);
	b1.header('X-Custom: three', true);
	assert.deepEqual(p1.res.headers.getAll('x-custom'), ['three']);

	// Location auto-sets 302
	const p2 = createMockPair();
	p2.res.execute_base({}, src).header('Location: /next');
	assert.equal(p2.resImpl.statusCode, 302);
	assert.equal(p2.res.headers.get('location'), '/next');

	// Location with explicit status keeps explicit status
	const p3 = createMockPair();
	p3.res.execute_base({}, src).header('Location: /perm', true, 301);
	assert.equal(p3.resImpl.statusCode, 301);
	assert.equal(p3.res.headers.get('location'), '/perm');

	// HTTP/1.1 status line sets status and message
	const p4 = createMockPair();
	p4.res.execute_base({}, src).header('HTTP/1.1 404 Not Found');
	assert.equal(p4.resImpl.statusCode, 404);
	assert.equal(p4.resImpl.statusMessage, 'Not Found');

	// HTTP/1.1 301 + Location preserves 301 instead of overwriting with 302
	const p5 = createMockPair();
	p5.res.execute_base({}, src).header('HTTP/1.1 301 Moved Permanently\r\nLocation: /new');
	assert.equal(p5.resImpl.statusCode, 301);
	assert.equal(p5.resImpl.statusMessage, 'Moved Permanently');
	assert.equal(p5.res.headers.get('location'), '/new');

	// Header values with colons and malformed lines without colons
	const p6 = createMockPair();
	p6.res.execute_base({}, src).header('malformed-no-colon\r\nX-Link: https://example.com:8443/a:b\r\nSet-Cookie: a=1\r\nSet-Cookie: b=2');
	assert.equal(p6.res.headers.get('x-link'), 'https://example.com:8443/a:b');
	assert.deepEqual(p6.res.headers.getAll('set-cookie'), ['a=1', 'b=2']);
});

test('static omits dead listing default and send_file compresses <6MB compressible files with q negotiation', async () => {
	await withTempDir(async dir => {
		const mw = nhwrap.static(dir);
		assert.equal('listing' in mw, false);

		const bigHtml = '<html><body>' + 'hello world '.repeat(200) + '</body></html>';
		const htmlPath = path.join(dir, 'page.html');
		await fs.promises.writeFile(htmlPath, bigHtml);

		// gzip compression for >= 1KB compressible file
		const pGzip = createMockPair({ headers: { 'accept-encoding': 'gzip' } });
		await pGzip.res.send_file(htmlPath);
		assert.equal(pGzip.resImpl.statusCode, 200);
		assert.equal(pGzip.res.headers.get('content-encoding'), 'gzip');
		assert.equal(pGzip.res.headers.get('vary'), 'Accept-Encoding');
		assert.equal(zlib.gunzipSync(pGzip.rawBody()).toString('utf8'), bigHtml);
		const gzipEtag = pGzip.res.headers.get('etag');
		assert.ok(gzipEtag && gzipEtag.includes('-gzip"'));

		// 304 via encoding-scoped ETag
		const p304 = createMockPair({ headers: { 'accept-encoding': 'gzip', 'if-none-match': gzipEtag } });
		await p304.res.send_file(htmlPath);
		assert.equal(p304.resImpl.statusCode, 304);
		assert.equal(p304.rawBody().length, 0);

		// q-weight selection picks br over gzip when br has higher q
		const pBr = createMockPair({ headers: { 'accept-encoding': 'gzip;q=0.5, br;q=1.0' } });
		await pBr.res.send_file(htmlPath);
		assert.equal(pBr.res.headers.get('content-encoding'), 'br');
		assert.equal(zlib.brotliDecompressSync(pBr.rawBody()).toString('utf8'), bigHtml);

		// identity with higher q skips compression
		const pId = createMockPair({ headers: { 'accept-encoding': 'gzip;q=0.4, identity;q=0.9' } });
		await pId.res.send_file(htmlPath);
		assert.equal(pId.res.headers.get('content-encoding'), null);
		assert.equal(pId.body(), bigHtml);

		// compress: false opt-out
		const pOptOut = createMockPair({ headers: { 'accept-encoding': 'gzip' } });
		await pOptOut.res.send_file(htmlPath, { compress: false });
		assert.equal(pOptOut.res.headers.get('content-encoding'), null);
		assert.equal(pOptOut.body(), bigHtml);

		// < 1KB text stays uncompressed
		const smallPath = path.join(dir, 'small.txt');
		await fs.promises.writeFile(smallPath, 'tiny text');
		const pSmall = createMockPair({ headers: { 'accept-encoding': 'gzip' } });
		await pSmall.res.send_file(smallPath);
		assert.equal(pSmall.res.headers.get('content-encoding'), null);
		assert.equal(pSmall.body(), 'tiny text');

		// non-compressible MIME (.png) stays uncompressed even when >= 1KB
		const pngPath = path.join(dir, 'img.png');
		const pngBuf = Buffer.alloc(2048, 0x42);
		await fs.promises.writeFile(pngPath, pngBuf);
		const pPng = createMockPair({ headers: { 'accept-encoding': 'gzip' } });
		await pPng.res.send_file(pngPath);
		assert.equal(pPng.res.headers.get('content-encoding'), null);
		assert.deepEqual(pPng.rawBody(), pngBuf);
	});
});

test('send_file supports single-range 206 Partial Content and 416 Range Not Satisfiable', async () => {
	await withTempDir(async dir => {
		const txt = path.join(dir, 'sample.txt');
		await fs.promises.writeFile(txt, 'hello world');

		// Closed range bytes=0-4, removes transfer-encoding and skips compression
		const p1 = createMockPair({
			headers: { range: 'bytes=0-4', 'accept-encoding': 'gzip' },
			resHeaders: { 'transfer-encoding': 'chunked' },
		});
		await p1.res.send_file(txt);
		assert.equal(p1.resImpl.statusCode, 206);
		assert.equal(p1.res.headers.get('accept-ranges'), 'bytes');
		assert.equal(p1.res.headers.get('content-range'), 'bytes 0-4/11');
		assert.equal(p1.res.headers.get('content-length'), '5');
		assert.equal(p1.res.headers.has('transfer-encoding'), false);
		assert.equal(p1.res.headers.get('content-encoding'), null);
		assert.equal(p1.body(), 'hello');

		// Suffix range bytes=-5
		const p2 = createMockPair({ headers: { range: 'bytes=-5' } });
		await p2.res.send_file(txt);
		assert.equal(p2.resImpl.statusCode, 206);
		assert.equal(p2.res.headers.get('content-range'), 'bytes 6-10/11');
		assert.equal(p2.res.headers.get('content-length'), '5');
		assert.equal(p2.body(), 'world');

		// Open-ended range bytes=6-
		const p3 = createMockPair({ headers: { range: 'bytes=6-' } });
		await p3.res.send_file(txt);
		assert.equal(p3.resImpl.statusCode, 206);
		assert.equal(p3.res.headers.get('content-range'), 'bytes 6-10/11');
		assert.equal(p3.res.headers.get('content-length'), '5');
		assert.equal(p3.body(), 'world');

		// Out-of-range bytes=50-60 -> 416
		const p4 = createMockPair({ headers: { range: 'bytes=50-60' } });
		await p4.res.send_file(txt);
		assert.equal(p4.resImpl.statusCode, 416);
		assert.equal(p4.res.headers.get('content-range'), 'bytes */11');
		assert.equal(p4.res.headers.get('content-length'), '0');
		assert.equal(p4.body(), '');

		// Invalid suffix bytes=-0 -> 416
		const p5 = createMockPair({ headers: { range: 'bytes=-0' } });
		await p5.res.send_file(txt);
		assert.equal(p5.resImpl.statusCode, 416);
		assert.equal(p5.res.headers.get('content-range'), 'bytes */11');

		// Multi-range falls back to 200 full response
		const p6 = createMockPair({ headers: { range: 'bytes=0-1, 4-5' } });
		await p6.res.send_file(txt);
		assert.equal(p6.resImpl.statusCode, 200);
		assert.equal(p6.body(), 'hello world');

		// accept_ranges: false ignores Range header
		const p7 = createMockPair({ headers: { range: 'bytes=0-4' } });
		await p7.res.send_file(txt, { accept_ranges: false });
		assert.equal(p7.resImpl.statusCode, 200);
		assert.equal(p7.res.headers.has('accept-ranges'), false);
		assert.equal(p7.body(), 'hello world');
	});
});

function rawKeepAliveSequence(port, requests) {
	return new Promise((resolve, reject) => {
		const socket = net.connect({ host: '127.0.0.1', port });
		const responses = [];
		let buf = Buffer.alloc(0);
		let idx = 0;

		const parseNext = () => {
			while (idx < requests.length) {
				const headerEnd = buf.indexOf('\r\n\r\n');
				if (headerEnd === -1) return;
				const headStr = buf.subarray(0, headerEnd).toString('utf8');
				const lines = headStr.split('\r\n');
				const [, statusCode] = lines[0].match(/^HTTP\/1\.1 (\d{3})/) || [];
				const headers = {};
				for (let i = 1; i < lines.length; i++) {
					const sep = lines[i].indexOf(':');
					if (sep !== -1) {
						headers[lines[i].slice(0, sep).trim().toLowerCase()] = lines[i].slice(sep + 1).trim();
					}
				}
				const reqSpec = requests[idx];
				const expectedBodyLen = reqSpec.head ? 0 : Number(headers['content-length'] || 0);
				const totalLen = headerEnd + 4 + expectedBodyLen;
				if (buf.length < totalLen) return;

				const body = buf.subarray(headerEnd + 4, totalLen).toString('utf8');
				buf = buf.subarray(totalLen);
				responses.push({ status: Number(statusCode), headers, body });
				idx++;
				if (idx < requests.length) {
					socket.write(requests[idx].raw);
				} else {
					socket.end();
					resolve(responses);
					return;
				}
			}
		};

		socket.on('error', reject);
		socket.on('data', chunk => {
			buf = Buffer.concat([buf, chunk]);
			parseNext();
		});
		socket.on('close', () => {
			if (responses.length < requests.length) {
				reject(new Error(`Socket closed early after ${responses.length}/${requests.length} responses`));
			}
		});
		socket.on('connect', () => {
			socket.write(requests[0].raw);
		});
	});
}

test('send_file 416 keep-alive and HEAD + Range 206 work over custom HTTP/1.1 server', async () => {
	await withTempDir(async dir => {
		const content = 'hello world';
		await fs.promises.writeFile(path.join(dir, 'sample.txt'), content);

		const server = new nodehttp.Server({ port: 0, address: '127.0.0.1', native: false });
		const url = await new Promise(resolve => server.once('bound', resolve));
		const port = Number(url.port);
		server.use('/', nhwrap.static(dir));

		try {
			// 416 on keep-alive connection followed by 200 on the same socket
			const res416 = await rawKeepAliveSequence(port, [
				{
					raw: 'GET /sample.txt HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes=50-60\r\nConnection: keep-alive\r\n\r\n',
				},
				{
					raw: 'GET /sample.txt HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n',
				},
			]);

			assert.equal(res416[0].status, 416);
			assert.equal(res416[0].headers['content-range'], `bytes */${content.length}`);
			assert.equal(res416[0].headers['content-length'], '0');
			assert.equal(res416[0].body, '');

			assert.equal(res416[1].status, 200);
			assert.equal(res416[1].body, content);

			// HEAD + Range -> 206 with content-range, content-length: 4, and 0 body bytes on keep-alive socket
			const resHead = await rawKeepAliveSequence(port, [
				{
					head: true,
					raw: 'HEAD /sample.txt HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes=0-3\r\nConnection: keep-alive\r\n\r\n',
				},
				{
					raw: 'GET /sample.txt HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n',
				},
			]);

			assert.equal(resHead[0].status, 206);
			assert.equal(resHead[0].headers['content-range'], `bytes 0-3/${content.length}`);
			assert.equal(resHead[0].headers['content-length'], '4');
			assert.equal(resHead[0].body, '');

			assert.equal(resHead[1].status, 200);
			assert.equal(resHead[1].body, content);
		} finally {
			await server.close();
		}
	});
});

test('static blocks dotfiles in hidden parent directories like /.git/config', async () => {
	await withTempDir(async dir => {
		await fs.promises.mkdir(path.join(dir, '.git'), { recursive: true });
		await fs.promises.writeFile(path.join(dir, '.git', 'config'), '[core]\n');
		await fs.promises.mkdir(path.join(dir, '.env'), { recursive: true });
		await fs.promises.writeFile(path.join(dir, '.env', 'foo'), 'secret=1');

		const mwIgnore = nhwrap.static(dir, { dot_files: 'ignore' });
		let next1 = false;
		const r1 = createMockPair({ url: '/.git/config', route: { path: '/' } });
		await mwIgnore(r1.req, r1.res, () => { next1 = true; });
		assert.equal(next1, true);

		let next2 = false;
		const r2 = createMockPair({ url: '/.env/foo', route: { path: '/' } });
		await mwIgnore(r2.req, r2.res, () => { next2 = true; });
		assert.equal(next2, true);

		const mwAllow = nhwrap.static(dir, { dot_files: 'allow' });
		const r3 = createMockPair({ url: '/.git/config', route: { path: '/' } });
		await mwAllow(r3.req, r3.res, () => { throw new Error('unexpected next'); });
		assert.equal(r3.resImpl.statusCode, 200);
		assert.equal(r3.body(), '[core]\n');
	});
});

test('ReqURL preserves query-string slashes and handles malformed Host safely', () => {
	const p1 = createMockPair({ url: '//api///v1?u=https://a.com/x//y#frag//z' });
	assert.equal(p1.req.url.pathname, '/api/v1');
	assert.equal(p1.req.url.searchParams.get('u'), 'https://a.com/x//y');
	assert.equal(p1.req.url.hash, '#frag//z');

	const p2 = createMockPair({ url: '/?u=https://a.com' });
	assert.equal(p2.req.url.pathname, '/');
	assert.equal(p2.req.url.search, '?u=https://a.com');

	// Malformed Host must not throw; falls back to localhost
	const p3 = createMockPair({ url: '/ok?a=1' });
	p3.reqImpl.forwarded = { host: 'bad host:99999', ips: [], protocol: 'http', trust: false };
	assert.equal(p3.req.url.hostname, 'localhost');
	assert.equal(p3.req.url.pathname, '/ok');
	assert.equal(p3.req.url.search, '?a=1');
});

test('Headers and res.redirect reject CRLF and NUL injection', () => {
	const h = new Headers();
	assert.throws(() => h.set('X-Bad\r\nName', 'val'), TypeError);
	assert.throws(() => h.set('X-Bad\0Name', 'val'), TypeError);
	assert.throws(() => h.set('X-Good', 'val\r\nInjected: 1'), TypeError);
	assert.throws(() => h.set('X-Good', 'val\nInjected: 1'), TypeError);
	assert.throws(() => h.set('X-Good', 'val\0null'), TypeError);
	assert.throws(() => h.set('X-Good', ['ok', 'bad\r\nval']), TypeError);
	assert.throws(() => h.append('X-Good', 'bad\r\nval'), TypeError);
	assert.throws(() => h.append('X-Bad\nName', 'ok'), TypeError);

	const p1 = createMockPair();
	assert.throws(() => p1.res.redirect('/ok\r\nSet-Cookie: evil=1'), TypeError);
	assert.throws(() => p1.res.redirect('/ok\0'), TypeError);

	const p2 = createMockPair();
	p2.res.redirect(301, '/safe');
	assert.equal(p2.resImpl.statusCode, 301);
	assert.equal(p2.resImpl.headWrites[0].headers['location'], '/safe');
});

test('do_cache handles malformed If-Modified-Since, RFC 7232 If-None-Match, and Cache-Control no-cache', async () => {
	await withTempDir(async dir => {
		nhwrap.response.clear_file_cache();
		const txt = path.join(dir, 'doc.txt');
		await fs.promises.writeFile(txt, 'hello cache');

		const p0 = createMockPair();
		await p0.res.send_file(txt, { etag: true, last_modified: true });
		const etag = p0.res.headers.get('etag');
		const lastMod = p0.res.headers.get('last-modified');

		// Malformed If-Modified-Since must return 200, never 304
		const pBadIms = createMockPair({ headers: { 'if-modified-since': 'not-a-valid-date' } });
		await pBadIms.res.send_file(txt, { etag: true, last_modified: true });
		assert.equal(pBadIms.resImpl.statusCode, 200);
		assert.equal(pBadIms.body(), 'hello cache');

		// If-None-Match mismatch overrides matching If-Modified-Since (RFC 7232 3.3)
		const pInmMismatch = createMockPair({
			headers: { 'if-none-match': '"different-tag"', 'if-modified-since': lastMod },
		});
		await pInmMismatch.res.send_file(txt, { etag: true, last_modified: true });
		assert.equal(pInmMismatch.resImpl.statusCode, 200);
		assert.equal(pInmMismatch.body(), 'hello cache');

		// If-None-Match supports weak ETag, comma-separated list, and wildcard
		const pWeak = createMockPair({ headers: { 'if-none-match': '"other", W/' + etag } });
		await pWeak.res.send_file(txt, { etag: true, last_modified: true });
		assert.equal(pWeak.resImpl.statusCode, 304);

		const pStar = createMockPair({ headers: { 'if-none-match': '*' } });
		await pStar.res.send_file(txt, { etag: true, last_modified: true });
		assert.equal(pStar.resImpl.statusCode, 304);

		// Multi-directive Cache-Control with no-cache bypasses 304
		const pNoCache = createMockPair({
			headers: { 'if-none-match': etag, 'cache-control': 'max-age=0, no-cache' },
		});
		await pNoCache.res.send_file(txt, { etag: true, last_modified: true });
		assert.equal(pNoCache.resImpl.statusCode, 200);
	});
});

test('HEAD static file returns 0 body bytes and skips readFile', async () => {
	await withTempDir(async dir => {
		nhwrap.response.clear_file_cache();
		const txt = path.join(dir, 'head.txt');
		const content = 'hello head body ' + 'x'.repeat(2048);
		await fs.promises.writeFile(txt, content);

		const origReadFile = fs.promises.readFile;
		let readCount = 0;
		fs.promises.readFile = async (...args) => {
			readCount++;
			return origReadFile.apply(fs.promises, args);
		};

		try {
			const p = createMockPair({ method: 'HEAD', headers: { 'accept-encoding': 'gzip' } });
			await p.res.send_file(txt);
			assert.equal(p.resImpl.statusCode, 200);
			assert.equal(p.res.headers.get('content-length'), String(Buffer.byteLength(content)));
			assert.equal(p.rawBody().length, 0);
			assert.equal(readCount, 0);
		} finally {
			fs.promises.readFile = origReadFile;
		}
	});
});

test('html.redirect escapes XSS payloads', () => {
	const { res } = createMockPair();
	const base = res.execute_base({}, path.join(__dirname, 'test.php'));
	const out = base.html.redirect("https://example.com/'><script>alert(1)</script>");
	assert.equal(out.includes('<script>'), false);
	assert.equal(
		out,
		"<meta http-equiv='refresh' content='0;url=https://example.com/&#39;&gt;&lt;script&gt;alert(1)&lt;/script&gt;' />"
	);
});

test('file_cache serves cached file/compressed buffers and invalidates on edit', async () => {
	await withTempDir(async dir => {
		nhwrap.response.clear_file_cache();
		const htmlPath = path.join(dir, 'cached.html');
		const v1 = '<html><body>' + 'cached payload '.repeat(120) + '</body></html>';
		await fs.promises.writeFile(htmlPath, v1);

		const origReadFile = fs.promises.readFile;
		let readCount = 0;
		fs.promises.readFile = async (target, ...args) => {
			if (String(target) === htmlPath) readCount++;
			return origReadFile.call(fs.promises, target, ...args);
		};

		try {
			const p1 = createMockPair({ headers: { 'accept-encoding': 'gzip' } });
			await p1.res.send_file(htmlPath);
			assert.equal(p1.resImpl.statusCode, 200);
			assert.equal(zlib.gunzipSync(p1.rawBody()).toString('utf8'), v1);
			assert.equal(readCount, 1);

			// Second request hits file_cache with zero disk read
			const p2 = createMockPair({ headers: { 'accept-encoding': 'gzip' } });
			await p2.res.send_file(htmlPath);
			assert.equal(p2.resImpl.statusCode, 200);
			assert.equal(zlib.gunzipSync(p2.rawBody()).toString('utf8'), v1);
			assert.equal(readCount, 1);

			// Edit file (different size/mtime) -> invalidates cache and re-reads
			const v2 = '<html><body>' + 'updated payload '.repeat(140) + '</body></html>';
			await fs.promises.writeFile(htmlPath, v2);
			const p3 = createMockPair({ headers: { 'accept-encoding': 'gzip' } });
			await p3.res.send_file(htmlPath);
			assert.equal(p3.resImpl.statusCode, 200);
			assert.equal(zlib.gunzipSync(p3.rawBody()).toString('utf8'), v2);
			assert.equal(readCount, 2);
		} finally {
			fs.promises.readFile = origReadFile;
			nhwrap.response.clear_file_cache();
		}
	});
});

test('listing skips dangling symlinks instead of failing the directory', async () => {
	await withTempDir(async dir => {
		await fs.promises.writeFile(path.join(dir, 'good.txt'), 'ok');
		await fs.promises.symlink(path.join(dir, 'nonexistent-target'), path.join(dir, 'broken-link'));

		const mw = nhwrap.listing(dir);
		const r = createMockPair({ url: '/files/', route: { path: '/files' } });
		await mw(r.req, r.res, () => { throw new Error('unexpected next'); });
		assert.equal(r.resImpl.statusCode, 200);
		assert.match(r.body(), /good\.txt/);
		assert.equal(r.body().includes('broken-link'), false);
	});
});

test('lazy HTTPNodehttpRequest and HTTPNodehttpResponse avoid Headers allocation on json fast path', () => {
	const { req, res, resImpl, body } = createMockPair({ url: '/json' });
	assert.equal(req._headers, null);
	assert.equal(req._cookies, null);
	assert.equal(req._url, null);
	assert.equal(req._time, null);
	assert.equal(res._headers, null);

	res.json({ ok: true });
	assert.equal(res._headers, null);
	assert.equal(resImpl.headWrites[0].headers['content-type'], 'application/json');
	assert.equal(body(), '{"ok":true}');
});
