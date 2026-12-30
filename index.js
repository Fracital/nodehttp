// nodehttp
'use strict';
var tls = require('tls'),
	net = require('net'),
	util = require('util'),
	http = require('http'),
	https = require('https'),
	events = require('events'),
	reader = require('./reader'),
	WebSocketRequest = require('./lib/WebSocketRequest');

function escape_html(value){
	return String(value)
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}

function parse_ipv4(ip){
	var parts = ip.split('.');
	if(parts.length !== 4)return null;

	var value = 0;
	for(var i = 0; i < 4; i++){
		if(!/^\d+$/.test(parts[i]))return null;
		var octet = Number(parts[i]);
		if(octet < 0 || octet > 255)return null;
		value = (value * 256) + octet;
	}
	return value;
}

function expand_ipv6(ip){
	var zone_idx = ip.indexOf('%');
	if(zone_idx !== -1)ip = ip.slice(0, zone_idx);

	var halves = ip.split('::');
	if(halves.length > 2)return null;

	var left = halves[0] ? halves[0].split(':') : [],
		right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];

	function expand_side(side){
		var out = [];
		for(var i = 0; i < side.length; i++){
			var part = side[i];
			if(part.includes('.')){
				if(i !== side.length - 1)return null;
				var v4 = parse_ipv4(part);
				if(v4 === null)return null;
				out.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
			}else{
				if(!/^[0-9a-fA-F]{1,4}$/.test(part))return null;
				out.push(parseInt(part, 16));
			}
		}
		return out;
	}

	var left_groups = expand_side(left),
		right_groups = expand_side(right);
	if(!left_groups || !right_groups)return null;

	if(halves.length === 2){
		var missing = 8 - (left_groups.length + right_groups.length);
		if(missing < 0)return null;
		return left_groups.concat(new Array(missing).fill(0), right_groups);
	}

	return left_groups.length === 8 ? left_groups : null;
}

function parse_ip(ip){
	if(typeof ip !== 'string')return null;
	var clean = ip.trim();
	var family = net.isIP(clean);

	if(family === 4){
		var v4 = parse_ipv4(clean);
		return v4 === null ? null : { family: 4, value: BigInt(v4), v4: v4 };
	}

	if(family === 6){
		var groups = expand_ipv6(clean);
		if(!groups)return null;

		var value = 0n;
		for(var i = 0; i < 8; i++){
			value = (value << 16n) | BigInt(groups[i]);
		}

		var is_mapped = groups[0] === 0 && groups[1] === 0 && groups[2] === 0 &&
			groups[3] === 0 && groups[4] === 0 && groups[5] === 0xffff;
		var mapped_v4 = is_mapped ? ((groups[6] * 65536) + groups[7]) : null;

		return { family: 6, value: value, v4: mapped_v4 };
	}

	return null;
}

function matches_cidr(ip_info, rule){
	if(!ip_info || typeof rule !== 'string')return false;
	var trimmed = rule.trim();
	if(!trimmed)return false;

	var slash = trimmed.indexOf('/'),
		addr_str = slash === -1 ? trimmed : trimmed.slice(0, slash),
		prefix_str = slash === -1 ? null : trimmed.slice(slash + 1);

	var rule_info = parse_ip(addr_str);
	if(!rule_info)return false;

	var bits = rule_info.family === 4 ? 32 : 128,
		prefix = bits;

	if(prefix_str !== null){
		if(!/^\d+$/.test(prefix_str))return false;
		prefix = Number(prefix_str);
		if(prefix < 0 || prefix > bits)return false;
	}

	if(ip_info.family === 4 && rule_info.family === 4){
		if(prefix === 0)return true;
		var shift4 = BigInt(32 - prefix);
		return (ip_info.value >> shift4) === (rule_info.value >> shift4);
	}

	if(ip_info.family === 6 && rule_info.family === 6){
		if(prefix === 0)return true;
		var shift6 = BigInt(128 - prefix);
		return (ip_info.value >> shift6) === (rule_info.value >> shift6);
	}

	// Cross-family matching for IPv4-mapped IPv6 addresses (::ffff:a.b.c.d)
	if(ip_info.family === 6 && ip_info.v4 !== null && rule_info.family === 4){
		if(prefix === 0)return true;
		var shift_m4 = BigInt(32 - prefix);
		return (BigInt(ip_info.v4) >> shift_m4) === (rule_info.value >> shift_m4);
	}

	if(ip_info.family === 4 && rule_info.family === 6 && rule_info.v4 !== null){
		if(prefix < 96)return false;
		var effective_prefix = prefix - 96;
		if(effective_prefix === 0)return true;
		var shift_m6 = BigInt(32 - effective_prefix);
		return (ip_info.value >> shift_m6) === (BigInt(rule_info.v4) >> shift_m6);
	}

	return false;
}

function expand_trust_proxy(config){
	var raw = config.trust_proxy;
	if(raw === undefined || raw === null || (Array.isArray(raw) && !raw.length && config['trust-proxy'] !== undefined)){
		raw = config['trust-proxy'];
	}

	if(raw === true)return true;
	if(!raw)return [];

	var list = Array.isArray(raw) ? raw : [ raw ],
		rules = [];

	for(var i = 0; i < list.length; i++){
		var entry = list[i];
		if(typeof entry !== 'string')continue;
		if(Object.prototype.hasOwnProperty.call(Request.proxy_preset, entry)){
			rules.push(...Request.proxy_preset[entry]);
		}else{
			rules.push(entry);
		}
	}

	return rules;
}

function is_trusted_proxy(ip, config){
	var rules = expand_trust_proxy(config);
	if(rules === true)return true;
	if(!rules.length || !ip)return false;

	var ip_info = parse_ip(ip);
	if(!ip_info)return false;

	for(var i = 0; i < rules.length; i++){
		if(matches_cidr(ip_info, rules[i]))return true;
	}

	return false;
}

function get_header_ci(headers, target){
	if(!headers || typeof headers !== 'object')return undefined;
	var lower = target.toLowerCase();
	if(Object.prototype.hasOwnProperty.call(headers, lower))return headers[lower];

	var keys = Object.keys(headers);
	for(var i = 0; i < keys.length; i++){
		if(keys[i].toLowerCase() === lower)return headers[keys[i]];
	}
	return undefined;
}

class Request extends events {
	constructor(server, data){
		super();

		this.headers = data.headers || {};
		this.server = server;
		this.method = data.method;
		this.version = data.http;
		this.protocol = data.encrypted ? 'https:' : 'http:';
		this.secure = this.protocol === 'https:';
		this.ip = data.remoteAddress;
		this.body = data.body;
		this.connection = this.headers.connection;

		var trusted = is_trusted_proxy(this.ip, this.server.config);

		this.forwarded = {
			host: this.headers['host'] || 'unknown',
			ips: [],
			ip: this.ip,
			protocol: this.protocol,
			trust: trusted,
		};

		if(trusted){
			if(this.headers['x-forwarded-for']){
				this.forwarded.ips = String(this.headers['x-forwarded-for'])
					.split(',')
					.map(part => part.trim())
					.filter(Boolean);
			}

			if(this.headers['x-forwarded-proto']){
				this.forwarded.protocol = String(this.headers['x-forwarded-proto']).split(',')[0].trim();
			}

			if(this.headers['x-forwarded-host']){
				this.forwarded.host = String(this.headers['x-forwarded-host']).split(',')[0].trim();
			}

			if(this.headers['cf-connecting-ip']){
				this.forwarded.ips.push(String(this.headers['cf-connecting-ip']).trim());
			}else if(this.headers['x-real-ip']){
				this.forwarded.ips.push(String(this.headers['x-real-ip']).trim());
			}

			this.forwarded.ip = this.forwarded.ips[this.forwarded.ips.length - 1] || this.ip;
		}

		this.url = data.url;

		if(this.headers['content-type']){
			var content_type = String(this.headers['content-type']).split(';')[0].trim().toLowerCase();
			switch(content_type){
				case'text/plain':
					this.body = this.body.toString();
					break;
				case'application/json':
					try{
						this.body = JSON.parse(this.body);
					}catch(err){
						this.body = {};
					}
					break;
				case'application/x-www-form-urlencoded':
					this.body = Object.fromEntries([...new URLSearchParams(this.body.toString()).entries()]);
					break;
			}
		}
	}
}

class Response extends events {
	constructor(request, socket){
		super();

		this.socket = socket;
		this.request = request;
		this.headers = {};
		this.version = this.request.version;
		this.head_sent = false;
		this.body_sent = false;

		this[reader.http_impl] = {
			status: 200,
			message: 'OK',
		};

		if(this.version == 1.1){
			this.headers['transfer-encoding'] = this[reader.http_impl].transfer_encoding = 'chunked';
			this.headers.connection = this[reader.http_impl].connection = 'keep-alive';
			this.headers['keep-alive'] = 'timeout=' + (this.request.server.config.keep_alive.timeout / 1000);
		}else if(this.version == 1){
			this.write_buffers = [];
		}
	}
	write_head(status, headers = this.headers){
		if(this.head_sent)throw new Error('Response headers already sent');
		this.head_sent = true;

		this[reader.http_impl].status = status;
		if(!this[reader.http_impl].message){
			this[reader.http_impl].message = reader.status_codes[status] || 'OK';
		}

		this[reader.http_impl].connection = get_header_ci(headers, 'connection');
		this[reader.http_impl].content_length = get_header_ci(headers, 'content-length');
		this[reader.http_impl].transfer_encoding = get_header_ci(headers, 'transfer-encoding');

		var header_lines = '';
		var keys = Object.keys(headers);
		for(var i = 0; i < keys.length; i++){
			var header = keys[i],
				value = headers[header];
			if(Array.isArray(value)){
				for(var j = 0; j < value.length; j++){
					header_lines += header + ': ' + value[j] + '\r\n';
				}
			}else{
				header_lines += header + ': ' + value + '\r\n';
			}
		}

		this.socket.write(`HTTP/${this.version == 1 ? '1.0' : '1.1'} ${status} ${this[reader.http_impl].message}\r\n${header_lines}\r\n`);
	}
	status(code, message){
		this[reader.http_impl].status = code;
		this[reader.http_impl].message = message || (reader.status_codes[code] ? reader.status_codes[code] : 'OK');
	}
	error(code, message, title){
		var status_text = reader.status_codes[code] || '',
			heading = escape_html(status_text ? code + ' ' + status_text : String(code)),
			page_title = escape_html(title !== undefined ? title : (status_text ? code + ' ' + status_text : String(code)));

		this.status(code);
		this.headers['content-type'] = 'text/html';

		if(message !== undefined && message !== null && message !== ''){
			var formatted = escape_html(util.format(message));
			if(message instanceof Error)formatted = '<pre>' + formatted + '</pre>';
			this.end(`<!doctype html><html><head><title>${page_title}</title></head><body><h1>${heading}</h1><hr><p>${formatted}</p></body></html>`);
		}else{
			this.end(`<!doctype html><html><head><title>${page_title}</title></head><body><center><h1>${heading}</h1><hr>nodehttp</center></body></html>`);
		}
	}
	write(data){
		if(this.body_sent)throw new Error('Response ended');
		if(typeof data !== 'string' && !Buffer.isBuffer(data))throw new TypeError('Data must be a string or buffer');

		var byte_len = typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength;
		if(!byte_len)return this;

		if(this.version == 1){
			this.write_buffers.push(Buffer.isBuffer(data) ? data : Buffer.from(data));
			return this;
		}

		if(!this.head_sent)this.write_head(this[reader.http_impl].status, this.headers);

		if(String(this[reader.http_impl].transfer_encoding || '').toLowerCase() === 'chunked'){
			if(typeof data === 'string'){
				this.socket.write(byte_len.toString(16) + '\r\n' + data + '\r\n');
			}else{
				if(this.socket.cork)this.socket.cork();
				this.socket.write(byte_len.toString(16) + '\r\n');
				this.socket.write(data);
				this.socket.write('\r\n');
				if(this.socket.uncork)this.socket.uncork();
			}
		}else{
			this.socket.write(data);
		}

		return this;
	}
	end(data){
		if(this.body_sent)throw new Error('Response ended');

		if(this.version == 1){
			if(typeof data !== 'undefined')this.write(data);

			var payload = this.write_buffers.length === 0
				? Buffer.alloc(0)
				: (this.write_buffers.length === 1 ? this.write_buffers[0] : Buffer.concat(this.write_buffers));
			delete this.write_buffers;

			this.headers['content-length'] = payload.byteLength;
			if(!this.head_sent)this.write_head(this[reader.http_impl].status, this.headers);

			this.body_sent = true;
			this.socket.end(payload);
			this.emit('end');
			return this;
		}

		var corked = typeof this.socket.cork === 'function';
		if(corked)this.socket.cork();
		try{
			if(!this.head_sent)this.write_head(this[reader.http_impl].status, this.headers);
			if(typeof data !== 'undefined')this.write(data);

			var res_conn = String(this[reader.http_impl].connection || '').toLowerCase(),
				req_conn = String(this.request.connection || '').toLowerCase(),
				keep_alive = res_conn !== 'close' && req_conn !== 'close',
				is_chunked = String(this[reader.http_impl].transfer_encoding || '').toLowerCase() === 'chunked';

			if(is_chunked){
				if(keep_alive)this.socket.write('0\r\n\r\n');
				else this.socket.end('0\r\n\r\n');
			}else if(this[reader.http_impl].content_length == null && keep_alive){
				throw new Error('No content-length specified');
			}else if(!keep_alive){
				this.socket.end();
			}
		}finally{
			if(corked)this.socket.uncork();
		}

		this.body_sent = true;
		this.emit('end');
		return this;
	}
}

class HTTPNativeRequest {

}

class HTTPExpressRequest {

}

class HTTPExpressResponse {

}

HTTPNativeRequest.read_data = request => {
	var chunks = [],
		byte_length = 0,
		result = {
			headers: request.headers,
			url: request.url,
			method: request.method,
			errors: [],
			http: request.httpVersion === '1.0' ? 1 : 1.1,
			remoteAddress: request.socket && request.socket.remoteAddress,
			encrypted: Boolean(request.socket && request.socket.encrypted),
			body_too_large: false,
		};

	return new Promise(resolve => {
		var done = false;

		var finish = () => {
			if(done)return;
			done = true;
			request.off('data', data_listen);
			request.off('end', finish);
			request.off('aborted', finish);
			request.off('error', error_listen);
			result.body = chunks.length === 0
				? Buffer.alloc(0)
				: (chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, byte_length));
			chunks = null;
			resolve(result);
		};

		var error_listen = err => {
			result.errors.push(err && err.message ? err.message : 'Request stream error');
			finish();
		};

		var data_listen = chunk => {
			var buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
			byte_length += buf.byteLength;

			if(byte_length > reader.max_body){
				result.errors.push('Max body size (' + reader.max_body + ' bytes) exceeded');
				result.body_too_large = true;
				request.off('data', data_listen);
				request.off('end', finish);
				request.off('aborted', finish);
				request.off('error', error_listen);
				done = true;
				chunks = null;
				result.body = Buffer.alloc(0);
				resolve(result);
				return;
			}

			chunks.push(buf);
		};

		request.on('data', data_listen);
		request.once('end', finish);
		request.once('aborted', finish);
		request.once('error', error_listen);
	});
};

Request.proxy_preset = {
	loopback: [ '127.0.0.1/8', '::1/128' ],
	linklocal: [ '169.254.0.0/16', 'fe80::/10' ],
	uniquelocal: [ '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', 'fc00::/7' ],
};

class Router extends events {
	constructor(){
		super();

		this.routes = [];
		this.aliases = new Map();
	}
	/**
	* Route a request
	* @param {Object} request - Server request
	* @param {Object} response - Server response
	*/
	async route(request, response, index = 0, err){
		var req_path = reader.pathname(request.url);

		if(index === 0 && this.aliases.has(req_path)){
			var target = this.aliases.get(req_path),
				query_idx = request.url.indexOf('?');
			request.url = query_idx !== -1 && !target.includes('?') ? target + request.url.slice(query_idx) : target;
			req_path = reader.pathname(request.url);
		}

		var conn_hdr = String(request.headers['connection'] || ''),
			upgrade_hdr = String(request.headers['upgrade'] || '').toLowerCase(),
			is_ws = request.method === 'GET' && /\bupgrade\b/i.test(conn_hdr) && upgrade_hdr === 'websocket',
			req_method = is_ws ? 'WS' : request.method,
			end = -1;

		for(var i = index; i < this.routes.length; i++){
			var candidate = this.routes[i];
			if(is_ws && candidate.method !== 'WS')continue;
			if(!is_ws && candidate.method !== '*' && candidate.method !== req_method && (req_method !== 'HEAD' || candidate.method !== 'GET'))continue;

			var matched = candidate.matcher
				? candidate.matcher(req_path)
				: reader.test_strex(req_path, candidate.path, candidate.type);
			if(matched){
				end = i;
				break;
			}
		}

		if(end !== -1 && this.routes[end]){
			var matched_route = this.routes[end];
			request.route = matched_route;

			var next = next_err => {
					if(response.body_sent)return;
					return this.route(request, response, end + 1, next_err);
				},
				wrap_req = new matched_route.wrap.request(request),
				wrap_res = new matched_route.wrap.response(response);

			wrap_res.request = wrap_req;
			wrap_req.response = wrap_res;

			try{
				if(is_ws){
					var ws_req = new WebSocketRequest(response instanceof NativeResponseInterface ? response.socket.socket : response.socket, {
							headers: request.headers,
							url: request.url,
						}, { assembleFragments: true }),
						req_wrap = new exports.wrap.nodehttp.request(request);

					ws_req.readHandshake();

					var connection = ws_req.accept();

					req_wrap.send = connection.send.bind(connection);
					req_wrap.close = connection.close.bind(connection);
					connection.on('message', data => req_wrap.emit('message', data.type == 'utf8' ? Buffer.from(data.utf8Data) : data.binaryData));
					connection.on('close', req_wrap.emit.bind(req_wrap, 'close'));
					connection.on('drain', req_wrap.emit.bind(req_wrap, 'drain'));
					connection.on('pause', req_wrap.emit.bind(req_wrap, 'pause'));
					connection.on('resume', req_wrap.emit.bind(req_wrap, 'resume'));

					return await matched_route.callback(req_wrap);
				}

				await matched_route.callback(wrap_req, wrap_res, next);
			}catch(route_err){
				console.error('nodehttp caught:');
				console.error(route_err);
				return next(route_err);
			}
		}else if(!response.body_sent && !response.head_sent){
			response.error(404);
		}
	}
	/**
	* An internal redirect
	* @param {String} path
	* @param {String} alias
	*/
	alias(path, alias){
		this.aliases.set(path, alias);

		return this;
	}
}

class NativeResponseInterface extends Response {
	constructor(request, response){
		super(request, response);
	}
	write_head(status, headers){
		if(this.head_sent)throw new Error('Response headers already sent');
		this.head_sent = true;

		this[reader.http_impl].status = status;
		this.socket.writeHead(status, headers);
	}
	write(data){
		if(this.body_sent)throw new Error('Response ended');
		if(!this.head_sent)this.write_head(this[reader.http_impl].status, this.headers);

		this.socket.write(data);
		return this;
	}
	end(data){
		if(this.body_sent)throw new Error('Response ended');
		if(!this.head_sent)this.write_head(this[reader.http_impl].status, this.headers);
		this.body_sent = true;

		this.socket.end(data);
		this.emit('end');
		return this;
	}
}

// add routes
[ 'WS', [ 'USE', '*' ], [ 'ALL', '*' ] ].concat(reader.methods).forEach(data => {
	var name, method;

	if(Array.isArray(data))name = data[0], method = data[1];
	else name = method = data;

	Router.prototype[name.toLowerCase()] = function(...args){
		var callback = args.find(val => typeof val == 'function');

		if(!callback)throw new Error('Specify a callback');

		var route_path = args.find(val => typeof val == 'string' || val instanceof RegExp);

		this.routes.push({
			method: method,
			type: name,
			path: route_path,
			matcher: reader.compile_route(route_path, name),
			callback: callback,
			wrap: args.find(val => !(val instanceof RegExp) && typeof val == 'object') || exports.wrap.nodehttp,
		});

		return callback;
	};
});

/**
* Server
*/
class Server extends Router {
	/**
	* @param {Object} [config]
	* @param {Number} [config.port] - Port to listen on, defaults to 443 with SSL or 80 otherwise
	* @param {String} [config.address] - IP address to listen on
	* @param {Boolean} [config.log] - If bound events should be logged
	* @param {Boolean} [config.debug] - If debug logs should show in console
	* @param {Boolean} [config.native] - If native http/https modules should be used rather than custom net/tls
	* @param {Array} [config.trust_proxy] - Proxies or CIDR ranges trusted with forwarded headers
	* @param {Object} [config.keep_alive] - Keep-alive settings for custom server mode
	* @param {Number} [config.keep_alive.timeout] - Timeout for sockets in ms
	* @param {Number} [config.keep_alive.requests] - Maximum requests per socket
	*/
	constructor(config = {}){
		super();

		this.debug_trace = [];

		this.config = Object.assign({
			address: '0.0.0.0',
			log: false,
			debug: false,
			trust_proxy: [],
			keep_alive: {
				timeout: 8000,
				requests: 75,
			},
			native: false,
		}, config);

		if(this.config.log)this.once('bound', url => console.log(`Listening on ${url}`));

		this.ssl = typeof this.config.ssl == 'object' && this.config.ssl != null;
		this._sockets = new Set();

		this.config.port = (this.config.port === undefined || this.config.port === null)
			? (this.ssl ? 443 : 80)
			: Number(this.config.port);

		this.server = new (this.config.native ? (this.ssl ? https : http) : (this.ssl ? tls : net)).Server(this.config.ssl, async (socket_or_req, response) => {
			if(this.config.native){
				var raw = await HTTPNativeRequest.read_data(socket_or_req),
					req = new Request(this, raw),
					res = new NativeResponseInterface(req, response);

				if(raw.body_too_large){
					res.error(413, 'Payload Too Large');
					return;
				}

				this.route(req, res);
			}else{
				var socket = socket_or_req,
					id = ~~(Math.random() * 1e7),
					requests = 0,
					timeout = null;

				this._sockets.add(socket);
				// Disable Nagle so multi-write HTTP/1.1 responses do not stall on TCP delayed ACKs.
				if(socket.setNoDelay)socket.setNoDelay(true);

				var schedule_timeout = () => {
					if(timeout)clearTimeout(timeout);
					timeout = setTimeout(() => {
						parser.stop();
						socket.end();
						this.debug(id, 'Timed out, closed');
					}, this.config.keep_alive.timeout);
				};

				var data_cb = chunk => parser.push(chunk);

				var parser = reader.create_request_parser({
					socket: socket,
					max_body: this.config.max_body || reader.max_body,
					on_error: err => {
						if(timeout)clearTimeout(timeout);
						socket.off('data', data_cb);

						var status = err.statusCode || 400,
							msg = reader.status_codes[status] || 'Bad Request',
							body = `<!doctype html><html><head><title>${status} ${escape_html(msg)}</title></head><body><center><h1>${status} ${escape_html(msg)}</h1><hr>nodehttp</center></body></html>`;

						if(!socket.destroyed){
							socket.end(
								`HTTP/1.1 ${status} ${msg}\r\n` +
								`content-type: text/html\r\n` +
								`content-length: ${Buffer.byteLength(body)}\r\n` +
								`connection: close\r\n\r\n` +
								body
							);
						}

						this.debug(id, 'Parse error', status, err.message);
					},
					on_request: data => {
						var conn_hdr = String(data.headers.connection || '').toLowerCase(),
							upgrade_hdr = String(data.headers.upgrade || '').toLowerCase(),
							is_ws = data.method === 'GET' && /\bupgrade\b/.test(conn_hdr) && upgrade_hdr === 'websocket',
							max_reached = requests++ >= this.config.keep_alive.requests;

						if(timeout)clearTimeout(timeout);

						if(is_ws || data.http == 1 || conn_hdr === 'close' || max_reached){
							parser.stop();
							socket.off('data', data_cb);
						}else{
							this.debug(id, 'Timeout paused');
						}

						this.debug(id, 'Received data', `${data.method} ${data.url} HTTP/${data.http} ${data.headers.connection}`);

						var req = new Request(this, data),
							resp = new Response(req, socket);

						if(max_reached){
							resp.headers.connection = 'close';
						}

						resp.on('end', () => {
							if(!is_ws && !socket.destroyed && data.http == 1.1 && conn_hdr !== 'close' && !max_reached){
								schedule_timeout();
								this.debug(id, 'Response sent', 'Timeout refreshed');
							}
						});

						this.route(req, resp);
					},
				});

				schedule_timeout();

				this.debug(id, 'Connected');

				socket.on('error', err => this.debug(id, err));
				socket.on('data', data_cb);
				socket.on('close', () => {
					if(timeout)clearTimeout(timeout);
					parser.stop();
					this._sockets.delete(socket);
					this.debug(id, 'Closed');
				});
			}
		});

		this.server.listen(this.config.port, this.config.address, () => {
			var addr = this.server.address(),
				port = addr && typeof addr === 'object' ? addr.port : this.config.port,
				host = this.config.address === '0.0.0.0' ? '127.0.0.1' : this.config.address,
				is_default = port === (this.ssl ? 443 : 80),
				url = new URL('http' + (this.ssl ? 's' : '') + '://' + host + (port && !is_default ? ':' + port : ''));

			this.emit('bound', url);
		});
	}
	close(){
		return new Promise((resolve, reject) => {
			if(!this.server || !this.server.listening)return resolve();
			if(this.server.closeIdleConnections)this.server.closeIdleConnections();
			if(this._sockets){
				for(var socket of this._sockets){
					socket.destroy();
				}
				this._sockets.clear();
			}
			this.server.close(err => err ? reject(err) : resolve());
		});
	}
	debug(id, ...data){
		this.debug_trace.splice(0, this.debug_trace.length - 5);
		this.debug_trace.push(data);
		if(this.config.debug)console.log('[' + id + ']', data.join(', '));
	}
}

exports.Request = Request;
exports.Response = Response;
exports.Router = Router;
exports.Server = Server;
exports.wrap = {
	nodehttp: require('./nhwrap'),
	express: { request: HTTPExpressRequest, response: HTTPExpressResponse },
};
exports.date = require('./nhwrap/date');
exports.fetch = typeof globalThis.fetch === 'function' ? globalThis.fetch : require('node-fetch');
exports.listing = exports.wrap.nodehttp.listing;
exports.static = exports.wrap.nodehttp.static;
