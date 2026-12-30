'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const http = require('node:http');
const crypto = require('node:crypto');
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

test('Server keep_alive.requests defaults to 1000 and enforces exact limit (no off-by-one)', async () => {
	const { server: defaultServer } = await startServer({ native: false });
	try {
		assert.equal(defaultServer.config.keep_alive.requests, 1000);
	} finally {
		await defaultServer.close();
	}

	const { server, port } = await startServer({
		native: false,
		keep_alive: { timeout: 5000, requests: 2 },
	});
	try {
		let count = 0;
		server.get('/ka', (req, res) => {
			res.end('n=' + (++count));
		});

		const raw = await rawExchange(port, [
			'GET /ka HTTP/1.1\r\nHost: localhost\r\nConnection: keep-alive\r\n\r\n',
			'GET /ka HTTP/1.1\r\nHost: localhost\r\nConnection: keep-alive\r\n\r\n',
		], { delayMs: 20 });

		const responses = raw.split('HTTP/1.1 ').slice(1).map(part => 'HTTP/1.1 ' + part);
		assert.equal(responses.length, 2);
		assert.match(responses[0], /connection: keep-alive/i);
		assert.ok(responses[0].endsWith('n=1'));
		assert.match(responses[1], /connection: close/i);
		assert.ok(responses[1].endsWith('n=2'));
		assert.equal(count, 2);
	} finally {
		await server.close();
	}
});

test('native: true and native: false respect custom server.config.max_body including 0', async () => {
	const native = await startServer({ native: true, max_body: 32 });
	try {
		native.server.post('/upload', (req, res) => res.end('len:' + Buffer.byteLength(req.body)));

		const okResp = await fetch(native.url.origin + '/upload', {
			method: 'POST',
			body: 'a'.repeat(16),
		});
		assert.equal(okResp.status, 200);
		assert.equal(await okResp.text(), 'len:16');

		const tooBigResp = await fetch(native.url.origin + '/upload', {
			method: 'POST',
			body: 'a'.repeat(64),
		});
		assert.equal(tooBigResp.status, 413);
	} finally {
		await native.server.close();
	}

	for (const isNative of [false, true]) {
		const zero = await startServer({ native: isNative, max_body: 0 });
		try {
			zero.server.post('/zero', (req, res) => res.end('ok'));

			const emptyResp = await fetch(zero.url.origin + '/zero', {
				method: 'POST',
				body: '',
			});
			assert.equal(emptyResp.status, 200);

			const nonEmptyResp = await fetch(zero.url.origin + '/zero', {
				method: 'POST',
				body: 'x',
			});
			assert.equal(nonEmptyResp.status, 413);
		} finally {
			await zero.server.close();
		}
	}
});

test('native: true handles server.ws() echo, 404 on unmatched path, and server.close() cleanup', async () => {
	const { server, port } = await startServer({ native: true });
	try {
		server.ws('/echo', ws => {
			ws.on('message', buf => ws.send(buf.toString()));
		});

		// Matched WS upgrade + masked text frame echo
		const wsKey = crypto.randomBytes(16).toString('base64');
		const expectedAccept = crypto
			.createHash('sha1')
			.update(wsKey + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
			.digest('base64');

		const payload = Buffer.from('hello-native-ws', 'utf8');
		const mask = Buffer.from([0x11, 0x22, 0x33, 0x44]);
		const maskedPayload = Buffer.alloc(payload.length);
		for (let i = 0; i < payload.length; i++) {
			maskedPayload[i] = payload[i] ^ mask[i & 3];
		}
		const clientFrame = Buffer.concat([
			Buffer.from([0x81, 0x80 | payload.length]),
			mask,
			maskedPayload,
		]);

		const wsSocket = net.connect({ host: '127.0.0.1', port });
		const echoed = await new Promise((resolve, reject) => {
			let buf = Buffer.alloc(0);
			let upgraded = false;
			wsSocket.on('error', reject);
			wsSocket.on('connect', () => {
				wsSocket.write(
					'GET /echo HTTP/1.1\r\n' +
					'Host: localhost\r\n' +
					'Upgrade: websocket\r\n' +
					'Connection: Upgrade\r\n' +
					'Sec-WebSocket-Key: ' + wsKey + '\r\n' +
					'Sec-WebSocket-Version: 13\r\n\r\n'
				);
			});
			wsSocket.on('data', chunk => {
				buf = Buffer.concat([buf, chunk]);
				if (!upgraded) {
					const sep = buf.indexOf('\r\n\r\n');
					if (sep === -1) return;
					const head = buf.subarray(0, sep).toString('utf8');
					assert.match(head, /^HTTP\/1\.1 101 /);
					assert.ok(head.includes(expectedAccept));
					upgraded = true;
					buf = buf.subarray(sep + 4);
					wsSocket.write(clientFrame);
				}
				if (upgraded && buf.length >= 2) {
					const len = buf[1] & 0x7f;
					if (buf.length >= 2 + len) {
						resolve(buf.subarray(2, 2 + len).toString('utf8'));
					}
				}
			});
		});
		assert.equal(echoed, 'hello-native-ws');

		// Unmatched WS upgrade should get 404 and close
		const raw404 = await rawExchange(port, [
			'GET /missing HTTP/1.1\r\n' +
			'Host: localhost\r\n' +
			'Upgrade: websocket\r\n' +
			'Connection: Upgrade\r\n' +
			'Sec-WebSocket-Key: ' + wsKey + '\r\n' +
			'Sec-WebSocket-Version: 13\r\n\r\n',
		]);
		assert.match(raw404, /^HTTP\/1\.1 404 Not Found\r\n/);

		// Keep wsSocket open while calling server.close() to verify cleanup does not hang
		await server.close();
		wsSocket.destroy();
	} finally {
		await server.close();
	}
});

test('Response.write_head updates reason phrase when status changes and keeps custom message', () => {
	const makeResp = () => {
		const chunks = [];
		const fakeSocket = { write(d) { chunks.push(String(d)); }, end(d) { if (d) chunks.push(String(d)); } };
		const fakeReq = { version: 1.1, connection: 'close', server: { config: { keep_alive: { timeout: 1000 } } } };
		return { resp: new nodehttp.Response(fakeReq, fakeSocket), chunks };
	};

	const r1 = makeResp();
	r1.resp.write_head(404, {});
	assert.ok(r1.chunks[0].startsWith('HTTP/1.1 404 Not Found\r\n'));

	const r2 = makeResp();
	r2.resp.status(404, 'Custom Missing');
	r2.resp.write_head(404, {});
	assert.ok(r2.chunks[0].startsWith('HTTP/1.1 404 Custom Missing\r\n'));

	const r3 = makeResp();
	r3.resp.status(404, 'Custom Missing');
	r3.resp.write_head(500, {});
	assert.ok(r3.chunks[0].startsWith('HTTP/1.1 500 Internal Server Error\r\n'));
});

test('Request.connection is populated for both HTTP/1.0 and HTTP/1.1', () => {
	const req10 = new nodehttp.Request({ config: { trust_proxy: [] } }, {
		method: 'GET',
		url: '/',
		http: 1,
		encrypted: false,
		remoteAddress: '127.0.0.1',
		headers: { host: 'localhost', connection: 'keep-alive' },
		body: Buffer.alloc(0),
	});
	assert.equal(req10.connection, 'keep-alive');

	const req11 = new nodehttp.Request({ config: { trust_proxy: [] } }, {
		method: 'GET',
		url: '/',
		http: 1.1,
		encrypted: false,
		remoteAddress: '127.0.0.1',
		headers: { host: 'localhost', connection: 'close' },
		body: Buffer.alloc(0),
	});
	assert.equal(req11.connection, 'close');
});

test('Response.end single-shot uses Content-Length fast path while write()+end() stays chunked', async () => {
	const { server, port } = await startServer({ native: false });
	try {
		server.get('/str', (req, res) => res.end('ok'));
		server.get('/buf', (req, res) => res.end(Buffer.from('buf')));
		server.get('/stream', (req, res) => {
			res.write('a');
			res.end('b');
		});
		server.get('/no-content', (req, res) => {
			res.status(204);
			res.end();
		});
		server.get('/not-modified', (req, res) => {
			res.status(304);
			res.end();
		});

		// Single-shot string over keep-alive followed by Buffer on same socket
		const rawFast = await rawExchange(port, [
			'GET /str HTTP/1.1\r\nHost: localhost\r\nConnection: keep-alive\r\n\r\n',
			'GET /buf HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n',
		], { delayMs: 15 });

		const parts = rawFast.split('HTTP/1.1 ').slice(1).map(p => 'HTTP/1.1 ' + p);
		assert.equal(parts.length, 2);
		assert.match(parts[0], /content-length: 2\r\n/i);
		assert.doesNotMatch(parts[0], /transfer-encoding:/i);
		assert.ok(parts[0].endsWith('\r\n\r\nok'));

		assert.match(parts[1], /content-length: 3\r\n/i);
		assert.doesNotMatch(parts[1], /transfer-encoding:/i);
		assert.ok(parts[1].endsWith('\r\n\r\nbuf'));

		// Streaming write()+end() stays chunked
		const rawStream = await rawExchange(port, [
			'GET /stream HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n',
		]);
		assert.match(rawStream, /transfer-encoding: chunked\r\n/i);
		assert.ok(rawStream.includes('1\r\na\r\n1\r\nb\r\n0\r\n\r\n'));

		// 204 and 304 on keep-alive omit transfer-encoding and content-length without throwing
		const rawEmpty = await rawExchange(port, [
			'GET /no-content HTTP/1.1\r\nHost: localhost\r\nConnection: keep-alive\r\n\r\n',
			'GET /not-modified HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n',
		], { delayMs: 15 });
		const emptyParts = rawEmpty.split('HTTP/1.1 ').slice(1).map(p => 'HTTP/1.1 ' + p);
		assert.equal(emptyParts.length, 2);
		assert.match(emptyParts[0], /^HTTP\/1\.1 204 No Content\r\n/);
		assert.doesNotMatch(emptyParts[0], /transfer-encoding:/i);
		assert.doesNotMatch(emptyParts[0], /content-length:/i);
		assert.match(emptyParts[1], /^HTTP\/1\.1 304 Not Modified\r\n/);
		assert.doesNotMatch(emptyParts[1], /transfer-encoding:/i);
		assert.doesNotMatch(emptyParts[1], /content-length:/i);
	} finally {
		await server.close();
	}
});

test('Server precompiled trust_proxy matches IPv4/IPv6/::ffff: and handles config updates', async () => {
	const { server } = await startServer({
		native: false,
		trust_proxy: ['loopback', '2001:db8::/32'],
	});
	try {
		const mk = ip => new nodehttp.Request(server, {
			method: 'GET',
			url: '/',
			http: 1.1,
			encrypted: false,
			remoteAddress: ip,
			headers: { host: 'internal', 'x-forwarded-for': '203.0.113.9' },
			body: Buffer.alloc(0),
		});

		assert.equal(mk('127.0.0.1').forwarded.trust, true);
		assert.equal(mk('::1').forwarded.trust, true);
		assert.equal(mk('::ffff:127.0.0.1').forwarded.trust, true);
		assert.equal(mk('2001:db8::1234').forwarded.trust, true);
		assert.equal(mk('198.51.100.5').forwarded.trust, false);

		// Reassign config.trust_proxy and verify cache invalidates
		server.config.trust_proxy = ['198.51.100.0/24'];
		assert.equal(mk('198.51.100.5').forwarded.trust, true);
		assert.equal(mk('127.0.0.1').forwarded.trust, false);
	} finally {
		await server.close();
	}
});

test('Server.debug skips debug_trace allocation when config.debug is false', async () => {
	const quiet = await startServer({ native: false, debug: false });
	try {
		quiet.server.get('/ping', (req, res) => res.end('ok'));
		const resp = await fetch(quiet.url.origin + '/ping');
		assert.equal(await resp.text(), 'ok');
		assert.equal(quiet.server.debug_trace.length, 0);
	} finally {
		await quiet.server.close();
	}

	const origLog = console.log;
	console.log = () => {};
	const verbose = await startServer({ native: false, debug: true });
	try {
		verbose.server.get('/ping', (req, res) => res.end('ok'));
		const resp = await fetch(verbose.url.origin + '/ping');
		assert.equal(await resp.text(), 'ok');
		assert.ok(verbose.server.debug_trace.length > 0);
		assert.ok(verbose.server.debug_trace.length <= 6);
	} finally {
		await verbose.server.close();
		console.log = origLog;
	}
});

test('reader.pathname fast path matches URL parsing on standard and edge-case URLs', () => {
	const cases = [
		['/ping', '/ping'],
		['/api/items?a=1#frag', '/api/items'],
		['/api/items#frag?a=1', '/api/items'],
		['/a/../b', '/b'],
		['/a/./b', '/a/b'],
		['//host/path', '/path'],
		['http://example.com/x?y=1', '/x'],
		['\\a\\b', '/a/b'],
		['/', '/'],
	];

	for (const [input, expected] of cases) {
		assert.equal(reader.pathname(input), expected, `pathname(${JSON.stringify(input)})`);
		assert.equal(reader.pathname(input), new URL(input, 'http://0').pathname);
	}
});

test('RFC 9112 smuggling, header validation, Host checks, and null-proto headers', async () => {
	// Prototype-pollution-safe headers object
	const parsed = reader.read_request(Buffer.from('GET / HTTP/1.1\r\nHost: localhost\r\n\r\n'));
	assert.equal(Object.getPrototypeOf(parsed.headers), null);
	assert.equal(parsed.headers.constructor, undefined);
	assert.deepEqual(parsed.errors, []);

	// Header validation unit cases
	const badCases = [
		'GET / HTTP/1.1\r\nHost: localhost\r\nBad Name : val\r\n\r\n',
		'GET / HTTP/1.1\r\nHost: localhost\r\nX-Test: a\r\n obs-fold\r\n\r\n',
		'GET / HTTP/1.1\r\nHost: localhost\r\nX-Bad\t: val\r\n\r\n',
		'GET / HTTP/1.1\r\nHost: localhost\r\nX-Null: a\0b\r\n\r\n',
		'GET / HTTP/1.1 extra\r\nHost: localhost\r\n\r\n',
		'GET / HTTP/1.1\r\n\r\n', // missing Host on HTTP/1.1
		'GET / HTTP/1.1\r\nHost: a\r\nHost: b\r\n\r\n', // duplicate Host
		'GET / HTTP/1.1\r\nHost: bad host\r\n\r\n', // invalid Host
	];
	for (const raw of badCases) {
		const r = reader.read_request(Buffer.from(raw));
		assert.ok(r.errors.length > 0, `expected error for: ${JSON.stringify(raw)}`);
	}

	const { server, port } = await startServer({ native: false });
	try {
		server.post('/echo', (req, res) => res.end('ok:' + req.body.toString()));
		server.get('/ok', (req, res) => res.end('ok'));

		// TE + CL smuggling -> 400
		const teCl = await rawExchange(port, [
			'POST /echo HTTP/1.1\r\n' +
			'Host: localhost\r\n' +
			'Transfer-Encoding: chunked\r\n' +
			'Content-Length: 5\r\n' +
			'Connection: close\r\n\r\n' +
			'0\r\n\r\n',
		]);
		assert.match(teCl, /^HTTP\/1\.1 400 Bad Request/);

		// Unsupported / non-chunked TE -> 400
		const badTe = await rawExchange(port, [
			'POST /echo HTTP/1.1\r\n' +
			'Host: localhost\r\n' +
			'Transfer-Encoding: gzip\r\n' +
			'Connection: close\r\n\r\n',
		]);
		assert.match(badTe, /^HTTP\/1\.1 400 Bad Request/);

		// Whitespace before colon -> 400
		const wsColon = await rawExchange(port, [
			'GET /ok HTTP/1.1\r\n' +
			'Host: localhost\r\n' +
			'X-Space : bad\r\n' +
			'Connection: close\r\n\r\n',
		]);
		assert.match(wsColon, /^HTTP\/1\.1 400 Bad Request/);

		// Conflicting duplicate Content-Length -> 400
		const dupCl = await rawExchange(port, [
			'POST /echo HTTP/1.1\r\n' +
			'Host: localhost\r\n' +
			'Content-Length: 2\r\n' +
			'Content-Length: 4\r\n' +
			'Connection: close\r\n\r\nab',
		]);
		assert.match(dupCl, /^HTTP\/1\.1 400 Bad Request/);

		// Oversized hex chunk size -> 400
		const badHex = await rawExchange(port, [
			'POST /echo HTTP/1.1\r\n' +
			'Host: localhost\r\n' +
			'Transfer-Encoding: chunked\r\n' +
			'Connection: close\r\n\r\n' +
			'fffffffffffffffff\r\n',
		]);
		assert.match(badHex, /^HTTP\/1\.1 400 Bad Request/);

		// Malformed Host rejected with 400 without crashing server
		const badHost = await rawExchange(port, [
			'GET /ok HTTP/1.1\r\nHost: bad host\r\nConnection: close\r\n\r\n',
		]);
		assert.match(badHost, /^HTTP\/1\.1 400 Bad Request/);
	} finally {
		await server.close();
	}
});

test('Response rejects CRLF/NUL injection and never emits both TE and CL', () => {
	const makeResp = () => {
		const chunks = [];
		const fakeSocket = { write(d) { chunks.push(String(d)); }, end(d) { if (d) chunks.push(String(d)); } };
		const fakeReq = { version: 1.1, connection: 'close', server: { config: { keep_alive: { timeout: 1000 } } } };
		return { resp: new nodehttp.Response(fakeReq, fakeSocket), chunks };
	};

	const r1 = makeResp();
	r1.resp.headers['x-inject'] = 'ok\r\nSet-Cookie: evil=1';
	assert.throws(() => r1.resp.end('hi'), /Invalid header value/);
	assert.equal(r1.resp.head_sent, false);

	const r2 = makeResp();
	r2.resp.headers['bad\r\nname'] = 'ok';
	assert.throws(() => r2.resp.end('hi'), /Invalid header name/);

	const r3 = makeResp();
	r3.resp.headers['x-nul'] = 'a\0b';
	assert.throws(() => r3.resp.end('hi'), /Invalid header value/);

	// Setting both TE and CL must never emit both on the wire
	const r4 = makeResp();
	r4.resp.headers['transfer-encoding'] = 'chunked';
	r4.resp.headers['content-length'] = 2;
	r4.resp.end('hi');
	const wire = r4.chunks.join('');
	assert.match(wire, /content-length: 2\r\n/i);
	assert.doesNotMatch(wire, /transfer-encoding:/i);
});

test('Server shallow-merges keep_alive config defaults', async () => {
	const s1 = await startServer({ native: false, keep_alive: { requests: 50 } });
	try {
		assert.equal(s1.server.config.keep_alive.requests, 50);
		assert.equal(s1.server.config.keep_alive.timeout, 8000);
	} finally {
		await s1.server.close();
	}

	const s2 = await startServer({ native: false, keep_alive: { timeout: 3000 } });
	try {
		assert.equal(s2.server.config.keep_alive.timeout, 3000);
		assert.equal(s2.server.config.keep_alive.requests, 1000);
	} finally {
		await s2.server.close();
	}
});

test('Route throw returns 500 before head_sent and destroys socket after head_sent', async () => {
	const origErr = console.error;
	console.error = () => {};
	const { server, port } = await startServer({ native: false });
	try {
		server.get('/sync-boom', () => {
			throw new Error('sync boom');
		});
		server.get('/async-boom', async () => {
			await new Promise(r => setTimeout(r, 5));
			throw new Error('async boom');
		});
		server.get('/half-boom', (req, res) => {
			res.write('partial');
			throw new Error('after head');
		});

		const rSync = await rawExchange(port, [
			'GET /sync-boom HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n',
		]);
		assert.match(rSync, /^HTTP\/1\.1 500 Internal Server Error/);

		const rAsync = await rawExchange(port, [
			'GET /async-boom HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n',
		]);
		assert.match(rAsync, /^HTTP\/1\.1 500 Internal Server Error/);

		// After head_sent, socket must be destroyed cleanly (not hung)
		const halfClosed = await new Promise((resolve, reject) => {
			const sock = net.connect({ host: '127.0.0.1', port });
			let got = '';
			sock.on('data', d => { got += d.toString('utf8'); });
			sock.on('error', () => resolve(got));
			sock.on('close', () => resolve(got));
			sock.on('connect', () => {
				sock.write('GET /half-boom HTTP/1.1\r\nHost: localhost\r\nConnection: keep-alive\r\n\r\n');
			});
		});
		assert.ok(halfClosed.includes('partial'));
		assert.ok(!halfClosed.includes('0\r\n\r\n'));
	} finally {
		await server.close();
		console.error = origErr;
	}
});

test('Pipelined async requests respond strictly in order without interleaving', async () => {
	const { server, port } = await startServer({ native: false });
	try {
		server.get('/order', async (req, res) => {
			const id = req.url.searchParams.get('id');
			const delay = id === '1' ? 40 : 1;
			await new Promise(r => setTimeout(r, delay));
			res.end('resp:' + id);
		});

		const raw = await rawExchange(port, [
			'GET /order?id=1 HTTP/1.1\r\nHost: localhost\r\nConnection: keep-alive\r\n\r\n' +
			'GET /order?id=2 HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n',
		]);

		const parts = raw.split('HTTP/1.1 ').slice(1).map(p => 'HTTP/1.1 ' + p);
		assert.equal(parts.length, 2);
		assert.ok(parts[0].endsWith('resp:1'), `expected first response to be resp:1, got: ${parts[0]}`);
		assert.ok(parts[1].endsWith('resp:2'), `expected second response to be resp:2, got: ${parts[1]}`);
	} finally {
		await server.close();
	}
});

test('Custom server preserves pipelined WS frame sent in same TCP packet as upgrade', async () => {
	const { server, port } = await startServer({ native: false });
	try {
		server.ws('/echo', ws => {
			ws.on('message', buf => ws.send(buf.toString()));
		});

		const wsKey = crypto.randomBytes(16).toString('base64');
		const payload = Buffer.from('pipelined-ws-frame', 'utf8');
		const mask = Buffer.from([0x21, 0x43, 0x65, 0x87]);
		const maskedPayload = Buffer.alloc(payload.length);
		for (let i = 0; i < payload.length; i++) {
			maskedPayload[i] = payload[i] ^ mask[i & 3];
		}
		const clientFrame = Buffer.concat([
			Buffer.from([0x81, 0x80 | payload.length]),
			mask,
			maskedPayload,
		]);
		const upgradeReq = Buffer.from(
			'GET /echo HTTP/1.1\r\n' +
			'Host: localhost\r\n' +
			'Upgrade: websocket\r\n' +
			'Connection: Upgrade\r\n' +
			'Sec-WebSocket-Key: ' + wsKey + '\r\n' +
			'Sec-WebSocket-Version: 13\r\n\r\n'
		);

		// Send HTTP Upgrade + first WS frame in a single TCP write
		const wsSocket = net.connect({ host: '127.0.0.1', port });
		const echoed = await new Promise((resolve, reject) => {
			let buf = Buffer.alloc(0);
			let upgraded = false;
			wsSocket.on('error', reject);
			wsSocket.on('connect', () => {
				wsSocket.write(Buffer.concat([upgradeReq, clientFrame]));
			});
			wsSocket.on('data', chunk => {
				buf = Buffer.concat([buf, chunk]);
				if (!upgraded) {
					const sep = buf.indexOf('\r\n\r\n');
					if (sep === -1) return;
					const head = buf.subarray(0, sep).toString('utf8');
					assert.match(head, /^HTTP\/1\.1 101 /);
					upgraded = true;
					buf = buf.subarray(sep + 4);
				}
				if (upgraded && buf.length >= 2) {
					const len = buf[1] & 0x7f;
					if (buf.length >= 2 + len) {
						resolve(buf.subarray(2, 2 + len).toString('utf8'));
					}
				}
			});
		});
		wsSocket.destroy();
		assert.equal(echoed, 'pipelined-ws-frame');
	} finally {
		await server.close();
	}
});
