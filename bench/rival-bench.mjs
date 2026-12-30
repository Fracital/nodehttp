#!/usr/bin/env node
/**
 * bench/rival-bench.mjs - paired, rotated HTTP + WebSocket benchmark harness
 * comparing nodehttp (custom parser and native mode) against node:http,
 * express, fastify, hono, and ws.
 */
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fork } from 'node:child_process';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const NODEHTTP_PATH = path.join(REPO_ROOT, 'index.js');

const DEFAULT_ROUNDS = 3;
const DEFAULT_OUT = path.join(__dirname, 'results.json');
const CONNECTIONS = 16;
const HTTP_WARMUP = 100;
const HTTP_REQS = 5000;
const HTTP_MAX_DURATION_MS = 2500;
const WS_WARMUP = 32;
const WS_MSGS = 2000;
const WS_PAYLOAD_BYTES = 1024;
const SUB_BENCH_TIMEOUT_MS = 15000;

const PUBLIC_BASE = path.join(os.tmpdir(), 'nodehttp-rival-bench');
const PUBLIC_DIR = path.join(PUBLIC_BASE, 'public');
const INDEX_FILE = path.join(PUBLIC_DIR, 'index.html');

const CRLFCRLF = Buffer.from('\r\n\r\n');
const CHUNK_END = Buffer.from('0\r\n\r\n');

// -------------------- CLI ARGS --------------------

function parseArgs(argv) {
	const opts = {
		serve: false,
		target: null,
		bench: null,
		rounds: DEFAULT_ROUNDS,
		out: DEFAULT_OUT,
		connections: CONNECTIONS,
		httpReqs: HTTP_REQS,
		wsMsgs: WS_MSGS,
	};
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === '--serve') {
			opts.serve = true;
			opts.target = argv[++i];
			opts.bench = argv[++i];
		} else if (a === '--rounds') {
			opts.rounds = Math.max(1, Number(argv[++i]) || DEFAULT_ROUNDS);
		} else if (a === '--out') {
			opts.out = path.resolve(argv[++i]);
		} else if (a === '--connections') {
			opts.connections = Math.max(1, Number(argv[++i]) || CONNECTIONS);
		} else if (a === '--http-reqs') {
			opts.httpReqs = Math.max(100, Number(argv[++i]) || HTTP_REQS);
		} else if (a === '--ws-msgs') {
			opts.wsMsgs = Math.max(100, Number(argv[++i]) || WS_MSGS);
		}
	}
	return opts;
}

// -------------------- RIVAL DISCOVERY & DEP COUNTS --------------------

function candidateNodeModulesDirs() {
	const dirs = [];
	const seen = new Set();
	const add = (p) => {
		if (!seen.has(p) && fs.existsSync(p)) {
			seen.add(p);
			dirs.push(p);
		}
	};

	add(path.join(REPO_ROOT, 'node_modules'));
	const srcRoot = path.join(os.homedir(), 'src');
	if (fs.existsSync(srcRoot)) {
		let entries = [];
		try {
			entries = fs.readdirSync(srcRoot, { withFileTypes: true });
		} catch {}
		entries.sort((a, b) => a.name.localeCompare(b.name));
		for (const ent of entries) {
			if (!ent.isDirectory()) continue;
			add(path.join(srcRoot, ent.name, 'node_modules'));
		}
	}
	return dirs;
}

function findPackageDir(pkgName, nmDirs) {
	for (const nm of nmDirs) {
		const candidate = path.join(nm, pkgName);
		if (fs.existsSync(path.join(candidate, 'package.json'))) {
			return candidate;
		}
	}
	return null;
}

function resolveDepDir(fromDir, depName) {
	let cur = fromDir;
	while (true) {
		const candidate = path.join(cur, 'node_modules', depName);
		if (fs.existsSync(path.join(candidate, 'package.json'))) {
			return candidate;
		}
		const parent = path.dirname(cur);
		if (parent === cur) return null;
		cur = parent;
	}
}

function inspectPackage(pkgDir) {
	const pkgJsonPath = path.join(pkgDir, 'package.json');
	const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
	const directNames = Object.keys(pkg.dependencies || {});

	// Walk full runtime dependency tree in node_modules (resolving symlinks for pnpm)
	const rootReal = fs.realpathSync(pkgDir);
	const visitedDirs = new Set([rootReal]);
	const transitiveNames = new Set();
	const queue = directNames.map((name) => ({ fromDir: rootReal, name }));

	while (queue.length > 0) {
		const { fromDir, name } = queue.shift();
		const depDir = resolveDepDir(fromDir, name);
		if (!depDir) {
			transitiveNames.add(name);
			continue;
		}
		const real = fs.realpathSync(depDir);
		let depPkg;
		try {
			depPkg = JSON.parse(fs.readFileSync(path.join(real, 'package.json'), 'utf8'));
		} catch {
			continue;
		}
		transitiveNames.add(depPkg.name || name);
		if (visitedDirs.has(real)) continue;
		visitedDirs.add(real);
		for (const childName of Object.keys(depPkg.dependencies || {})) {
			queue.push({ fromDir: real, name: childName });
		}
	}

	return {
		name: pkg.name,
		version: pkg.version,
		dir: pkgDir,
		directDeps: directNames.length,
		transitiveDeps: transitiveNames.size,
	};
}

function discoverRivals() {
	const nmDirs = candidateNodeModulesDirs();
	const found = {
		nodehttp: inspectPackage(REPO_ROOT),
		express: null,
		fastify: null,
		hono: null,
		honoNodeServer: null,
		ws: null,
	};

	const expressDir = findPackageDir('express', nmDirs);
	if (expressDir) found.express = inspectPackage(expressDir);

	const fastifyDir = findPackageDir('fastify', nmDirs);
	if (fastifyDir) found.fastify = inspectPackage(fastifyDir);

	// Prefer a node_modules containing both hono and @hono/node-server
	for (const nm of nmDirs) {
		const hDir = path.join(nm, 'hono');
		const hsDir = path.join(nm, '@hono/node-server');
		if (
			fs.existsSync(path.join(hDir, 'package.json')) &&
			fs.existsSync(path.join(hsDir, 'package.json'))
		) {
			found.hono = inspectPackage(hDir);
			found.honoNodeServer = inspectPackage(hsDir);
			break;
		}
	}

	const wsDir = findPackageDir('ws', nmDirs);
	if (wsDir) found.ws = inspectPackage(wsDir);

	return found;
}

function ensurePublicFile() {
	fs.mkdirSync(PUBLIC_DIR, { recursive: true });
	if (!fs.existsSync(INDEX_FILE) || fs.statSync(INDEX_FILE).size < 3500) {
		const header = '<!doctype html><html><head><meta charset="utf-8"><title>Bench</title></head><body>\n';
		const footer = '</body></html>\n';
		const line = '<p>The quick brown fox jumps over the lazy dog 0123456789abcdef.</p>\n';
		const count = Math.ceil((4096 - header.length - footer.length) / line.length);
		fs.writeFileSync(INDEX_FILE, header + line.repeat(count) + footer);
	}
}

// -------------------- SERVER MODE (--serve <target> <bench>) --------------------

async function runServerMode(target, bench) {
	const rivals = discoverRivals();
	let closeFn = async () => {};

	function notifyReady(port) {
		if (process.send) process.send({ ready: true, port });
		else console.log(`READY ${port}`);
	}

	async function shutdown() {
		try {
			await closeFn();
		} catch {}
		process.exit(0);
	}

	process.on('SIGTERM', shutdown);
	process.on('SIGINT', shutdown);

	if (target === 'nodehttp-custom' || target === 'nodehttp-native') {
		const nodehttp = require(NODEHTTP_PATH);
		const app = new nodehttp.Server({
			port: 0,
			address: '127.0.0.1',
			native: target === 'nodehttp-native',
			log: false,
		});
		if (bench === 'a') {
			app.get('/ping', (req, res) => res.send('ok'));
		}
		if (bench === 'b') {
			app.get('/json', (req, res) => res.json({ hello: 'world', ok: true }));
		}
		if (bench === 'c') {
			for (let i = 0; i < 20; i++) {
				const body = `route-${i}`;
				app.get(`/route-${i}`, (req, res) => res.send(body));
			}
			app.get('/wild/*', (req, res) => res.send('wild'));
		}
		if (bench === 'd') {
			app.use(nodehttp.static(PUBLIC_DIR));
		}
		if (bench === 'e') {
			app.ws('/ws', (ws) => {
				ws.on('message', (data) => ws.send(data));
			});
		}
		const url = await new Promise((resolve, reject) => {
			app.once('bound', resolve);
			app.once('error', reject);
		});
		closeFn = () => app.close();
		notifyReady(Number(url.port));
		return;
	}

	if (target === 'node-http' || target === 'ws') {
		const server = http.createServer((req, res) => {
			const url = req.url;
			if (bench === 'a' && url === '/ping') {
				res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': 2 });
				res.end('ok');
				return;
			}
			if (bench === 'b' && url === '/json') {
				const body = JSON.stringify({ hello: 'world', ok: true });
				res.writeHead(200, {
					'Content-Type': 'application/json',
					'Content-Length': Buffer.byteLength(body),
				});
				res.end(body);
				return;
			}
			if (bench === 'c') {
				for (let i = 0; i < 20; i++) {
					if (url === `/route-${i}`) {
						const body = `route-${i}`;
						res.writeHead(200, {
							'Content-Type': 'text/plain',
							'Content-Length': body.length,
						});
						res.end(body);
						return;
					}
				}
				if (url.startsWith('/wild/')) {
					res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': 4 });
					res.end('wild');
					return;
				}
			}
			if (bench === 'd' && url === '/index.html') {
				fs.readFile(INDEX_FILE, (err, data) => {
					if (err) {
						res.writeHead(500);
						res.end('err');
						return;
					}
					res.writeHead(200, {
						'Content-Type': 'text/html; charset=utf-8',
						'Content-Length': data.length,
					});
					res.end(data);
				});
				return;
			}
			res.writeHead(404);
			res.end('not found');
		});

		if (bench === 'e') {
			const { WebSocketServer } = require(rivals.ws.dir);
			const wss = new WebSocketServer({ server, path: '/ws' });
			wss.on('connection', (ws) => {
				ws.on('message', (data, isBinary) => ws.send(data, { binary: isBinary }));
			});
			closeFn = () =>
				new Promise((resolve) => {
					server.closeAllConnections?.();
					wss.close(() => server.close(resolve));
				});
		} else {
			closeFn = () =>
				new Promise((resolve) => {
					server.closeAllConnections?.();
					server.close(resolve);
				});
		}

		await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
		notifyReady(server.address().port);
		return;
	}

	if (target === 'express') {
		const express = require(rivals.express.dir);
		const app = express();
		app.disable('x-powered-by');
		app.set('etag', bench === 'd');
		if (bench === 'a') {
			app.get('/ping', (req, res) => res.type('text/plain').send('ok'));
		}
		if (bench === 'b') {
			app.get('/json', (req, res) => res.json({ hello: 'world', ok: true }));
		}
		if (bench === 'c') {
			for (let i = 0; i < 20; i++) {
				const body = `route-${i}`;
				app.get(`/route-${i}`, (req, res) => res.type('text/plain').send(body));
			}
			app.get('/wild/{*splat}', (req, res) => res.type('text/plain').send('wild'));
		}
		if (bench === 'd') {
			app.use(express.static(PUBLIC_DIR));
		}
		const server = http.createServer(app);
		await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
		closeFn = () =>
			new Promise((resolve) => {
				server.closeAllConnections?.();
				server.close(resolve);
			});
		notifyReady(server.address().port);
		return;
	}

	if (target === 'fastify') {
		const fastify = require(rivals.fastify.dir);
		const app = fastify({ logger: false });
		if (bench === 'a') {
			app.get('/ping', (req, reply) => reply.type('text/plain').send('ok'));
		}
		if (bench === 'b') {
			app.get('/json', () => ({ hello: 'world', ok: true }));
		}
		if (bench === 'c') {
			for (let i = 0; i < 20; i++) {
				const body = `route-${i}`;
				app.get(`/route-${i}`, (req, reply) => reply.type('text/plain').send(body));
			}
			app.get('/wild/*', (req, reply) => reply.type('text/plain').send('wild'));
		}
		if (bench === 'd') {
			app.get('/index.html', async (req, reply) => {
				const data = await fs.promises.readFile(INDEX_FILE);
				reply.type('text/html; charset=utf-8').send(data);
			});
		}
		await app.listen({ port: 0, host: '127.0.0.1' });
		closeFn = () => {
			app.server.closeAllConnections?.();
			return app.close();
		};
		notifyReady(app.server.address().port);
		return;
	}

	if (target === 'hono') {
		const honoEntry = path.join(rivals.hono.dir, 'dist', 'index.js');
		const honoServerEntry = path.join(rivals.honoNodeServer.dir, 'dist', 'index.cjs');
		const honoStaticEntry = path.join(rivals.honoNodeServer.dir, 'dist', 'serve-static.cjs');
		const { Hono } = await import(pathToFileURL(honoEntry).href);
		const { serve } = require(honoServerEntry);
		const { serveStatic } = require(honoStaticEntry);
		const app = new Hono();
		if (bench === 'a') {
			app.get('/ping', (c) => c.text('ok'));
		}
		if (bench === 'b') {
			app.get('/json', (c) => c.json({ hello: 'world', ok: true }));
		}
		if (bench === 'c') {
			for (let i = 0; i < 20; i++) {
				const body = `route-${i}`;
				app.get(`/route-${i}`, (c) => c.text(body));
			}
			app.get('/wild/*', (c) => c.text('wild'));
		}
		if (bench === 'd') {
			process.chdir(PUBLIC_BASE);
			app.use('/*', serveStatic({ root: './public' }));
		}
		const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
		await new Promise((resolve) => {
			if (server.listening) return resolve();
			server.once('listening', resolve);
		});
		closeFn = () =>
			new Promise((resolve) => {
				server.closeAllConnections?.();
				server.close(resolve);
			});
		notifyReady(server.address().port);
		return;
	}

	throw new Error(`Unknown target: ${target}`);
}

// -------------------- LOAD GENERATORS --------------------

function percentile(sorted, p) {
	if (!sorted.length) return 0;
	const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
	return sorted[idx];
}

function median(arr) {
	const s = [...arr].sort((a, b) => a - b);
	const m = Math.floor(s.length / 2);
	return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function rotate(arr, shift) {
	const n = arr.length;
	const k = ((shift % n) + n) % n;
	return arr.slice(k).concat(arr.slice(0, k));
}

function currentLoadavg() {
	return os.loadavg().map((v) => Number(v.toFixed(2)));
}

function verifyHttp(port, reqPath) {
	return new Promise((resolve, reject) => {
		let settled = false;
		const done = (err, val) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (!sock.destroyed) sock.destroy();
			if (err) reject(err);
			else resolve(val);
		};
		const timer = setTimeout(() => done(new Error(`Verify timeout on ${reqPath}`)), 3000);
		const sock = net.createConnection({ host: '127.0.0.1', port }, () => {
			sock.setNoDelay(true);
			sock.write(
				`GET ${reqPath} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAccept-Encoding: identity\r\nConnection: close\r\n\r\n`
			);
		});
		let buf = Buffer.alloc(0);
		sock.on('data', (c) => {
			buf = buf.length === 0 ? c : Buffer.concat([buf, c]);
			const sep = buf.indexOf(CRLFCRLF);
			if (sep === -1) return;
			const head = buf.subarray(0, sep).toString('latin1');
			const m = head.match(/^HTTP\/1\.[01]\s+(\d+)/);
			const status = m ? Number(m[1]) : 0;
			const rawBody = buf.subarray(sep + 4);
			if (/transfer-encoding:\s*chunked/i.test(head)) {
				const endIdx = rawBody.indexOf(CHUNK_END);
				if (endIdx === -1) return;
				const parts = [];
				let pos = 0;
				while (pos < rawBody.length) {
					const crlf = rawBody.indexOf('\r\n', pos);
					if (crlf === -1) break;
					const size = parseInt(rawBody.subarray(pos, crlf).toString('latin1').split(';')[0].trim(), 16);
					if (!Number.isFinite(size) || size === 0) break;
					pos = crlf + 2;
					parts.push(rawBody.subarray(pos, pos + size));
					pos += size + 2;
				}
				done(null, { status, body: Buffer.concat(parts) });
				return;
			}
			const clMatch = head.match(/content-length:\s*(\d+)/i);
			if (clMatch) {
				const cl = Number(clMatch[1]);
				if (rawBody.length < cl) return;
				done(null, { status, body: rawBody.subarray(0, cl) });
			}
		});
		sock.on('error', (err) => done(err));
		sock.on('end', () => {
			const sep = buf.indexOf(CRLFCRLF);
			if (sep === -1) return done(new Error('Invalid HTTP response'));
			const head = buf.subarray(0, sep).toString('latin1');
			const m = head.match(/^HTTP\/1\.[01]\s+(\d+)/);
			const status = m ? Number(m[1]) : 0;
			done(null, { status, body: buf.subarray(sep + 4) });
		});
	});
}

function runHttpCounted({ port, reqPath, connections, warmupReqs, targetReqs, timeoutMs, maxDurationMs = 0 }) {
	const reqBuf = Buffer.from(
		`GET ${reqPath} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAccept-Encoding: identity\r\nConnection: keep-alive\r\n\r\n`
	);

	return new Promise((resolve, reject) => {
		let warmupDone = 0;
		let completed = 0;
		let errors = 0;
		let reconnects = 0;
		let stopped = false;
		let startMs = 0;
		let endMs = 0;
		const latencies = [];
		const sockets = new Set();

		let settled = false;
		function resolveNow() {
			if (settled) return;
			settled = true;
			stopped = true;
			clearTimeout(hardTimer);
			clearTimeout(softTimer);
			for (const s of sockets) s.destroy();
			const elapsedMs = Math.max(0.001, (endMs || performance.now()) - (startMs || performance.now()));
			latencies.sort((a, b) => a - b);
			resolve({
				completed,
				errors,
				reconnects,
				elapsedMs,
				reqPerSec: (completed / elapsedMs) * 1000,
				p50Ms: percentile(latencies, 50),
				p99Ms: percentile(latencies, 99),
			});
		}

		let softTimer = null;
		const hardTimer = setTimeout(() => {
			if (settled) return;
			settled = true;
			stopped = true;
			clearTimeout(softTimer);
			for (const s of sockets) s.destroy();
			reject(new Error(`HTTP bench timeout after ${timeoutMs}ms (completed ${completed}/${targetReqs})`));
		}, timeoutMs);

		for (let i = 0; i < connections; i++) {
			let sock = null;
			let buf = Buffer.alloc(0);
			let headerEnd = -1;
			let contentLength = -1;
			let isChunked = false;
			let connClose = false;
			let reqStart = 0;
			let inFlight = false;
			let done = false;

			function finishWorker() {
				if (done) return;
				done = true;
				if (sock && !sock.destroyed) sock.destroy();
			}

			function sendNext() {
				if (stopped) return finishWorker();
				if (!sock || sock.destroyed) return connect();
				inFlight = true;
				reqStart = performance.now();
				sock.write(reqBuf);
			}

			function finishResponse() {
				inFlight = false;
				const now = performance.now();
				if (warmupDone < warmupReqs) {
					warmupDone++;
					if (warmupDone === warmupReqs) {
						startMs = now;
						if (maxDurationMs > 0) {
							softTimer = setTimeout(() => {
								endMs = performance.now();
								resolveNow();
							}, maxDurationMs);
						}
					}
				} else if (!stopped) {
					completed++;
					latencies.push(now - reqStart);
					if (completed >= targetReqs) {
						endMs = now;
						resolveNow();
						return;
					}
				}
				headerEnd = -1;
				contentLength = -1;
				isChunked = false;
				const shouldClose = connClose;
				connClose = false;

				if (stopped) return finishWorker();
				if (shouldClose) {
					if (sock && !sock.destroyed) sock.destroy();
					reconnects++;
					connect();
				} else {
					sendNext();
				}
			}

			function parseHeaders() {
				const sep = buf.indexOf(CRLFCRLF);
				if (sep === -1) return false;
				headerEnd = sep + 4;
				const headStr = buf.subarray(0, sep).toString('latin1');
				const clMatch = headStr.match(/content-length:\s*(\d+)/i);
				if (clMatch) contentLength = Number(clMatch[1]);
				else if (/transfer-encoding:\s*chunked/i.test(headStr)) isChunked = true;
				else contentLength = 0;
				if (/connection:\s*close/i.test(headStr)) connClose = true;
				return true;
			}

			function onData(chunk) {
				buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
				while (!stopped) {
					if (headerEnd === -1 && !parseHeaders()) return;
					if (isChunked) {
						const endIdx = buf.indexOf(CHUNK_END, headerEnd);
						if (endIdx === -1) return;
						buf = buf.subarray(endIdx + CHUNK_END.length);
						finishResponse();
						return;
					}
					const totalLen = headerEnd + contentLength;
					if (buf.length < totalLen) return;
					buf = buf.length === totalLen ? Buffer.alloc(0) : buf.subarray(totalLen);
					finishResponse();
					return;
				}
			}

			function connect() {
				if (stopped) return finishWorker();
				buf = Buffer.alloc(0);
				headerEnd = -1;
				contentLength = -1;
				isChunked = false;
				connClose = false;
				inFlight = false;
				sock = net.createConnection({ host: '127.0.0.1', port }, () => {
					sock.setNoDelay(true);
					sendNext();
				});
				sockets.add(sock);
				sock.on('data', onData);
				sock.on('close', () => {
					sockets.delete(sock);
					if (stopped) return finishWorker();
					if (inFlight) {
						if (warmupDone >= warmupReqs && buf.length === 0) reconnects++;
						else if (warmupDone >= warmupReqs) errors++;
						inFlight = false;
						connect();
					}
				});
				sock.on('error', () => {
					if (!stopped && warmupDone >= warmupReqs) errors++;
				});
			}

			connect();
		}
	});
}

function runWsCounted({ port, WebSocketCtor, payloadBytes, connections, warmupMsgs, targetMsgs, timeoutMs }) {
	const payload = Buffer.alloc(payloadBytes, 0x61);
	return new Promise((resolve, reject) => {
		let warmupDone = 0;
		let completed = 0;
		let errors = 0;
		let stopped = false;
		let startMs = 0;
		let endMs = 0;
		const latencies = [];
		const clients = new Set();

		let settled = false;
		function resolveNow() {
			if (settled) return;
			settled = true;
			stopped = true;
			clearTimeout(hardTimer);
			for (const ws of clients) {
				try {
					ws.terminate();
				} catch {}
			}
			const elapsedMs = Math.max(0.001, (endMs || performance.now()) - (startMs || performance.now()));
			latencies.sort((a, b) => a - b);
			resolve({
				completed,
				errors,
				elapsedMs,
				msgPerSec: (completed / elapsedMs) * 1000,
				mibPerSec: (completed * payloadBytes) / (1024 * 1024) / (elapsedMs / 1000),
				p50Ms: percentile(latencies, 50),
				p99Ms: percentile(latencies, 99),
			});
		}

		const hardTimer = setTimeout(() => {
			if (settled) return;
			settled = true;
			stopped = true;
			for (const ws of clients) {
				try {
					ws.terminate();
				} catch {}
			}
			reject(new Error(`WS bench timeout after ${timeoutMs}ms (completed ${completed}/${targetMsgs})`));
		}, timeoutMs);

		for (let i = 0; i < connections; i++) {
			const ws = new WebSocketCtor(`ws://127.0.0.1:${port}/ws`);
			clients.add(ws);
			let sendTime = 0;

			ws.on('open', () => {
				if (stopped) {
					ws.close();
					return;
				}
				sendTime = performance.now();
				ws.send(payload);
			});

			ws.on('message', (data) => {
				const now = performance.now();
				if (data.length !== payloadBytes) errors++;
				if (warmupDone < warmupMsgs) {
					warmupDone++;
					if (warmupDone === warmupMsgs) startMs = now;
				} else if (!stopped) {
					completed++;
					latencies.push(now - sendTime);
					if (completed >= targetMsgs) {
						endMs = now;
						resolveNow();
						return;
					}
				}
				if (stopped) {
					ws.close();
					return;
				}
				sendTime = performance.now();
				ws.send(payload);
			});

			ws.on('error', () => {
				if (!stopped) errors++;
			});
			ws.on('close', () => {
				clients.delete(ws);
			});
		}
	});
}

// -------------------- PROCESS MANAGEMENT --------------------

function spawnServer(target, bench) {
	return new Promise((resolve, reject) => {
		const child = fork(__filename, ['--serve', target, bench], {
			stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
		});
		let stderr = '';
		child.stderr.on('data', (d) => {
			stderr += d.toString();
		});
		const startTimer = setTimeout(() => {
			child.kill('SIGKILL');
			reject(new Error(`Timeout starting ${target} (${bench}): ${stderr}`));
		}, 5000);

		child.once('message', (msg) => {
			if (msg && msg.ready) {
				clearTimeout(startTimer);
				resolve({
					port: msg.port,
					pid: child.pid,
					stop: (graceMs = 500) =>
						new Promise((res) => {
							if (child.exitCode !== null) return res();
							const killTimer = setTimeout(() => {
								try {
									child.kill('SIGKILL');
								} catch {}
							}, graceMs);
							child.once('exit', () => {
								clearTimeout(killTimer);
								res();
							});
							child.kill('SIGTERM');
						}),
				});
			}
		});

		child.once('exit', (code) => {
			clearTimeout(startTimer);
			if (code !== 0) {
				reject(new Error(`Server ${target} (${bench}) exited early (${code}): ${stderr}`));
			}
		});
	});
}

// -------------------- MAIN --------------------

async function main(opts) {
	const t0 = performance.now();
	const loadavgStart = currentLoadavg();
	ensurePublicFile();

	const rivals = discoverRivals();
	const pkgSummary = {};
	for (const [key, info] of Object.entries(rivals)) {
		if (!info) {
			pkgSummary[key] = null;
			continue;
		}
		pkgSummary[key] = {
			name: info.name,
			version: info.version,
			directDeps: info.directDeps,
			transitiveDeps: info.transitiveDeps,
		};
	}

	console.log('Environment:', process.version, os.platform(), os.release(), os.arch(), '|', os.cpus()[0].model);
	console.log('Loadavg start:', loadavgStart.join(', '));
	console.log('Packages:', JSON.stringify(pkgSummary));

	const httpTargets = ['nodehttp-custom', 'nodehttp-native', 'node-http'];
	if (rivals.fastify) httpTargets.push('fastify');
	if (rivals.hono) httpTargets.push('hono');
	if (rivals.express) httpTargets.push('express');

	const wsTargets = ['nodehttp-custom', 'nodehttp-native'];
	if (rivals.ws) wsTargets.push('ws');

	const httpBenches = [
		{ id: 'a', name: 'Bench A: Plaintext GET /ping', path: '/ping', expectBody: 'ok' },
		{
			id: 'b',
			name: 'Bench B: JSON GET /json',
			path: '/json',
			expectBody: '{"hello":"world","ok":true}',
		},
		{
			id: 'c',
			name: 'Bench C: 20 routes + wildcard (GET /route-19)',
			path: '/route-19',
			expectBody: 'route-19',
		},
		{
			id: 'd',
			name: 'Bench D: Static 4 KiB HTML (/index.html)',
			path: '/index.html',
			expectMinLen: 3500,
		},
	];

	const results = {
		meta: {
			timestamp: new Date().toISOString(),
			date: new Date().toISOString().slice(0, 10),
			nodeVersion: process.version,
			kernel: os.release(),
			platform: `${os.platform()} ${os.release()} ${os.arch()}`,
			cpuModel: os.cpus()[0].model,
			cpuCount: os.cpus().length,
			loadavgStart,
			loadavgEnd: null,
			staticFileBytes: fs.statSync(INDEX_FILE).size,
			packages: pkgSummary,
			config: {
				rounds: opts.rounds,
				connections: opts.connections,
				httpWarmup: HTTP_WARMUP,
				httpReqs: opts.httpReqs,
				httpMaxDurationMs: HTTP_MAX_DURATION_MS,
				wsWarmup: WS_WARMUP,
				wsMsgs: opts.wsMsgs,
				wsPayloadBytes: WS_PAYLOAD_BYTES,
				subBenchTimeoutMs: SUB_BENCH_TIMEOUT_MS,
			},
			totalWallSeconds: 0,
		},
		http: {},
		ws: null,
	};

	for (const bench of httpBenches) {
		console.log(`\n=== ${bench.name} ===`);
		results.http[bench.id] = { name: bench.name, path: bench.path, targets: {}, rounds: [] };
		for (const t of httpTargets) results.http[bench.id].targets[t] = { rounds: [] };

		const servers = Object.fromEntries(
			await Promise.all(httpTargets.map(async (t) => [t, await spawnServer(t, bench.id)]))
		);
		try {
			for (let r = 0; r < opts.rounds; r++) {
				const order = rotate(httpTargets, r * 2);
				const loadStart = currentLoadavg();
				console.log(`Round ${r + 1}/${opts.rounds} (load ${loadStart[0]}) order: ${order.join(', ')}`);

				for (const target of order) {
					const srv = servers[target];
					if (r === 0) {
						const v = await verifyHttp(srv.port, bench.path);
						if (v.status !== 200) throw new Error(`${target} returned HTTP ${v.status}`);
						if (bench.expectBody && v.body.toString('utf8') !== bench.expectBody) {
							throw new Error(`${target} body mismatch: ${v.body.toString('utf8')}`);
						}
						if (bench.expectMinLen && v.body.length < bench.expectMinLen) {
							throw new Error(`${target} body too short: ${v.body.length}`);
						}
					}
					const m = await runHttpCounted({
						port: srv.port,
						reqPath: bench.path,
						connections: opts.connections,
						warmupReqs: HTTP_WARMUP,
						targetReqs: opts.httpReqs,
						timeoutMs: SUB_BENCH_TIMEOUT_MS,
						maxDurationMs: HTTP_MAX_DURATION_MS,
					});
					results.http[bench.id].targets[target].rounds.push(m);
					console.log(
						`  ${target.padEnd(16)} ${Math.round(m.reqPerSec).toLocaleString('en-US').padStart(8)} req/s (${m.completed} reqs) | p50=${m.p50Ms.toFixed(2)}ms p99=${m.p99Ms.toFixed(2)}ms | err=${m.errors}`
					);
				}

				results.http[bench.id].rounds.push({
					round: r + 1,
					order,
					loadavgStart: loadStart,
					loadavgEnd: currentLoadavg(),
				});
			}
		} finally {
			await Promise.all(Object.values(servers).map((s) => s.stop(400)));
		}

		for (const t of httpTargets) {
			const rs = results.http[bench.id].targets[t].rounds;
			results.http[bench.id].targets[t].medianReqPerSec = Number(
				median(rs.map((x) => x.reqPerSec)).toFixed(1)
			);
			results.http[bench.id].targets[t].medianP50Ms = Number(
				median(rs.map((x) => x.p50Ms)).toFixed(3)
			);
			results.http[bench.id].targets[t].medianP99Ms = Number(
				median(rs.map((x) => x.p99Ms)).toFixed(3)
			);
			results.http[bench.id].targets[t].totalErrors = rs.reduce((a, x) => a + x.errors, 0);
		}
	}

	if (rivals.ws) {
		const { WebSocket } = require(rivals.ws.dir);
		console.log(`\n=== Bench E: WebSocket echo (${opts.wsMsgs} x ${WS_PAYLOAD_BYTES}B) ===`);
		results.ws = { name: `Bench E: WebSocket echo (${opts.wsMsgs} x 1 KiB)`, targets: {}, rounds: [] };
		for (const t of wsTargets) results.ws.targets[t] = { rounds: [] };

		const wsServers = Object.fromEntries(
			await Promise.all(wsTargets.map(async (t) => [t, await spawnServer(t, 'e')]))
		);
		try {
			for (let r = 0; r < opts.rounds; r++) {
				const order = rotate(wsTargets, r);
				const loadStart = currentLoadavg();
				console.log(`Round ${r + 1}/${opts.rounds} (load ${loadStart[0]}) order: ${order.join(', ')}`);

				for (const target of order) {
					const srv = wsServers[target];
					const m = await runWsCounted({
						port: srv.port,
						WebSocketCtor: WebSocket,
						payloadBytes: WS_PAYLOAD_BYTES,
						connections: opts.connections,
						warmupMsgs: WS_WARMUP,
						targetMsgs: opts.wsMsgs,
						timeoutMs: SUB_BENCH_TIMEOUT_MS,
					});
					results.ws.targets[target].rounds.push(m);
					console.log(
						`  ${target.padEnd(16)} ${Math.round(m.msgPerSec).toLocaleString('en-US').padStart(8)} msg/s (${m.mibPerSec.toFixed(1)} MiB/s) | p50=${m.p50Ms.toFixed(2)}ms p99=${m.p99Ms.toFixed(2)}ms | err=${m.errors}`
					);
				}

				results.ws.rounds.push({
					round: r + 1,
					order,
					loadavgStart: loadStart,
					loadavgEnd: currentLoadavg(),
				});
			}
		} finally {
			await Promise.all(Object.values(wsServers).map((s) => s.stop(400)));
		}

		for (const t of wsTargets) {
			const rs = results.ws.targets[t].rounds;
			results.ws.targets[t].medianMsgPerSec = Number(median(rs.map((x) => x.msgPerSec)).toFixed(1));
			results.ws.targets[t].medianMibPerSec = Number(median(rs.map((x) => x.mibPerSec)).toFixed(2));
			results.ws.targets[t].medianP50Ms = Number(median(rs.map((x) => x.p50Ms)).toFixed(3));
			results.ws.targets[t].medianP99Ms = Number(median(rs.map((x) => x.p99Ms)).toFixed(3));
			results.ws.targets[t].totalErrors = rs.reduce((a, x) => a + x.errors, 0);
		}
	}

	results.meta.loadavgEnd = currentLoadavg();
	results.meta.totalWallSeconds = Number(((performance.now() - t0) / 1000).toFixed(2));
	fs.mkdirSync(path.dirname(opts.out), { recursive: true });
	fs.writeFileSync(opts.out, JSON.stringify(results, null, 2) + '\n');
	console.log(`\nLoadavg end: ${results.meta.loadavgEnd.join(', ')}`);
	console.log(`Saved ${opts.out} in ${results.meta.totalWallSeconds}s`);
}

const opts = parseArgs(process.argv.slice(2));
if (opts.serve) {
	runServerMode(opts.target, opts.bench).catch((err) => {
		console.error(err);
		process.exit(1);
	});
} else {
	main(opts).catch((err) => {
		console.error(err);
		process.exit(1);
	});
}
