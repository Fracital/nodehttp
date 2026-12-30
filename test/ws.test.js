'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { EventEmitter } = require('node:events');

const websocket = require('../lib/websocket');
const WebSocketFrame = websocket.frame;
const WebSocketServer = websocket.server;
const WebSocketClient = websocket.client;
const WebSocketConnection = websocket.connection;
const WebSocketRequest = websocket.request;
const W3CWebSocket = websocket.w3cwebsocket;
const BufferList = require('../lib/FastBufferList');
const isValidUTF8 = require('../lib/utf-8-validate');
const bufferUtil = require('../lib/bufferutil');

function makeFrame(opts) {
	const maskBytes = Buffer.alloc(4);
	const header = Buffer.alloc(10);
	const frame = new WebSocketFrame(maskBytes, header, {
		maxReceivedFrameSize: 0x200000,
	});
	frame.fin = opts.fin !== undefined ? opts.fin : true;
	frame.opcode = opts.opcode;
	frame.mask = Boolean(opts.mask);
	if (opts.closeStatus !== undefined) {
		frame.closeStatus = opts.closeStatus;
	}
	if (opts.payload !== undefined) {
		frame.binaryPayload = Buffer.isBuffer(opts.payload)
			? opts.payload
			: Buffer.from(opts.payload);
	}
	return frame;
}

function parseWire(wire, maxSize = 0x200000) {
	const bl = new BufferList();
	bl.write(wire);
	const frame = new WebSocketFrame(Buffer.alloc(4), Buffer.alloc(10), {
		maxReceivedFrameSize: maxSize,
	});
	const done = frame.addData(bl);
	return { done, frame, remaining: bl.length };
}

test('lib/websocket exports expected public API', () => {
	assert.equal(typeof websocket.server, 'function');
	assert.equal(typeof websocket.client, 'function');
	assert.equal(typeof websocket.router, 'function');
	assert.equal(typeof websocket.frame, 'function');
	assert.equal(typeof websocket.request, 'function');
	assert.equal(typeof websocket.connection, 'function');
	assert.equal(typeof websocket.w3cwebsocket, 'function');
	assert.equal(typeof websocket.deprecation, 'object');
	assert.equal(typeof websocket.version, 'string');
});

test('WebSocketFrame serializes and parses text frame (unmasked and masked)', () => {
	for (const mask of [false, true]) {
		const out = makeFrame({ opcode: 0x01, mask, payload: 'hello websocket' });
		const wire = out.toBuffer();
		const { done, frame, remaining } = parseWire(wire);

		assert.equal(done, true);
		assert.equal(remaining, 0);
		assert.equal(frame.fin, true);
		assert.equal(frame.opcode, 0x01);
		assert.equal(frame.mask, mask);
		assert.equal(frame.binaryPayload.toString('utf8'), 'hello websocket');
	}
});

test('WebSocketFrame serializes and parses binary frames across length encodings', () => {
	const sizes = [0, 125, 126, 1024, 65536];
	for (const size of sizes) {
		const payload = Buffer.alloc(size);
		for (let i = 0; i < size; i++) payload[i] = i & 0xff;

		const out = makeFrame({ opcode: 0x02, mask: true, payload });
		const wire = out.toBuffer();
		const { done, frame, remaining } = parseWire(wire);

		assert.equal(done, true, `size=${size}`);
		assert.equal(remaining, 0, `size=${size}`);
		assert.equal(frame.opcode, 0x02);
		assert.equal(frame.length, size);
		assert.deepEqual(frame.binaryPayload, payload);
	}
});

test('WebSocketFrame handles ping, pong, and close frames', () => {
	const pingWire = makeFrame({ opcode: 0x09, payload: 'ping-data' }).toBuffer();
	const pingRes = parseWire(pingWire);
	assert.equal(pingRes.done, true);
	assert.equal(pingRes.frame.opcode, 0x09);
	assert.equal(pingRes.frame.binaryPayload.toString('utf8'), 'ping-data');

	const pongWire = makeFrame({ opcode: 0x0a, payload: 'pong-data' }).toBuffer();
	const pongRes = parseWire(pongWire);
	assert.equal(pongRes.done, true);
	assert.equal(pongRes.frame.opcode, 0x0a);
	assert.equal(pongRes.frame.binaryPayload.toString('utf8'), 'pong-data');

	const closeWire = makeFrame({
		opcode: 0x08,
		closeStatus: 1000,
		payload: 'bye',
	}).toBuffer();
	const closeRes = parseWire(closeWire);
	assert.equal(closeRes.done, true);
	assert.equal(closeRes.frame.opcode, 0x08);
	assert.equal(closeRes.frame.closeStatus, 1000);
	assert.equal(closeRes.frame.binaryPayload.toString('utf8'), 'bye');

	// Invalid 1-byte close frame payload
	const badClose = Buffer.from([0x88, 0x01, 0x03]);
	const badRes = parseWire(badClose);
	assert.equal(badRes.done, true);
	assert.equal(badRes.frame.invalidCloseFrameLength, true);
});

test('WebSocketFrame parses incrementally when data arrives in chunks', () => {
	const wire = makeFrame({ opcode: 0x01, mask: true, payload: 'chunked payload' }).toBuffer();
	const bl = new BufferList();
	const frame = new WebSocketFrame(Buffer.alloc(4), Buffer.alloc(10), {
		maxReceivedFrameSize: 0x10000,
	});

	let done = false;
	for (let i = 0; i < wire.length; i++) {
		bl.write(wire.subarray(i, i + 1));
		done = frame.addData(bl);
		if (i < wire.length - 1) {
			assert.equal(done, false);
		}
	}
	assert.equal(done, true);
	assert.equal(frame.binaryPayload.toString('utf8'), 'chunked payload');
});

test('FastBufferList read, slice, joinInto, and advance', () => {
	const bl = new BufferList();
	assert.equal(bl.length, 0);
	const emptyTarget = Buffer.alloc(4);
	assert.strictEqual(bl.joinInto(emptyTarget, 0, 0, 0), emptyTarget);

	bl.write(Buffer.from('abc'));
	bl.write(Buffer.from('defg'));
	bl.write(Buffer.from('hij'));
	assert.equal(bl.length, 10);

	assert.equal(bl.take(5).toString('utf8'), 'abcde');
	assert.equal(bl.take(4, 'utf8'), 'abcd');
	assert.deepEqual(bl.join(2, 7), Buffer.from('cdefg'));

	const target = Buffer.alloc(4);
	bl.joinInto(target, 0, 1, 5);
	assert.equal(target.toString('utf8'), 'bcde');

	bl.advance(4);
	assert.equal(bl.length, 6);
	assert.equal(bl.take().toString('utf8'), 'efghij');

	bl.advance(6);
	assert.equal(bl.length, 0);
	assert.equal(bl.take().length, 0);
});

test('FastBufferList.advance clamps overflow and resets offset cleanly', () => {
	const bl = new BufferList();
	bl.write(Buffer.from('hello'));
	bl.advance(100);
	assert.equal(bl.length, 0);
	assert.equal(bl.take().length, 0);

	bl.write(Buffer.from('world'));
	assert.equal(bl.length, 5);
	assert.equal(bl.take(5, 'utf8'), 'world');
});

test('bufferutil mask and unmask handle unaligned offsets across sizes', () => {
	const sizes = [0, 13, 63, 64, 1025, 65536];
	const maskKey = Buffer.from([0x37, 0xfa, 0x21, 0x3d]);

	for (const size of sizes) {
		for (const srcOff of [0, 1, 2, 3]) {
			for (const dstOff of [0, 1, 2, 3]) {
				const rawSrc = Buffer.alloc(size + 8);
				for (let i = 0; i < size; i++) {
					rawSrc[srcOff + i] = (i * 31 + 17) & 0xff;
				}
				const src = rawSrc.subarray(srcOff, srcOff + size);

				const expected = Buffer.alloc(size);
				for (let i = 0; i < size; i++) {
					expected[i] = src[i] ^ maskKey[i & 3];
				}

				const rawOut = Buffer.alloc(size + 8, 0xaa);
				bufferUtil.mask(src, maskKey, rawOut, dstOff, size);
				const masked = rawOut.subarray(dstOff, dstOff + size);
				assert.deepEqual(masked, expected, `mask size=${size} srcOff=${srcOff} dstOff=${dstOff}`);

				bufferUtil.unmask(masked, maskKey);
				assert.deepEqual(masked, src, `unmask size=${size} srcOff=${srcOff} dstOff=${dstOff}`);
			}
		}
	}
});

test('utf-8-validate accepts valid UTF-8 and rejects invalid sequences', () => {
	// Valid sequences
	assert.equal(isValidUTF8(Buffer.alloc(0)), true);
	assert.equal(isValidUTF8(Buffer.from('plain ascii 123', 'utf8')), true);
	assert.equal(isValidUTF8(Buffer.from([0xc3, 0xa9])), true); // U+00E9
	assert.equal(isValidUTF8(Buffer.from([0xe2, 0x82, 0xac])), true); // U+20AC
	assert.equal(isValidUTF8(Buffer.from([0xf0, 0x9f, 0x98, 0x80])), true); // U+1F600

	// Invalid sequences
	assert.equal(isValidUTF8(Buffer.from([0x80])), false); // lone continuation
	assert.equal(isValidUTF8(Buffer.from([0xc0, 0xaf])), false); // overlong 2-byte
	assert.equal(isValidUTF8(Buffer.from([0xe0, 0x80, 0xaf])), false); // overlong 3-byte
	assert.equal(isValidUTF8(Buffer.from([0xed, 0xa0, 0x80])), false); // surrogate U+D800
	assert.equal(isValidUTF8(Buffer.from([0xf0, 0x80, 0x80, 0xaf])), false); // overlong 4-byte
	assert.equal(isValidUTF8(Buffer.from([0xf4, 0x90, 0x80, 0x80])), false); // > U+10FFFF
	assert.equal(isValidUTF8(Buffer.from([0xc3])), false); // truncated 2-byte
	assert.equal(isValidUTF8(Buffer.from([0xe2, 0x82])), false); // truncated 3-byte
	assert.equal(isValidUTF8(Buffer.from([0xf0, 0x9f, 0x98])), false); // truncated 4-byte
	assert.equal(isValidUTF8(Buffer.from([0xfe])), false); // invalid byte 0xFE
	assert.equal(isValidUTF8(Buffer.from([0xff])), false); // invalid byte 0xFF
	assert.equal(isValidUTF8(Buffer.from([0xed, 0xbf, 0xbf])), false); // surrogate U+DFFF
	assert.equal(isValidUTF8(Buffer.from([0xed, 0x9f, 0xbf])), true); // U+D7FF just before surrogates
	assert.equal(isValidUTF8(Buffer.from([0xee, 0x80, 0x80])), true); // U+E000 just after surrogates
	assert.equal(isValidUTF8(Buffer.from([0xf4, 0x8f, 0xbf, 0xbf])), true); // U+10FFFF max valid codepoint
});

test('WebSocketServer + WebSocketClient handshake, echo, fragmentation, and graceful close', async () => {
	const httpServer = http.createServer();
	const wsServer = new WebSocketServer({
		httpServer,
		autoAcceptConnections: false,
		keepalive: false,
	});

	wsServer.on('request', (request) => {
		const conn = request.accept(null, request.origin);
		conn.on('message', (msg) => {
			if (msg.type === 'utf8') {
				conn.sendUTF(msg.utf8Data);
			} else if (msg.type === 'binary') {
				conn.sendBytes(msg.binaryData);
			}
		});
	});

	await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
	const { port } = httpServer.address();

	try {
		const client = new WebSocketClient({
			fragmentOutgoingMessages: true,
			fragmentationThreshold: 1024,
		});

		const conn = await new Promise((resolve, reject) => {
			client.on('connect', resolve);
			client.on('connectFailed', reject);
			client.connect(`ws://127.0.0.1:${port}/echo?a=1&a=2&b=3`);
		});

		// Text echo
		const textReply = await new Promise((resolve) => {
			conn.once('message', resolve);
			conn.sendUTF('hello server');
		});
		assert.equal(textReply.type, 'utf8');
		assert.equal(textReply.utf8Data, 'hello server');

		// Binary echo
		const payload = Buffer.from([1, 2, 3, 4, 5, 250, 255]);
		const binReply = await new Promise((resolve) => {
			conn.once('message', resolve);
			conn.sendBytes(payload);
		});
		assert.equal(binReply.type, 'binary');
		assert.deepEqual(binReply.binaryData, payload);

		// Fragmented message reassembly (> 1024 byte threshold)
		const bigText = 'x'.repeat(5000);
		const bigReply = await new Promise((resolve) => {
			conn.once('message', resolve);
			conn.sendUTF(bigText);
		});
		assert.equal(bigReply.type, 'utf8');
		assert.equal(bigReply.utf8Data.length, 5000);
		assert.equal(bigReply.utf8Data, bigText);

		// Graceful close
		const closeEvent = await new Promise((resolve) => {
			conn.once('close', (code, reason) => resolve({ code, reason }));
			conn.close(1000, 'done');
		});
		assert.equal(closeEvent.code, 1000);
	} finally {
		wsServer.shutDown();
		await new Promise((resolve) => httpServer.close(resolve));
	}
});

test('W3CWebSocket connects, exchanges text and binary messages, and closes', async () => {
	const httpServer = http.createServer();
	const wsServer = new WebSocketServer({
		httpServer,
		autoAcceptConnections: false,
		keepalive: false,
	});

	wsServer.on('request', (request) => {
		const conn = request.accept(null, request.origin);
		conn.on('message', (msg) => {
			if (msg.type === 'utf8') {
				conn.sendUTF(msg.utf8Data);
			} else if (msg.type === 'binary') {
				conn.sendBytes(msg.binaryData);
			}
		});
	});

	await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
	const { port } = httpServer.address();

	try {
		const ws = new W3CWebSocket(`ws://127.0.0.1:${port}/w3c`, undefined, undefined, undefined, undefined, {
			keepalive: false,
		});

		await new Promise((resolve, reject) => {
			ws.onopen = resolve;
			ws.onerror = () => reject(new Error('W3CWebSocket error'));
		});
		assert.equal(ws.readyState, W3CWebSocket.OPEN);

		const textMsg = await new Promise((resolve) => {
			ws.onmessage = resolve;
			ws.send('hello w3c');
		});
		assert.equal(textMsg.data, 'hello w3c');

		const binIn = Buffer.from([10, 20, 30, 40]);
		const binMsg = await new Promise((resolve) => {
			ws.onmessage = resolve;
			ws.send(binIn);
		});
		assert.deepEqual(binMsg.data, binIn);

		const closeEv = await new Promise((resolve) => {
			ws.onclose = resolve;
			ws.close(1000, 'bye');
		});
		assert.equal(closeEv.code, 1000);
		assert.equal(closeEv.wasClean, true);
		assert.equal(ws.readyState, W3CWebSocket.CLOSED);
	} finally {
		wsServer.shutDown();
		await new Promise((resolve) => httpServer.close(resolve));
	}
});

function createMockSocket() {
	const sock = new EventEmitter();
	sock.remoteAddress = '127.0.0.1';
	sock.written = [];
	sock.ended = false;
	sock.destroyed = false;
	sock.corked = 0;
	sock.setNoDelay = () => {};
	sock.setTimeout = () => {};
	sock.pause = () => {};
	sock.resume = () => {};
	sock.cork = () => { sock.corked++; };
	sock.uncork = () => { sock.corked--; };
	sock.write = (chunk, encoding, cb) => {
		if (typeof encoding === 'function') {
			cb = encoding;
		}
		sock.written.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
		if (typeof cb === 'function') {
			cb(null);
		}
		return true;
	};
	sock.end = (chunk) => {
		if (chunk) {
			sock.written.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
		}
		sock.ended = true;
	};
	sock.destroy = () => {
		sock.destroyed = true;
	};
	return sock;
}

function makeServerConnection(configOverrides = {}) {
	const sock = createMockSocket();
	const config = Object.assign({
		maxReceivedFrameSize: 0x10000,
		maxReceivedMessageSize: 0x100000,
		fragmentOutgoingMessages: false,
		fragmentationThreshold: 0x4000,
		keepalive: false,
		assembleFragments: true,
		disableNagleAlgorithm: true,
		closeTimeout: 5000,
	}, configOverrides);
	const conn = new WebSocketConnection(sock, [], null, false, config);
	conn._addSocketEventListeners();
	return { sock, conn };
}

test('server rejects unmasked client frame with 1002 protocol error', () => {
	const { sock, conn } = makeServerConnection();
	let closeCode = null;
	conn.on('close', (code) => { closeCode = code; });

	const unmasked = makeFrame({ opcode: 0x01, mask: false, payload: 'hello' }).toBuffer();
	sock.emit('data', unmasked);

	assert.equal(closeCode, 1002);
	assert.equal(sock.destroyed, true);
});

test('server enforces 0-byte continuation fragment cap and first-fragment message size', () => {
	// 0-byte continuation DoS cap
	const { sock, conn } = makeServerConnection({ maxFragments: 16 });
	let closeCode = null;
	conn.on('close', (code) => { closeCode = code; });

	const first = makeFrame({ opcode: 0x02, fin: false, mask: true, payload: Buffer.alloc(0) }).toBuffer();
	sock.emit('data', first);
	for (let i = 0; i < 20 && conn.connected; i++) {
		const cont = makeFrame({ opcode: 0x00, fin: false, mask: true, payload: Buffer.alloc(0) }).toBuffer();
		sock.emit('data', cont);
	}
	assert.equal(closeCode, 1009);
	assert.equal(sock.destroyed, true);

	// First fragment exceeding maxReceivedMessageSize
	const { sock: sock2, conn: conn2 } = makeServerConnection({
		maxReceivedFrameSize: 1024,
		maxReceivedMessageSize: 16,
	});
	let closeCode2 = null;
	conn2.on('close', (code) => { closeCode2 = code; });

	const oversizedFirst = makeFrame({
		opcode: 0x02,
		fin: false,
		mask: true,
		payload: Buffer.alloc(32),
	}).toBuffer();
	sock2.emit('data', oversizedFirst);
	assert.equal(closeCode2, 1009);
	assert.equal(sock2.destroyed, true);
});

test('close frame validates 1-byte close reasons, rejects 1015 on wire, and caps outgoing reason to 123 bytes', () => {
	// Valid 1-byte UTF-8 close reason
	const { sock: s1, conn: c1 } = makeServerConnection();
	const valid1 = makeFrame({ opcode: 0x08, mask: true, closeStatus: 1000, payload: 'X' }).toBuffer();
	s1.emit('data', valid1);
	assert.equal(c1.closeReasonCode, 1000);
	assert.equal(c1.closeDescription, 'X');

	// Invalid 1-byte UTF-8 close reason (0xff) must drop with 1007
	const { sock: s2, conn: c2 } = makeServerConnection();
	let dropCode2 = null;
	c2.on('close', (code) => { dropCode2 = code; });
	const invalid1 = makeFrame({
		opcode: 0x08,
		mask: true,
		closeStatus: 1000,
		payload: Buffer.from([0xff]),
	}).toBuffer();
	s2.emit('data', invalid1);
	assert.equal(dropCode2, 1007);

	// Close code 1015 on wire must be rejected (response close frame uses 1002)
	const { sock: s3, conn: c3 } = makeServerConnection();
	const wire1015 = makeFrame({ opcode: 0x08, mask: true, closeStatus: 1015 }).toBuffer();
	s3.emit('data', wire1015);
	const replyWire = Buffer.concat(s3.written);
	const replyParsed = parseWire(replyWire);
	assert.equal(replyParsed.done, true);
	assert.equal(replyParsed.frame.opcode, 0x08);
	assert.equal(replyParsed.frame.closeStatus, 1002);

	// Outgoing close(1015) throws on an open connection, and reason > 123 bytes is capped
	const { sock: s4, conn: c4 } = makeServerConnection();
	assert.throws(() => c4.close(1015));
	c4.sendCloseFrame(1000, 'a'.repeat(200));
	const closeOut = parseWire(Buffer.concat(s4.written));
	assert.equal(closeOut.done, true);
	assert.equal(closeOut.frame.length, 125);
	assert.equal(closeOut.frame.binaryPayload.length, 123);

	// ping() and pong() allow full 125 bytes
	const { sock: s5, conn: c5 } = makeServerConnection();
	c5.ping(Buffer.alloc(130, 0x41));
	const pingOut = parseWire(Buffer.concat(s5.written));
	assert.equal(pingOut.done, true);
	assert.equal(pingOut.frame.length, 125);
});

test('socket error during handshake does not crash and unmasked >1KB frames use corked 2-write', () => {
	// Socket error right after WebSocketConnection construction (before _addSocketEventListeners)
	const sock = createMockSocket();
	const conn = new WebSocketConnection(sock, [], null, false, {
		maxReceivedFrameSize: 0x10000,
		maxReceivedMessageSize: 0x100000,
		assembleFragments: true,
		keepalive: false,
		disableNagleAlgorithm: true,
		closeTimeout: 5000,
	});
	let errSeen = null;
	conn.on('error', (err) => { errSeen = err; });
	sock.emit('error', new Error('ECONNRESET during handshake'));
	assert.ok(errSeen);
	assert.equal(conn.connected, false);
	assert.equal(sock.destroyed, true);

	// Unmasked > 1024B server frame uses 2 writes (header + payload) and decodes cleanly
	const { sock: s2, conn: c2 } = makeServerConnection();
	const bigPayload = Buffer.alloc(4096, 0x5a);
	c2.sendBytes(bigPayload);
	assert.equal(s2.written.length, 2);
	assert.equal(s2.corked, 0);
	const parsed = parseWire(Buffer.concat(s2.written));
	assert.equal(parsed.done, true);
	assert.deepEqual(parsed.frame.binaryPayload, bigPayload);
});

test('WebSocketRequest handles malformed cookies, case-insensitive subprotocol, and unknown reject status', () => {
	const sock = createMockSocket();
	const req = new WebSocketRequest(sock, {
		url: '/chat',
		headers: {
			host: 'example.com',
			'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
			'sec-websocket-version': '13',
			'sec-websocket-protocol': 'Chat.V1',
			cookie: 'bad=%E0%A4%A; good=ok',
		},
	}, {
		parseCookies: true,
		parseExtensions: false,
		ignoreXForwardedFor: true,
		assembleFragments: true,
		keepalive: false,
		disableNagleAlgorithm: true,
		closeTimeout: 5000,
	});

	req.readHandshake();
	assert.equal(req.cookies.length, 2);
	assert.equal(req.cookies[0].value, '%E0%A4%A');
	assert.equal(req.cookies[1].value, 'ok');

	// Mixed-case acceptedProtocol should match lowercased requestedProtocols
	const conn = req.accept('Chat.V1', 'http://example.com');
	assert.ok(conn);

	// Unknown HTTP status should not render 'undefined'
	const sock2 = createMockSocket();
	const req2 = new WebSocketRequest(sock2, {
		url: '/reject',
		headers: {
			host: 'example.com',
			'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
			'sec-websocket-version': '13',
		},
	}, { parseCookies: false, parseExtensions: false });
	req2.reject(418, 'teapot');
	const rawResp = Buffer.concat(sock2.written).toString('ascii');
	assert.ok(rawResp.startsWith('HTTP/1.1 418 \r\n'));
	assert.ok(!rawResp.includes('undefined'));
});
