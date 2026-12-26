'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const websocket = require('../lib/websocket');
const WebSocketFrame = websocket.frame;
const WebSocketServer = websocket.server;
const WebSocketClient = websocket.client;
const W3CWebSocket = websocket.w3cwebsocket;
const BufferList = require('../lib/FastBufferList');
const isValidUTF8 = require('../lib/utf-8-validate');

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
	assert.equal(bl.joinInto(Buffer.alloc(4), 0, 0, 0).length, 0);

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
