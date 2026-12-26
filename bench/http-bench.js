'use strict';

const http = require('node:http');
const os = require('node:os');
const { performance } = require('node:perf_hooks');
const reader = require('../reader');

function formatOps(opsPerSec) {
	return Math.round(opsPerSec).toLocaleString('en-US');
}

function formatLoad() {
	return os.loadavg().map((n) => n.toFixed(2)).join(' ');
}

function benchSync(label, iterations, fn) {
	// Warmup
	const warmup = Math.min(2000, Math.floor(iterations / 10));
	for (let i = 0; i < warmup; i++) fn(i);

	const start = performance.now();
	for (let i = 0; i < iterations; i++) fn(i);
	const elapsedMs = performance.now() - start;
	const opsPerSec = (iterations / elapsedMs) * 1000;

	console.log(`${label}: ${formatOps(opsPerSec)} ops/sec (${elapsedMs.toFixed(1)} ms for ${iterations} ops)`);
	return { label, opsPerSec, elapsedMs };
}

function httpGet(agent, port, path) {
	return new Promise((resolve, reject) => {
		const req = http.request(
			{ host: '127.0.0.1', port, path, method: 'GET', agent },
			(res) => {
				res.resume();
				res.on('end', () => resolve(res.statusCode));
			}
		);
		req.on('error', reject);
		req.end();
	});
}

async function measureLoopback(port, requests, concurrency) {
	const agent = new http.Agent({ keepAlive: true, maxSockets: concurrency });
	let completed = 0;
	let next = 0;

	// Warmup
	for (let i = 0; i < Math.min(50, requests); i++) {
		await httpGet(agent, port, '/ping');
	}

	const start = performance.now();
	async function worker() {
		while (true) {
			const idx = next++;
			if (idx >= requests) return;
			const status = await httpGet(agent, port, '/ping');
			if (status !== 200) {
				throw new Error(`Unexpected status ${status}`);
			}
			completed++;
		}
	}

	await Promise.all(Array.from({ length: concurrency }, () => worker()));
	const elapsedMs = performance.now() - start;
	agent.destroy();

	return {
		completed,
		elapsedMs,
		reqPerSec: (completed / elapsedMs) * 1000,
	};
}

async function runNodeHttpServer() {
	const server = http.createServer((req, res) => {
		res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': 2 });
		res.end('ok');
	});
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	return {
		port: server.address().port,
		close: () => new Promise((resolve) => server.close(resolve)),
	};
}

async function tryRunNodehttpServer() {
	let nodehttp;
	try {
		nodehttp = require('../index');
	} catch (err) {
		return { skipped: true, reason: err.message };
	}

	try {
		const app = new nodehttp.Server({ listen: false });
		app.get('/ping', (req, res) => {
			res.send('ok');
		});
		const server = app.server;
		await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
		return {
			skipped: false,
			port: server.address().port,
			close: () => new Promise((resolve) => server.close(resolve)),
		};
	} catch (err) {
		return { skipped: true, reason: err.message };
	}
}

async function main() {
	console.log(`nodehttp bench | node ${process.version} | loadavg: ${formatLoad()}`);
	console.log('');

	const rawRequest = Buffer.from(
		'GET /api/items?limit=20&offset=0 HTTP/1.1\r\n' +
		'Host: 127.0.0.1:8080\r\n' +
		'User-Agent: nodehttp-bench/1.0\r\n' +
		'Accept: application/json\r\n' +
		'Connection: keep-alive\r\n\r\n'
	);

	const rawResponse = Buffer.from(
		'HTTP/1.1 200 OK\r\n' +
		'Content-Type: application/json\r\n' +
		'Content-Length: 15\r\n' +
		'Connection: keep-alive\r\n\r\n' +
		'{"status":"ok"}'
	);

	benchSync('reader.read_request', 50000, () => reader.read_request(rawRequest));
	benchSync('reader.read_response', 50000, () => reader.read_response(rawResponse));

	const paths = ['/api/items', '/static/app.js', '/users/42/profile', '/health'];
	const matchExact = '/health';
	benchSync('reader.test_strex (exact)', 200000, (i) => {
		reader.test_strex(paths[i & 3], matchExact);
	});
	benchSync('reader.test_strex (wildcard)', 200000, (i) => {
		reader.test_strex(paths[i & 3], '/api/*');
	});
	benchSync('reader.test_strex (string USE)', 200000, (i) => {
		reader.test_strex(paths[i & 3], '/api/', 'USE');
	});

	console.log('');
	const rounds = 2;
	const requestsPerRound = 1000;
	const concurrency = 16;

	const nodeHttpTarget = await runNodeHttpServer();
	const nodehttpTarget = await tryRunNodehttpServer();

	try {
		if (nodehttpTarget.skipped) {
			console.log(`nodehttp loopback: skipped (${nodehttpTarget.reason})`);
		}

		for (let round = 1; round <= rounds; round++) {
			const baseline = await measureLoopback(nodeHttpTarget.port, requestsPerRound, concurrency);
			console.log(
				`round ${round} node:http loopback: ${formatOps(baseline.reqPerSec)} req/sec ` +
				`(${baseline.elapsedMs.toFixed(1)} ms, loadavg: ${formatLoad()})`
			);

			if (!nodehttpTarget.skipped) {
				const nh = await measureLoopback(nodehttpTarget.port, requestsPerRound, concurrency);
				console.log(
					`round ${round} nodehttp loopback:  ${formatOps(nh.reqPerSec)} req/sec ` +
					`(${nh.elapsedMs.toFixed(1)} ms, loadavg: ${formatLoad()})`
				);
			}
		}
	} finally {
		await nodeHttpTarget.close();
		if (!nodehttpTarget.skipped) {
			await nodehttpTarget.close();
		}
	}
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
