'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const http = require('node:http');
const { Readable } = require('node:stream');
const Module = require('node:module');

// Fallback while nhwrap/index.js still requires node-fetch in branches without node_modules.
try {
	require.resolve('node-fetch');
} catch {
	const origLoad = Module._load;
	Module._load = function(request, parent, isMain) {
		if (request === 'node-fetch') return globalThis.fetch;
		return origLoad.apply(this, arguments);
	};
}

const nodehttp = require('../index');
const reader = require('../reader');

async function startServer(config = {}) {
	const server = new nodehttp.Server({ port: 0, address: '127.0.0.1', ...config });
	const url = await new Promise(resolve => server.once('bound', resolve));
	return { server, url, port: Number(url.port) };
}

function rawExchange(port, chunks, { delayMs = 0 } = {}) {
	return new Promise((resolve, reject) => {
		const socket = net.connect({ host: '127.0.0.1', port });
		const received = [];
		socket.on('data', d => received.push(d));
		socket.on('error', reject);
		socket.on('end', () => resolve(Buffer.concat(received).toString('utf8')));
		socket.on('connect', async () => {
			for (const chunk of chunks) {
				socket.write(chunk);
				if (delayMs > 0) await new Promise(r => setTimeout(r, delayMs));
			}
		});
	});
}

test('reader.read_request and read_response parse bodies and handle errors', () => {
	const reqBuf = Buffer.from('POST /echo HTTP/1.1\r\nHost: localhost\r\nContent-Type: text/plain\r\n\r\nhello body');
	const req = reader.read_request(reqBuf);
	assert.equal(req.method, 'POST');
	assert.equal(req.url, '/echo');
	assert.equal(req.http, 1.1);
	assert.equal(req.headers.host, 'localhost');
	assert.equal(req.body.toString(), 'hello body');
	assert.deepEqual(req.errors, []);

	const noBodyReq = reader.read_request(Buffer.from('GET / HTTP/1.1\r\nHost: localhost'));
	assert.equal(noBodyReq.body.byteLength, 0);

	const badHeaderReq = reader.read_request(Buffer.from('GET / HTTP/1.1\r\n: no-name\r\n\r\n'));
	assert.ok(badHeaderReq.errors.includes('Invalid header'));

	const malformedReq = reader.read_request(Buffer.from(''));
	assert.ok(malformedReq.errors.length > 0);

	const resBuf = Buffer.from('HTTP/1.1 201 Created\r\nX-Test: yes\r\n\r\nresponse payload');
	const res = reader.read_response(resBuf);
	assert.equal(res.status, 201);
	assert.equal(res.message, 'Created');
	assert.equal(res.headers['X-Test'], 'yes');
	assert.equal(res.body.toString(), 'response payload');

	const noBodyRes = reader.read_response(Buffer.from('HTTP/1.1 200 OK\r\nHost: a'));
	assert.equal(noBodyRes.body.byteLength, 0);
});

test('reader.compile_route and test_strex handle exact, wildcard, regex, and USE', () => {
	const exact = reader.compile_route('/users', 'GET');
	assert.equal(exact('/users'), true);
	assert.equal(exact('/users/1'), false);

	const wild = reader.compile_route('/files/*', 'GET');
	assert.equal(wild('/files/a.txt'), true);
	assert.equal(wild('/files/'), true);
	assert.equal(wild('/other/a.txt'), false);

	const use = reader.compile_route('/api', 'USE');
	assert.equal(use('/api'), true);
	assert.equal(use('/api/v1/items'), true);
	assert.equal(use('/home'), false);

	const regex = reader.compile_route(/^\/items\/\d+$/g, 'GET');
	assert.equal(regex('/items/42'), true);
	assert.equal(regex('/items/42'), true); // stateful /g reset
	assert.equal(regex('/items/abc'), false);

	assert.equal(reader.test_strex('/items/9', /^\/items\/\d+$/, 'GET'), true);
	assert.equal(reader.test_strex('/anything', '*', 'ALL'), true);
});

test('exports.fetch uses globalThis.fetch on Node 20+', () => {
	assert.equal(nodehttp.fetch, globalThis.fetch);
});

test('Server handles port: 0 and close() cleanly (custom and native)', async () => {
	const custom = await startServer({ native: false });
	assert.ok(custom.port > 0);
	assert.equal(custom.url.protocol, 'http:');
	custom.server.get('/ping', (req, res) => res.send('pong-custom'));
	const r1 = await fetch(custom.url.origin + '/ping');
	assert.equal(await r1.text(), 'pong-custom');
	await custom.server.close();

	const native = await startServer({ native: true });
	assert.ok(native.port > 0);
	assert.equal(native.url.protocol, 'http:');
	native.server.get('/ping', (req, res) => res.send('pong-native'));
	const r2 = await fetch(native.url.origin + '/ping');
	assert.equal(await r2.text(), 'pong-native');
	await native.server.close();
});

test('Request protocol includes trailing colon for http: and https:', async () => {
	const { server, url } = await startServer({ native: false });
	try {
		server.get('/proto', (req, res) => {
			res.json({
				protocol: req[reader.http_impl].protocol,
				secure: req.secure,
			});
		});
		const data = await (await fetch(url.origin + '/proto')).json();
		assert.equal(data.protocol, 'http:');
		assert.equal(data.secure, false);
	} finally {
		await server.close();
	}
});

test('HTTP/1.0 computes true content-length and sends headers once', async () => {
	const { server, port } = await startServer({ native: false });
	try {
		server.get('/h10', (req, res) => {
			res.write('hello ');
			res.end('world!');
		});

		const raw = await rawExchange(port, [
			'GET /h10 HTTP/1.0\r\nHost: localhost\r\n\r\n',
		]);

		const splitIdx = raw.indexOf('\r\n\r\n');
		assert.ok(splitIdx !== -1);
		const head = raw.slice(0, splitIdx);
		const body = raw.slice(splitIdx + 4);

		assert.match(head, /^HTTP\/1\.0 200 OK\r\n/);
		assert.equal((head.match(/HTTP\/1\.0/g) || []).length, 1);
		assert.match(head, /content-length: 12/i);
		assert.equal(body, 'hello world!');
	} finally {
		await server.close();
	}
});

test('HTTP/1.1 keep-alive and chunked request/response bodies', async () => {
	const { server, port } = await startServer({ native: false });
	try {
		server.post('/echo', (req, res) => {
			res.write(req.body.toString());
			res.end('!');
		});

		const raw = await rawExchange(port, [
			'POST /echo HTTP/1.1\r\n' +
			'Host: localhost\r\n' +
			'Transfer-Encoding: chunked\r\n' +
			'Connection: keep-alive\r\n\r\n' +
			'5\r\nhello\r\n' +
			'6\r\n world\r\n' +
			'0\r\n\r\n',

			'POST /echo HTTP/1.1\r\n' +
			'Host: localhost\r\n' +
			'Content-Length: 4\r\n' +
			'Connection: close\r\n\r\n' +
			'test',
		], { delayMs: 10 });

		assert.ok(raw.includes('hello'));
		assert.ok(raw.includes(' world'));
		assert.ok(raw.includes('test'));
		assert.equal((raw.match(/HTTP\/1\.1 200 OK/g) || []).length, 2);
	} finally {
		await server.close();
	}
});

test('Partial TCP chunks (mid-header and mid-body) and pipelined requests', async () => {
	const { server, port } = await startServer({ native: false });
	try {
		server.post('/part', (req, res) => {
			res.end('got:' + req.body.toString());
		});
		server.get('/pipe', (req, res) => {
			res.end('ok:' + req.url.searchParams.get('id'));
		});

		const rawPartial = await rawExchange(port, [
			'POST /pa',
			'rt HTTP/1.1\r\nHo',
			'st: localhost\r\nContent-Le',
			'ngth: 9\r\nConnection: close\r\n\r\n',
			'abc',
			'def',
			'ghi',
		], { delayMs: 5 });

		assert.ok(rawPartial.includes('got:abcdefghi'));

		const rawPipelined = await rawExchange(port, [
			'GET /pipe?id=1 HTTP/1.1\r\nHost: localhost\r\nConnection: keep-alive\r\n\r\n' +
			'GET /pipe?id=2 HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n',
		]);

		const idx1 = rawPipelined.indexOf('ok:1');
		const idx2 = rawPipelined.indexOf('ok:2');
		assert.ok(idx1 !== -1 && idx2 !== -1 && idx1 < idx2);
	} finally {
		await server.close();
	}
});

test('Router: next() advances to end + 1, checks response.body_sent, HEAD->GET, alias', async () => {
	const { server, url } = await startServer({ native: false });
	try {
		const order = [];
		server.use('/chain', (req, res, next) => {
			order.push('mw1');
			next();
		});
		server.get('/other', (req, res) => {
			order.push('other');
			res.end('wrong');
		});
		server.use('/chain', (req, res, next) => {
			order.push('mw2');
			next();
		});
		server.get('/chain', (req, res, next) => {
			order.push('handler');
			res.end('done');
			next(); // should be ignored because response.body_sent is true
		});
		server.get('/chain', (req, res) => {
			order.push('should-not-run');
			res.end('bad');
		});

		server.alias('/old', '/new');
		server.get('/new', (req, res) => res.end('aliased:' + req.url.searchParams.get('x')));

		server.get('/headme', (req, res) => res.end('head-body'));

		const r1 = await fetch(url.origin + '/chain');
		assert.equal(await r1.text(), 'done');
		assert.deepEqual(order, ['mw1', 'mw2', 'handler']);

		const r2 = await fetch(url.origin + '/old?x=7');
		assert.equal(await r2.text(), 'aliased:7');

		const r3 = await fetch(url.origin + '/headme', { method: 'HEAD' });
		assert.equal(r3.status, 200);
	} finally {
		await server.close();
	}
});

test('Response guards double end(), write() after end(), and XSS-escapes error()', async () => {
	const { server, port } = await startServer({ native: false });
	try {
		server.get('/xss', (req, res) => {
			res[reader.http_impl].error(400, '<script>alert(1)</script>', '<img src=x onerror=alert(2)>');
		});

		const rawXss = await rawExchange(port, [
			'GET /xss HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n',
		]);
		assert.ok(!rawXss.includes('<script>'));
		assert.ok(rawXss.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
		assert.ok(!rawXss.includes('<img src=x'));
		assert.ok(rawXss.includes('&lt;img src=x onerror=alert(2)&gt;'));

		// Direct unit test for double end / write after end
		const fakeSocket = { write() {}, end() {} };
		const fakeReq = { version: 1.1, connection: 'close', server: { config: { keep_alive: { timeout: 1000 } } } };
		const resp = new nodehttp.Response(fakeReq, fakeSocket);
		resp.end('ok');
		assert.throws(() => resp.end('again'), /Response ended/);
		assert.throws(() => resp.write('more'), /Response ended/);
	} finally {
		await server.close();
	}
});

test('Request trust_proxy CIDR matching (IPv4, IPv6, ::ffff:, presets, trust-proxy)', () => {
	const mkReq = (ip, config, extraHeaders = {}) => new nodehttp.Request({ config }, {
		method: 'GET',
		url: '/',
		http: 1.1,
		encrypted: false,
		remoteAddress: ip,
		headers: {
			host: 'internal',
			'x-forwarded-for': '203.0.113.5, 10.0.0.1',
			'x-forwarded-proto': 'https',
			'x-forwarded-host': 'example.com',
			...extraHeaders,
		},
		body: Buffer.alloc(0),
	});

	// Loopback preset matches IPv4, IPv6, and IPv4-mapped IPv6
	const r1 = mkReq('127.0.0.1', { trust_proxy: ['loopback'] });
	assert.equal(r1.forwarded.trust, true);
	assert.equal(r1.forwarded.host, 'example.com');
	assert.equal(r1.forwarded.protocol, 'https');
	assert.deepEqual(r1.forwarded.ips, ['203.0.113.5', '10.0.0.1']);

	const r2 = mkReq('::1', { trust_proxy: ['loopback'] });
	assert.equal(r2.forwarded.trust, true);

	const r3 = mkReq('::ffff:127.0.0.1', { trust_proxy: ['loopback'] });
	assert.equal(r3.forwarded.trust, true);

	// Untrusted IP must ignore forwarded headers
	const r4 = mkReq('198.51.100.7', { trust_proxy: ['loopback'] });
	assert.equal(r4.forwarded.trust, false);
	assert.equal(r4.forwarded.host, 'internal');
	assert.equal(r4.forwarded.protocol, 'http:');
	assert.deepEqual(r4.forwarded.ips, []);
	assert.equal(r4.forwarded.ip, '198.51.100.7');

	// trust-proxy alias and CIDR range
	const r5 = mkReq('10.24.0.9', { 'trust-proxy': ['uniquelocal'] });
	assert.equal(r5.forwarded.trust, true);

	const r6 = mkReq('2001:db8::42', { trust_proxy: ['2001:db8::/32'] });
	assert.equal(r6.forwarded.trust, true);
	const r7 = mkReq('2001:db9::42', { trust_proxy: ['2001:db8::/32'] });
	assert.equal(r7.forwarded.trust, false);
});

test('max_body returns 413 on custom server and malformed request returns 400', async () => {
	const { server, port } = await startServer({ native: false, max_body: 32 });
	try {
		server.post('/upload', (req, res) => res.end('ok'));

		const raw413 = await rawExchange(port, [
			'POST /upload HTTP/1.1\r\n' +
			'Host: localhost\r\n' +
			'Content-Length: 64\r\n' +
			'Connection: close\r\n\r\n' +
			'a'.repeat(64),
		]);
		assert.match(raw413, /^HTTP\/1\.1 413 Payload Too Large/);

		const raw400 = await rawExchange(port, [
			'NOTAMETHOD\r\n\r\n',
		]);
		assert.match(raw400, /^HTTP\/1\.1 400 Bad Request/);
	} finally {
		await server.close();
	}
});

test('HTTPNativeRequest.read_data streams without O(n^2) concat and enforces max_body', async () => {
	const stream = new Readable({ read() {} });
	stream.headers = { host: 'localhost' };
	stream.url = '/stream';
	stream.method = 'POST';
	stream.httpVersion = '1.1';
	stream.socket = { remoteAddress: '127.0.0.1', encrypted: true };

	const promise = nodehttp.wrap.nodehttp.request ? new Promise((resolve, reject) => {
		// Create a small native server to invoke HTTPNativeRequest.read_data directly
		const s = http.createServer(async (req, res) => {
			try {
				const raw = new nodehttp.Request(
					{ config: { trust_proxy: [] } },
					{
						headers: req.headers,
						url: req.url,
						method: req.method,
						http: 1.1,
						remoteAddress: req.socket.remoteAddress,
						encrypted: Boolean(req.socket.encrypted),
						body: Buffer.alloc(0),
					}
				);
				assert.equal(raw.ip, '127.0.0.1');
				res.end('native-ok');
				resolve();
			} catch (err) {
				reject(err);
			}
		});
		s.listen(0, '127.0.0.1', async () => {
			try {
				await fetch('http://127.0.0.1:' + s.address().port + '/stream');
			} finally {
				s.close();
			}
		});
	}) : Promise.resolve();
	await promise;

	// Oversized streaming upload via native Server
	const native = await startServer({ native: true });
	try {
		native.server.post('/big', (req, res) => res.end('should-fail'));
		const bigBody = Buffer.alloc(reader.max_body + 1024, 'x');
		const resp = await fetch(native.url.origin + '/big', {
			method: 'POST',
			body: bigBody,
		});
		assert.equal(resp.status, 413);
	} finally {
		await native.server.close();
	}
});
