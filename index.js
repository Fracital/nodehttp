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

var STATUS_LINE_11 = Object.create(null);
var STATUS_LINE_10 = Object.create(null);
for(var status_code in reader.status_codes){
	STATUS_LINE_11[status_code] = 'HTTP/1.1 ' + status_code + ' ' + reader.status_codes[status_code] + '\r\n';
	STATUS_LINE_10[status_code] = 'HTTP/1.0 ' + status_code + ' ' + reader.status_codes[status_code] + '\r\n';
}

var EMPTY_BUF = Buffer.alloc(0);
var COALESCE_MAX_BYTES = 16384;

function escape_html(value){
	return String(value)
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}

function has_invalid_header_name(name){
	var len = name.length;
	if(len === 0)return true;
	for(var i = 0; i < len; i++){
		var c = name.charCodeAt(i);
		if(c === 13 || c === 10 || c === 0 || c === 58)return true;
	}
	return false;
}

function has_invalid_header_value(str){
	for(var i = 0; i < str.length; i++){
		var c = str.charCodeAt(i);
		if(c === 13 || c === 10 || c === 0)return true;
	}
	return false;
}

function has_upgrade_token(conn_hdr){
	if(!conn_hdr)return false;
	var len = conn_hdr.length;
	if(len === 7){
		return conn_hdr === 'upgrade' || conn_hdr === 'Upgrade' || conn_hdr.toLowerCase() === 'upgrade';
	}
	if(len < 7)return false;
	var lower = conn_hdr.toLowerCase();
	var idx = lower.indexOf('upgrade');
	while(idx !== -1){
		var before_ok = idx === 0 || lower.charCodeAt(idx - 1) === 44 || lower.charCodeAt(idx - 1) === 32 || lower.charCodeAt(idx - 1) === 9;
		var after = idx + 7;
		var after_ok = after === len || lower.charCodeAt(after) === 44 || lower.charCodeAt(after) === 32 || lower.charCodeAt(after) === 9;
		if(before_ok && after_ok)return true;
		idx = lower.indexOf('upgrade', idx + 7);
	}
	return false;
}

function is_websocket_upgrade(headers, method){
	if(headers.upgrade === undefined || method !== 'GET')return false;
	var upg = headers.upgrade;
	if(typeof upg !== 'string')upg = String(upg);
	if(upg !== 'websocket' && upg.toLowerCase() !== 'websocket')return false;
	return has_upgrade_token(String(headers.connection || ''));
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
		return v4 === null ? null : { family: 4, v4: v4 };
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

var cidr_cache = new Map();
var MAX_CIDR_CACHE = 512;

function compile_cidr(rule){
	if(typeof rule !== 'string')return null;
	var trimmed = rule.trim();
	if(!trimmed)return null;
	if(cidr_cache.has(trimmed))return cidr_cache.get(trimmed);

	var slash = trimmed.indexOf('/'),
		addr_str = slash === -1 ? trimmed : trimmed.slice(0, slash),
		prefix_str = slash === -1 ? null : trimmed.slice(slash + 1);

	var rule_info = parse_ip(addr_str);
	if(!rule_info)return null;

	var bits = rule_info.family === 4 ? 32 : 128,
		prefix = bits;

	if(prefix_str !== null){
		if(!/^\d+$/.test(prefix_str))return null;
		prefix = Number(prefix_str);
		if(prefix < 0 || prefix > bits)return null;
	}

	var compiled;
	if(rule_info.family === 4){
		var mask4 = prefix === 0 ? 0 : ((0xffffffff << (32 - prefix)) >>> 0);
		compiled = {
			family: 4,
			prefix: prefix,
			mask4: mask4,
			masked4: (rule_info.v4 & mask4) >>> 0,
		};
	}else{
		var shift6 = BigInt(128 - prefix);
		var eff_prefix = prefix >= 96 ? prefix - 96 : -1;
		var mask_m6 = eff_prefix > 0 ? ((0xffffffff << (32 - eff_prefix)) >>> 0) : 0;
		compiled = {
			family: 6,
			prefix: prefix,
			shift6: shift6,
			masked6: prefix === 0 ? 0n : (rule_info.value >> shift6),
			v4: rule_info.v4,
			eff_prefix: eff_prefix,
			mask_m6: mask_m6,
			masked_m6: rule_info.v4 !== null && eff_prefix > 0 ? ((rule_info.v4 & mask_m6) >>> 0) : 0,
		};
	}

	if(cidr_cache.size >= MAX_CIDR_CACHE)cidr_cache.clear();
	cidr_cache.set(trimmed, compiled);
	return compiled;
}

function matches_compiled_cidr(ip_info, compiled){
	if(ip_info.family === 4 && compiled.family === 4){
		if(compiled.prefix === 0)return true;
		return ((ip_info.v4 & compiled.mask4) >>> 0) === compiled.masked4;
	}

	if(ip_info.family === 6 && compiled.family === 6){
		if(compiled.prefix === 0)return true;
		return (ip_info.value >> compiled.shift6) === compiled.masked6;
	}

	// Cross-family matching for IPv4-mapped IPv6 addresses (::ffff:a.b.c.d)
	if(ip_info.family === 6 && ip_info.v4 !== null && compiled.family === 4){
		if(compiled.prefix === 0)return true;
		return ((ip_info.v4 & compiled.mask4) >>> 0) === compiled.masked4;
	}

	if(ip_info.family === 4 && compiled.family === 6 && compiled.v4 !== null){
		if(compiled.eff_prefix < 0)return false;
		if(compiled.eff_prefix === 0)return true;
		return ((ip_info.v4 & compiled.mask_m6) >>> 0) === compiled.masked_m6;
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

function compile_trust_proxy(config){
	var rules = expand_trust_proxy(config);
	if(rules === true)return true;
	if(!rules.length)return [];

	var compiled = [];
	for(var i = 0; i < rules.length; i++){
		var entry = compile_cidr(rules[i]);
		if(entry)compiled.push(entry);
	}
	return compiled;
}

function get_compiled_trust_proxy(server){
	var config = server && server.config;
	if(!config)return [];

	if(
		server._trust_proxy_compiled !== undefined &&
		config.trust_proxy === server._trust_proxy_raw &&
		config['trust-proxy'] === server._trust_proxy_dash_raw
	){
		return server._trust_proxy_compiled;
	}

	var compiled = compile_trust_proxy(config);
	server._trust_proxy_raw = config.trust_proxy;
	server._trust_proxy_dash_raw = config['trust-proxy'];
	server._trust_proxy_compiled = compiled;
	return compiled;
}

function is_trusted_proxy_compiled(ip, compiled){
	if(compiled === true)return true;
	if(!compiled.length || !ip)return false;

	var ip_info = parse_ip(ip);
	if(!ip_info)return false;

	for(var i = 0; i < compiled.length; i++){
		if(matches_compiled_cidr(ip_info, compiled[i]))return true;
	}

	return false;
}

function has_header_ci(headers, lower){
	if(headers[lower] !== undefined)return true;
	var target_len = lower.length;
	for(var k in headers){
		if(k.length === target_len && k.toLowerCase() === lower)return true;
	}
	return false;
}

class Forwarded {
	constructor(host, ip, protocol, trust){
		this.host = host;
		this._ips = null;
		this.ip = ip;
		this.protocol = protocol;
		this.trust = trust;
	}
	get ips(){
		if(this._ips === null)this._ips = [];
		return this._ips;
	}
	set ips(val){
		this._ips = val;
	}
}

class Request extends events {
	constructor(server, data){
		super();

		var headers = data.headers || Object.create(null);
		this.headers = headers;
		this.server = server;
		this.method = data.method;
		this.version = data.http;
		this.protocol = data.encrypted ? 'https:' : 'http:';
		this.secure = this.protocol === 'https:';
		this.ip = data.remoteAddress;
		this.body = data.body;
		this.connection = headers.connection;

		var compiled_tp = get_compiled_trust_proxy(this.server);
		var trusted = compiled_tp === true || (compiled_tp.length > 0 && is_trusted_proxy_compiled(this.ip, compiled_tp));

		var fwd = new Forwarded(headers.host || 'unknown', this.ip, this.protocol, trusted);
		this.forwarded = fwd;

		if(trusted){
			var ips = [];
			if(headers['x-forwarded-for']){
				ips = String(headers['x-forwarded-for'])
					.split(',')
					.map(part => part.trim())
					.filter(Boolean);
			}

			if(headers['x-forwarded-proto']){
				fwd.protocol = String(headers['x-forwarded-proto']).split(',')[0].trim();
			}

			if(headers['x-forwarded-host']){
				fwd.host = String(headers['x-forwarded-host']).split(',')[0].trim();
			}

			if(headers['cf-connecting-ip']){
				ips.push(String(headers['cf-connecting-ip']).trim());
			}else if(headers['x-real-ip']){
				ips.push(String(headers['x-real-ip']).trim());
			}

			fwd._ips = ips;
			fwd.ip = ips.length ? ips[ips.length - 1] : this.ip;
		}

		this.url = data.url;

		var ct = headers['content-type'];
		if(ct){
			var ct_str = String(ct);
			var semi = ct_str.indexOf(';');
			var content_type = (semi === -1 ? ct_str : ct_str.slice(0, semi)).trim().toLowerCase();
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
		this._on_end = null;

		this[reader.http_impl] = {
			status: 200,
			message: 'OK',
			custom_message: false,
		};

		if(this.version == 1.1){
			var srv = this.request.server;
			this.headers.connection = this[reader.http_impl].connection = 'keep-alive';
			this.headers['keep-alive'] = (srv && srv._keep_alive_header) || ('timeout=' + (srv.config.keep_alive.timeout / 1000));
		}else if(this.version == 1){
			this.write_buffers = [];
		}
	}
	_finish(){
		this.body_sent = true;
		if(this._on_end){
			var cb = this._on_end;
			this._on_end = null;
			cb();
		}
		if(this._events && this._events.end)this.emit('end');
	}
	_build_head(status, headers){
		var impl = this[reader.http_impl];
		var prev_status = impl.status;
		impl.status = status;
		if(!impl.message || status !== prev_status){
			impl.message = reader.status_codes[status] || 'OK';
			impl.custom_message = false;
		}

		var conn_val, cl_val, te_val;
		var has_cl = false, has_te = false;
		var header_lines = '';

		for(var header in headers){
			if(has_invalid_header_name(header)){
				throw new TypeError('Invalid header name');
			}
			var value = headers[header];
			if(value === undefined)continue;

			var hlen = header.length;
			var is_te = false;
			if(hlen === 10 && (header === 'connection' || header.toLowerCase() === 'connection')){
				conn_val = value;
			}else if(hlen === 14 && (header === 'content-length' || header.toLowerCase() === 'content-length')){
				cl_val = value;
				has_cl = true;
			}else if(hlen === 17 && (header === 'transfer-encoding' || header.toLowerCase() === 'transfer-encoding')){
				te_val = value;
				has_te = true;
				is_te = true;
			}

			// Never emit transfer-encoding if content-length was already seen
			if(is_te && has_cl)continue;

			if(Array.isArray(value)){
				for(var j = 0; j < value.length; j++){
					var item = String(value[j]);
					if(has_invalid_header_value(item))throw new TypeError('Invalid header value');
					header_lines += header + ': ' + item + '\r\n';
				}
			}else{
				var str_val = String(value);
				if(has_invalid_header_value(str_val))throw new TypeError('Invalid header value');
				header_lines += header + ': ' + str_val + '\r\n';
			}
		}

		// If transfer-encoding appeared before content-length, rebuild omitting transfer-encoding
		if(has_te && has_cl){
			te_val = undefined;
			header_lines = '';
			for(var k in headers){
				var v = headers[k];
				if(v === undefined)continue;
				if(k.length === 17 && (k === 'transfer-encoding' || k.toLowerCase() === 'transfer-encoding'))continue;
				if(Array.isArray(v)){
					for(var m = 0; m < v.length; m++){
						header_lines += k + ': ' + v[m] + '\r\n';
					}
				}else{
					header_lines += k + ': ' + v + '\r\n';
				}
			}
		}

		impl.connection = conn_val;
		impl.content_length = cl_val;
		impl.transfer_encoding = te_val;

		var status_line;
		if(!impl.custom_message){
			status_line = this.version == 1 ? STATUS_LINE_10[status] : STATUS_LINE_11[status];
		}
		if(!status_line){
			var msg = String(impl.message);
			if(has_invalid_header_value(msg))throw new TypeError('Invalid status message');
			status_line = (this.version == 1 ? 'HTTP/1.0 ' : 'HTTP/1.1 ') + status + ' ' + msg + '\r\n';
		}

		return status_line + header_lines + '\r\n';
	}
	write_head(status, headers = this.headers){
		if(this.head_sent)throw new Error('Response headers already sent');

		if(
			headers === this.headers &&
			this.version == 1.1 &&
			status !== 204 &&
			status !== 304 &&
			!(status >= 100 && status < 200) &&
			!has_header_ci(headers, 'content-length') &&
			!has_header_ci(headers, 'transfer-encoding')
		){
			headers['transfer-encoding'] = 'chunked';
		}

		var built = this._build_head(status, headers);
		this.head_sent = true;
		this.socket.write(built);
	}
	status(code, message){
		var impl = this[reader.http_impl];
		impl.status = code;
		if(message){
			impl.message = message;
			impl.custom_message = true;
		}else{
			impl.message = reader.status_codes[code] || 'OK';
			impl.custom_message = false;
		}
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

		if(!this.head_sent){
			this.write_head(this[reader.http_impl].status, this.headers);
		}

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
				? EMPTY_BUF
				: (this.write_buffers.length === 1 ? this.write_buffers[0] : Buffer.concat(this.write_buffers));
			this.write_buffers = null;

			this.headers['content-length'] = payload.byteLength;
			if(!this.head_sent)this.write_head(this[reader.http_impl].status, this.headers);

			this.socket.end(payload);
			this._finish();
			return this;
		}

		// Single-shot HTTP/1.1 fast path: skip chunk framing when end() is called before write_head/write.
		if(!this.head_sent){
			if(typeof data !== 'undefined' && typeof data !== 'string' && !Buffer.isBuffer(data)){
				throw new TypeError('Data must be a string or buffer');
			}

			var has_te = has_header_ci(this.headers, 'transfer-encoding');
			if(!has_te){
				var status = this[reader.http_impl].status,
					no_body_status = status === 204 || status === 304 || (status >= 100 && status < 200),
					byte_len = typeof data === 'undefined' ? 0 : (typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength);

				if(!no_body_status && !has_header_ci(this.headers, 'content-length')){
					this.headers['content-length'] = byte_len;
				}

				var head = this._build_head(status, this.headers);
				this.head_sent = true;

				var fast_res_conn = this[reader.http_impl].connection,
					fast_req_conn = this.request.connection,
					fast_keep_alive = (fast_res_conn === 'keep-alive' || String(fast_res_conn || '').toLowerCase() !== 'close') &&
						(fast_req_conn === undefined || fast_req_conn === 'keep-alive' || String(fast_req_conn).toLowerCase() !== 'close'),
					send_body = !no_body_status && this.request.method !== 'HEAD' && byte_len > 0;

				if(!send_body){
					if(fast_keep_alive)this.socket.write(head);
					else this.socket.end(head);
				}else if(typeof data === 'string'){
					if(fast_keep_alive)this.socket.write(head + data);
					else this.socket.end(head + data);
				}else if(byte_len <= COALESCE_MAX_BYTES){
					var head_len = Buffer.byteLength(head);
					var combined = Buffer.allocUnsafe(head_len + byte_len);
					combined.write(head, 0, head_len, 'utf8');
					data.copy(combined, head_len);
					if(fast_keep_alive)this.socket.write(combined);
					else this.socket.end(combined);
				}else{
					var fast_corked = typeof this.socket.cork === 'function';
					if(fast_corked)this.socket.cork();
					try{
						this.socket.write(head);
						if(fast_keep_alive)this.socket.write(data);
						else this.socket.end(data);
					}finally{
						if(fast_corked)this.socket.uncork();
					}
				}

				this._finish();
				return this;
			}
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

		this._finish();
		return this;
	}
}

class HTTPNativeRequest {

}

// Deprecated 1.9.x stub
class HTTPExpressRequest {

}

// Deprecated 1.9.x stub
class HTTPExpressResponse {

}

HTTPNativeRequest.read_data = (request, max_body = reader.max_body) => {
	var limit = typeof max_body === 'number' ? max_body : reader.max_body,
		chunks = [],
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
				? EMPTY_BUF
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

			if(byte_length > limit){
				result.errors.push('Max body size (' + limit + ' bytes) exceeded');
				result.body_too_large = true;
				request.off('data', data_listen);
				request.off('end', finish);
				request.off('aborted', finish);
				request.off('error', error_listen);
				done = true;
				chunks = null;
				result.body = EMPTY_BUF;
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

function destroy_response_socket(response){
	var sock = response instanceof NativeResponseInterface
		? (response.socket && response.socket.socket)
		: response.socket;
	if(sock && typeof sock.destroy === 'function')sock.destroy();
	if(!response.body_sent){
		if(typeof response._finish === 'function')response._finish();
		else response.body_sent = true;
	}
}

class Router extends events {
	constructor(){
		super();

		this.routes = [];
		this.aliases = new Map();
		this._static_routes = new Map();
		this._has_middleware = false;
		this._has_aliases = false;
	}
	_handle_route_error(route_err, request, response, next){
		console.error('nodehttp caught:');
		console.error(route_err);
		if(response.head_sent && !response.body_sent){
			destroy_response_socket(response);
			return;
		}
		if(response.body_sent)return;
		return next(route_err);
	}
	/**
	* Route a request
	* @param {Object} request - Server request
	* @param {Object} response - Server response
	*/
	route(request, response, index = 0, err){
		var req_path = reader.pathname(request.url);

		if(index === 0 && this._has_aliases && this.aliases.has(req_path)){
			var target = this.aliases.get(req_path),
				query_idx = request.url.indexOf('?');
			request.url = query_idx !== -1 && !target.includes('?') ? target + request.url.slice(query_idx) : target;
			req_path = reader.pathname(request.url);
		}

		var is_ws = is_websocket_upgrade(request.headers, request.method),
			req_method = is_ws ? 'WS' : request.method,
			end = -1;

		// O(1) static route fast path when no middleware/dynamic routes are registered
		if(index === 0 && !this._has_middleware && !is_ws){
			var method_map = this._static_routes.get(req_method);
			var entry = method_map ? method_map.get(req_path) : undefined;
			if(req_method === 'HEAD'){
				var get_map = this._static_routes.get('GET');
				var get_entry = get_map ? get_map.get(req_path) : undefined;
				if(get_entry && (!entry || get_entry.index < entry.index)){
					entry = get_entry;
				}
			}
			if(entry && this.routes[entry.index] === entry.route){
				end = entry.index;
			}
		}else{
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
		}

		if(end !== -1 && this.routes[end]){
			var matched_route = this.routes[end];
			request.route = matched_route;

			var self = this;
			var next = next_err => {
				if(response.body_sent)return;
				return self.route(request, response, end + 1, next_err);
			};

			try{
				if(is_ws){
					var ws_sock = response instanceof NativeResponseInterface ? response.socket.socket : response.socket;
					var ws_cfg = Object.assign({
						maxReceivedFrameSize: 0x10000,
						maxReceivedMessageSize: 0x100000,
						closeTimeout: 5000,
						disableNagleAlgorithm: true,
						assembleFragments: true,
					}, request.server && request.server.config && request.server.config.ws);

					var ws_req = new WebSocketRequest(ws_sock, {
							headers: request.headers,
							url: request.url,
						}, ws_cfg);

					try{
						ws_req.readHandshake();
					}catch(hs_err){
						try{
							ws_req.reject(400, hs_err && hs_err.message ? hs_err.message : 'Bad Request');
						}catch(_ignore){
							destroy_response_socket(response);
						}
						return;
					}

					var req_wrap = new exports.wrap.nodehttp.request(request);
					var connection = ws_req.accept();
					if(ws_sock && ws_sock.readableLength > 0){
						var resume_on_data = ev => {
							if(ev === 'data'){
								ws_sock.off('newListener', resume_on_data);
								process.nextTick(() => {
									if(!ws_sock.destroyed)ws_sock.resume();
								});
							}
						};
						ws_sock.on('newListener', resume_on_data);
					}

					req_wrap.send = connection.send.bind(connection);
					req_wrap.close = connection.close.bind(connection);
					connection.on('message', data => req_wrap.emit('message', data.type == 'utf8' ? Buffer.from(data.utf8Data) : data.binaryData));
					connection.on('close', req_wrap.emit.bind(req_wrap, 'close'));
					connection.on('drain', req_wrap.emit.bind(req_wrap, 'drain'));
					connection.on('pause', req_wrap.emit.bind(req_wrap, 'pause'));
					connection.on('resume', req_wrap.emit.bind(req_wrap, 'resume'));

					var ws_ret = matched_route.callback(req_wrap);
					if(ws_ret && typeof ws_ret.then === 'function'){
						return ws_ret.then(undefined, route_err => {
							console.error('nodehttp caught:');
							console.error(route_err);
						});
					}
					return ws_ret;
				}

				var wrap_req = new matched_route.wrap.request(request),
					wrap_res = new matched_route.wrap.response(response);

				wrap_res.request = wrap_req;
				wrap_req.response = wrap_res;

				var ret = matched_route.callback(wrap_req, wrap_res, next);
				if(ret && typeof ret.then === 'function'){
					return ret.then(undefined, route_err => self._handle_route_error(route_err, request, response, next));
				}
				return ret;
			}catch(route_err){
				return self._handle_route_error(route_err, request, response, next);
			}
		}else if(!response.body_sent && !response.head_sent){
			try{
				response.error(err ? 500 : 404);
			}catch(_err){
				destroy_response_socket(response);
			}
		}else if(err && response.head_sent && !response.body_sent){
			destroy_response_socket(response);
		}
	}
	/**
	* An internal redirect
	* @param {String} path
	* @param {String} alias
	*/
	alias(path, alias){
		this.aliases.set(path, alias);
		this._has_aliases = true;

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

		this.socket.end(data);
		this._finish();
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
		var route_index = this.routes.length;
		var route_obj = {
			method: method,
			type: name,
			path: route_path,
			matcher: reader.compile_route(route_path, name),
			callback: callback,
			wrap: args.find(val => !(val instanceof RegExp) && typeof val == 'object') || exports.wrap.nodehttp,
		};

		this.routes.push(route_obj);

		var is_static = method !== '*' && method !== 'WS' && name !== 'USE' &&
			typeof route_path === 'string' && route_path !== '*' && !route_path.includes('*');

		if(is_static){
			var method_map = this._static_routes.get(method);
			if(!method_map){
				method_map = new Map();
				this._static_routes.set(method, method_map);
			}
			if(!method_map.has(route_path)){
				method_map.set(route_path, { route: route_obj, index: route_index });
			}
		}else if(method !== 'WS'){
			this._has_middleware = true;
		}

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
			native: false,
		}, config);

		this.config.keep_alive = Object.assign({
			timeout: 8000,
			requests: 1000,
		}, config.keep_alive);

		this._keep_alive_header = 'timeout=' + (this.config.keep_alive.timeout / 1000);

		this._trust_proxy_raw = this.config.trust_proxy;
		this._trust_proxy_dash_raw = this.config['trust-proxy'];
		this._trust_proxy_compiled = compile_trust_proxy(this.config);

		if(this.config.log)this.once('bound', url => console.log(`Listening on ${url}`));

		this.ssl = typeof this.config.ssl == 'object' && this.config.ssl != null;
		this._sockets = new Set();
		this._idle_states = new Set();
		this._idle_timer = null;

		if(!this.config.native){
			var ka_timeout = this.config.keep_alive.timeout;
			var sweep_ms = Math.min(1000, Math.max(50, Math.floor(ka_timeout / 2) || 1000));
			this._idle_timer = setInterval(() => {
				if(this._idle_states.size === 0)return;
				var now = Date.now();
				var limit = this.config.keep_alive.timeout;
				for(var entry of this._idle_states){
					if(entry.idle_since > 0 && (now - entry.idle_since) >= limit){
						entry.idle_since = 0;
						entry.parser.stop();
						entry.socket.end();
						if(this.config.debug)this.debug(entry.id, 'Timed out, closed');
					}
				}
			}, sweep_ms);
			if(this._idle_timer.unref)this._idle_timer.unref();
		}

		this.config.port = (this.config.port === undefined || this.config.port === null)
			? (this.ssl ? 443 : 80)
			: Number(this.config.port);

		var self = this;

		this.server = new (this.config.native ? (this.ssl ? https : http) : (this.ssl ? tls : net)).Server(this.config.ssl, (socket_or_req, response) => {
			if(self.config.native){
				HTTPNativeRequest.read_data(socket_or_req, self.config.max_body).then(raw => {
					var req = new Request(self, raw),
						res = new NativeResponseInterface(req, response);

					if(raw.body_too_large){
						res.error(413, 'Payload Too Large');
						return;
					}

					var ret = self.route(req, res);
					if(ret && typeof ret.then === 'function'){
						ret.catch(err => {
							console.error('nodehttp caught:');
							console.error(err);
							if(!res.head_sent && !res.body_sent){
								try{ res.error(500); }catch(_e){ destroy_response_socket(res); }
							}else if(!res.body_sent){
								destroy_response_socket(res);
							}
						});
					}
				}).catch(err => {
					console.error('nodehttp caught:');
					console.error(err);
				});
			}else{
				var socket = socket_or_req,
					id = self.config.debug ? ~~(Math.random() * 1e7) : 0,
					requests = 0,
					in_flight = false,
					queue = null,
					current_meta = null;

				self._sockets.add(socket);
				// Disable Nagle so multi-write HTTP/1.1 responses do not stall on TCP delayed ACKs.
				if(socket.setNoDelay)socket.setNoDelay(true);

				var idle_state = {
					socket: socket,
					parser: null,
					id: id,
					idle_since: Date.now(),
				};
				self._idle_states.add(idle_state);

				var data_cb = chunk => parser.push(chunk);

				var dispatch_item = item => {
					if(socket.destroyed){
						in_flight = false;
						queue = null;
						return;
					}

					in_flight = true;
					current_meta = item;
					idle_state.idle_since = 0;

					if(item.is_ws && item.ws_rem && item.ws_rem.byteLength){
						if(socket.pause)socket.pause();
						socket.unshift(item.ws_rem);
					}

					if(self.config.debug)self.debug(id, 'Received data', `${item.data.method} ${item.data.url} HTTP/${item.data.http} ${item.data.headers.connection}`);

					var req = new Request(self, item.data),
						resp = new Response(req, socket);

					if(item.max_reached){
						resp.headers.connection = 'close';
					}

					resp._on_end = on_resp_end;

					var ret = self.route(req, resp);
					if(ret && typeof ret.then === 'function'){
						ret.catch(err => {
							console.error('nodehttp caught:');
							console.error(err);
							if(!resp.head_sent && !resp.body_sent){
								try{ resp.error(500); }catch(_e){ destroy_response_socket(resp); }
							}else if(!resp.body_sent){
								destroy_response_socket(resp);
							}
						});
					}
				};

				var on_resp_end = () => {
					var finished = current_meta;
					current_meta = null;
					in_flight = false;

					if(queue && queue.length > 0 && !socket.destroyed){
						var next_item = queue.shift();
						dispatch_item(next_item);
						return;
					}

					if(finished && !finished.is_ws && !socket.destroyed && finished.data.http == 1.1 && finished.conn_hdr !== 'close' && !finished.max_reached){
						idle_state.idle_since = Date.now();
						if(self.config.debug)self.debug(id, 'Response sent', 'Timeout refreshed');
					}
				};

				var parser = reader.create_request_parser({
					socket: socket,
					max_body: typeof self.config.max_body === 'number' ? self.config.max_body : reader.max_body,
					on_error: err => {
						idle_state.idle_since = 0;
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

						if(self.config.debug)self.debug(id, 'Parse error', status, err.message);
					},
					on_request: data => {
						var raw_conn = data.headers.connection,
							conn_hdr = raw_conn === undefined ? '' : (raw_conn === 'keep-alive' ? 'keep-alive' : (raw_conn === 'close' ? 'close' : String(raw_conn).toLowerCase())),
							is_ws = is_websocket_upgrade(data.headers, data.method),
							max_reached = ++requests >= self.config.keep_alive.requests,
							ws_rem = null;

						idle_state.idle_since = 0;

						if(is_ws || data.http == 1 || conn_hdr === 'close' || max_reached){
							if(is_ws)ws_rem = parser.drain();
							parser.stop();
							socket.off('data', data_cb);
						}else{
							if(self.config.debug)self.debug(id, 'Timeout paused');
						}

						var item = {
							data: data,
							conn_hdr: conn_hdr,
							is_ws: is_ws,
							max_reached: max_reached,
							ws_rem: ws_rem,
						};

						if(in_flight){
							if(queue === null)queue = [ item ];
							else queue.push(item);
						}else{
							dispatch_item(item);
						}
					},
				});

				idle_state.parser = parser;

				if(self.config.debug)self.debug(id, 'Connected');

				socket.on('error', err => { if(self.config.debug)self.debug(id, err); });
				socket.on('data', data_cb);
				socket.on('close', () => {
					idle_state.idle_since = 0;
					self._idle_states.delete(idle_state);
					queue = null;
					parser.stop();
					self._sockets.delete(socket);
					if(self.config.debug)self.debug(id, 'Closed');
				});
			}
		});

		if(this.config.native){
			this.server.on('upgrade', (incoming_req, socket, head) => {
				if(!is_websocket_upgrade(incoming_req.headers, incoming_req.method)){
					if(!socket.destroyed){
						socket.end('HTTP/1.1 400 Bad Request\r\nconnection: close\r\ncontent-length: 0\r\n\r\n');
					}
					return;
				}
				if(head && head.byteLength)socket.unshift(head);
				var raw = {
					headers: incoming_req.headers,
					url: incoming_req.url,
					method: incoming_req.method,
					errors: [],
					http: incoming_req.httpVersion === '1.0' ? 1 : 1.1,
					remoteAddress: socket && socket.remoteAddress,
					encrypted: Boolean(socket && socket.encrypted),
					body: EMPTY_BUF,
				};
				var req = new Request(self, raw),
					res = new Response(req, socket);
				res.headers.connection = 'close';
				self._sockets.add(socket);
				socket.once('close', () => self._sockets.delete(socket));
				var ret = self.route(req, res);
				if(ret && typeof ret.then === 'function'){
					ret.catch(err => {
						console.error('nodehttp caught:');
						console.error(err);
						destroy_response_socket(res);
					});
				}
			});
		}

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
			if(this._idle_timer){
				clearInterval(this._idle_timer);
				this._idle_timer = null;
			}
			if(this._idle_states)this._idle_states.clear();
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
		if(!this.config.debug)return;
		this.debug_trace.splice(0, this.debug_trace.length - 5);
		this.debug_trace.push(data);
		console.log('[' + id + ']', data.join(', '));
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
exports.fetch = globalThis.fetch;
exports.listing = exports.wrap.nodehttp.listing;
exports.static = exports.wrap.nodehttp.static;
