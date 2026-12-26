'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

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
