'use strict';

exports.methods = ['ACL','BIND','CHECKOUT','CONNECT','COPY','DELETE','GET','HEAD','LINK','LOCK','M-SEARCH','MERGE','MKACTIVITY','MKCALENDAR','MKCOL','MOVE','NOTIFY','OPTIONS','PATCH','POST','PRI','PROPFIND','PROPPATCH','PURGE','PUT','REBIND','REPORT','SEARCH','SOURCE','SUBSCRIBE','TRACE','UNBIND','UNLINK','UNLOCK','UNSUBSCRIBE'];
const method_set = new Set(exports.methods);

exports.http_impl = Symbol();

exports.max_body = 1e7;
exports.max_header_size = 65536;

const EMPTY_BUF = Buffer.alloc(0);

// RFC 9110 tchar table for header field-name validation (ASCII 0..127)
const TCHAR_TABLE = new Uint8Array(128);
(function(){
	var chars = "!#$%&'*+-.^_`|~0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
	for(var i = 0; i < chars.length; i++){
		TCHAR_TABLE[chars.charCodeAt(i)] = 1;
	}
})();

// Interned common HTTP header names (avoids .toLowerCase() allocation on hot paths)
const COMMON_HEADERS = Object.assign(Object.create(null), {
	'Host': 'host',
	'host': 'host',
	'Connection': 'connection',
	'connection': 'connection',
	'Content-Length': 'content-length',
	'content-length': 'content-length',
	'Content-Type': 'content-type',
	'content-type': 'content-type',
	'Accept-Encoding': 'accept-encoding',
	'accept-encoding': 'accept-encoding',
	'User-Agent': 'user-agent',
	'user-agent': 'user-agent',
	'Accept': 'accept',
	'accept': 'accept',
	'Cookie': 'cookie',
	'cookie': 'cookie',
	'Upgrade': 'upgrade',
	'upgrade': 'upgrade',
	'Range': 'range',
	'range': 'range',
	'If-None-Match': 'if-none-match',
	'if-none-match': 'if-none-match',
	'If-Modified-Since': 'if-modified-since',
	'if-modified-since': 'if-modified-since',
	'Transfer-Encoding': 'transfer-encoding',
	'transfer-encoding': 'transfer-encoding',
	'Origin': 'origin',
	'origin': 'origin',
	'Sec-WebSocket-Key': 'sec-websocket-key',
	'sec-websocket-key': 'sec-websocket-key',
	'Sec-WebSocket-Version': 'sec-websocket-version',
	'sec-websocket-version': 'sec-websocket-version',
	'X-Forwarded-For': 'x-forwarded-for',
	'x-forwarded-for': 'x-forwarded-for',
	'X-Forwarded-Proto': 'x-forwarded-proto',
	'x-forwarded-proto': 'x-forwarded-proto',
	'X-Forwarded-Host': 'x-forwarded-host',
	'x-forwarded-host': 'x-forwarded-host',
	'X-Real-IP': 'x-real-ip',
	'x-real-ip': 'x-real-ip',
});

exports.pathname = url => {
	if(typeof url === 'string' && url.length > 0 && url.charCodeAt(0) === 47 && url.charCodeAt(1) !== 47 && !url.includes('/.') && !url.includes('\\')){
		var q = url.indexOf('?'), h = url.indexOf('#');
		var end = q === -1 ? h : (h === -1 ? q : Math.min(q, h));
		return end === -1 ? url : url.slice(0, end);
	}
	try{
		return new URL(url, 'http://0').pathname;
	}catch(err){
		return url;
	}
};

exports.make_regex = (path, flags) => new RegExp('^' + path.replace(/[[\]\/()$^+|.?]/g, char => '\\' + char).replace(/\*/g, '.*?'), flags);

exports.string_or_regex = (input, meta) => {
	if(input == '*')return input;
	if(meta == 'USE'){
		return input instanceof RegExp
			? new RegExp(input.source + '*', input.flags)
			: exports.make_regex(input + '*');
	}
	return typeof input == 'string' && input.includes('*') ? exports.make_regex(input) : input;
};

exports.compile_route = (route_path, type) => {
	if(!route_path || route_path == '*')return () => true;

	if(route_path instanceof RegExp){
		if(route_path.global || route_path.sticky){
			return input => {
				route_path.lastIndex = 0;
				return route_path.test(input);
			};
		}
		return input => route_path.test(input);
	}

	if(typeof route_path == 'string' && (type == 'USE' || route_path.includes('*'))){
		var re = exports.make_regex(route_path);
		return input => re.test(input);
	}

	return input => input == route_path;
};

exports.test_strex = (input, match, meta) => {
	if(!match || match == '*')return true;

	if(!(match instanceof RegExp) && (meta == 'USE' || (typeof match == 'string' && match.includes('*')))){
		match = exports.make_regex(match);
	}

	if(match instanceof RegExp)return !!match.test(input);

	return match == input;
};

function is_valid_host(host){
	var len = host.length;
	if(len === 0)return false;
	for(var i = 0; i < len; i++){
		var c = host.charCodeAt(i);
		// Reject CTLs, whitespace, '/', '\\', '?', '#', '@'
		if(c <= 32 || c >= 127 || c === 47 || c === 92 || c === 63 || c === 35 || c === 64)return false;
	}
	return true;
}

exports.read_response = data => {
	var buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
	buf = buf.slice(0, exports.max_body * 10);

	var result = {
			status: 200,
			message: 'OK',
			http: 1.1,
			headers: {},
			errors: [],
			body: EMPTY_BUF,
		},
		headers_end = buf.indexOf('\r\n\r\n'),
		head = headers_end === -1 ? buf : buf.slice(0, headers_end),
		split = head.toString().split('\r\n');

	if(!split[0]){
		result.errors.push('Invalid line');
		return result;
	}

	var status_line = split.shift().split(' '),
		http = status_line[0],
		status = status_line[1],
		message = status_line.slice(2);

	result.message = message.join(' ');

	if(status){
		var parsed_status = Number(status);
		if(Number.isFinite(parsed_status) && parsed_status > 0)result.status = parsed_status;
		else result.errors.push('Invalid status');
	}else{
		result.errors.push('No status specified');
	}

	if(http){
		var parsed_http = Number((http || '').split('/')[1]);
		if(parsed_http === 1 || parsed_http === 1.1)result.http = parsed_http;
		else result.errors.push('Invalid HTTP version');
	}else{
		result.errors.push('No HTTP version specified');
	}

	for(var i = 0; i < split.length; i++){
		var line = split[i];
		if(!line)continue;

		var colon = line.indexOf(':');
		if(colon <= 0){
			result.errors.push('Invalid header');
			continue;
		}

		var name = line.slice(0, colon).trim(),
			vstart = colon + 1,
			vend = line.length;
		while(vstart < vend && (line.charCodeAt(vstart) === 32 || line.charCodeAt(vstart) === 9))vstart++;
		var value = line.slice(vstart, vend);

		if(!name){
			result.errors.push('Invalid header');
			continue;
		}

		if(Object.prototype.hasOwnProperty.call(result.headers, name)){
			result.headers[name] = [].concat(result.headers[name], value);
		}else{
			result.headers[name] = value;
		}
	}

	result.body = headers_end === -1 ? EMPTY_BUF : buf.slice(headers_end + 4);

	return result;
};

function parse_request_head(head_buf, socket){
	var headers = Object.create(null);
	var errors = [];
	var result = {
		method: 'GET',
		url: '',
		http: 1.1,
		headers: headers,
		errors: errors,
	};

	if(socket){
		result.encrypted = socket.encrypted;
		result.remoteAddress = socket.remoteAddress;
	}

	var head_str = head_buf.toString('latin1');
	var len = head_str.length;
	if(len === 0){
		errors.push('Invalid line');
		return result;
	}

	var line_end = head_str.indexOf('\r\n');
	var next_pos;
	if(line_end === -1){
		line_end = len;
		next_pos = len;
	}else{
		next_pos = line_end + 2;
	}

	if(line_end === 0){
		errors.push('Invalid line');
		return result;
	}

	// Fast-path method check for GET and POST
	var method, url_start;
	var c0 = head_str.charCodeAt(0);
	if(
		line_end > 4 &&
		c0 === 71 && head_str.charCodeAt(1) === 69 && head_str.charCodeAt(2) === 84 && head_str.charCodeAt(3) === 32
	){
		method = 'GET';
		url_start = 4;
	}else if(
		line_end > 5 &&
		c0 === 80 && head_str.charCodeAt(1) === 79 && head_str.charCodeAt(2) === 83 && head_str.charCodeAt(3) === 84 && head_str.charCodeAt(4) === 32
	){
		method = 'POST';
		url_start = 5;
	}else{
		var sp1 = head_str.indexOf(' ', 0);
		if(sp1 <= 0 || sp1 >= line_end){
			errors.push('Invalid method');
			return result;
		}
		method = head_str.slice(0, sp1);
		if(!method_set.has(method)){
			errors.push('Invalid method');
		}
		url_start = sp1 + 1;
	}
	result.method = method;

	var sp2 = head_str.indexOf(' ', url_start);
	if(sp2 === -1 || sp2 >= line_end){
		if(url_start < line_end)result.url = head_str.slice(url_start, line_end);
		else errors.push('No URL specified');
		errors.push('No HTTP version specified');
	}else{
		if(sp2 === url_start){
			errors.push('No URL specified');
		}else{
			result.url = head_str.slice(url_start, sp2);
		}

		// Verify no bare CR/LF/NUL in URL
		for(var u = url_start; u < sp2; u++){
			var uc = head_str.charCodeAt(u);
			if(uc === 13 || uc === 10 || uc === 0){
				errors.push('Invalid line');
				break;
			}
		}

		var ver_start = sp2 + 1;
		var ver_len = line_end - ver_start;
		if(
			ver_len === 8 &&
			head_str.charCodeAt(ver_start) === 72 &&
			head_str.charCodeAt(ver_start + 1) === 84 &&
			head_str.charCodeAt(ver_start + 2) === 84 &&
			head_str.charCodeAt(ver_start + 3) === 80 &&
			head_str.charCodeAt(ver_start + 4) === 47 &&
			head_str.charCodeAt(ver_start + 5) === 49 &&
			head_str.charCodeAt(ver_start + 6) === 46
		){
			var minor = head_str.charCodeAt(ver_start + 7);
			if(minor === 49){
				result.http = 1.1;
			}else if(minor === 48){
				result.http = 1;
			}else{
				errors.push('Invalid HTTP version');
				result.http = 1.1;
			}
		}else{
			errors.push('Invalid HTTP version');
			result.http = 1.1;
		}
	}

	// Single-pass cursor scan for header lines
	var pos = next_pos;
	while(pos < len){
		var crlf = head_str.indexOf('\r\n', pos);
		var end = crlf === -1 ? len : crlf;
		var advance = crlf === -1 ? len : crlf + 2;

		if(end === pos){
			pos = advance;
			continue;
		}

		// Reject obs-fold (leading SP or HTAB) immediately
		var first_char = head_str.charCodeAt(pos);
		if(first_char === 32 || first_char === 9){
			errors.push('Invalid header');
			pos = advance;
			continue;
		}

		var colon = head_str.indexOf(':', pos);
		if(colon <= pos || colon >= end){
			errors.push('Invalid header');
			pos = advance;
			continue;
		}

		// Validate header name against RFC 9110 tchar (also rejects whitespace before ':')
		var name_valid = true;
		var has_upper = false;
		for(var j = pos; j < colon; j++){
			var nc = head_str.charCodeAt(j);
			if(nc >= 128 || TCHAR_TABLE[nc] === 0){
				name_valid = false;
				break;
			}
			if(nc >= 65 && nc <= 90)has_upper = true;
		}

		if(!name_valid){
			errors.push('Invalid header');
			pos = advance;
			continue;
		}

		var raw_name = head_str.slice(pos, colon);
		var name;
		if(!has_upper){
			name = raw_name;
		}else{
			name = COMMON_HEADERS[raw_name];
			if(name === undefined)name = raw_name.toLowerCase();
		}

		// Trim leading and trailing OWS (SP / HTAB) and reject bare CR/LF/NUL in value
		var vstart = colon + 1;
		var vend = end;
		while(vstart < vend){
			var vc = head_str.charCodeAt(vstart);
			if(vc === 32 || vc === 9)vstart++;
			else break;
		}
		while(vend > vstart){
			var vce = head_str.charCodeAt(vend - 1);
			if(vce === 32 || vce === 9)vend--;
			else break;
		}

		var val_valid = true;
		for(var v = vstart; v < vend; v++){
			var vch = head_str.charCodeAt(v);
			if(vch === 13 || vch === 10 || vch === 0){
				val_valid = false;
				break;
			}
		}

		if(!val_valid){
			errors.push('Invalid header');
			pos = advance;
			continue;
		}

		var value = head_str.slice(vstart, vend);
		var existing = headers[name];
		if(existing !== undefined){
			if(Array.isArray(existing))existing.push(value);
			else headers[name] = [ existing, value ];
		}else{
			headers[name] = value;
		}

		pos = advance;
	}

	// RFC 9112 Host header validation
	var host_hdr = headers.host;
	if(result.http === 1.1){
		if(host_hdr === undefined){
			errors.push('Missing Host header');
		}else if(Array.isArray(host_hdr)){
			errors.push('Duplicate Host header');
		}else if(!is_valid_host(host_hdr)){
			errors.push('Invalid Host header');
		}
	}else if(host_hdr !== undefined){
		if(Array.isArray(host_hdr) || !is_valid_host(host_hdr)){
			errors.push('Invalid Host header');
		}
	}

	return result;
}

exports.read_request = (data, socket) => {
	var buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
	buf = buf.slice(0, exports.max_body);

	var headers_end = buf.indexOf('\r\n\r\n'),
		head = headers_end === -1 ? buf : buf.slice(0, headers_end),
		result = parse_request_head(head, socket);

	result.body = headers_end === -1 ? EMPTY_BUF : buf.slice(headers_end + 4);

	return result;
};

function parse_uint_str(str){
	var len = str.length;
	if(len === 0 || len > 16)return -1;
	var num = 0;
	for(var i = 0; i < len; i++){
		var c = str.charCodeAt(i);
		if(c < 48 || c > 57)return -1;
		num = (num * 10) + (c - 48);
	}
	return Number.isSafeInteger(num) ? num : -1;
}

function parse_content_length(header){
	if(header === undefined || header === null)return null;
	if(typeof header === 'string'){
		return parse_uint_str(header);
	}
	if(!Array.isArray(header)){
		return parse_uint_str(String(header).trim());
	}

	var parsed = null;
	for(var i = 0; i < header.length; i++){
		var num = parse_uint_str(String(header[i]).trim());
		if(num === -1)return -1;
		if(parsed !== null && parsed !== num)return -1;
		parsed = num;
	}
	return parsed;
}

function parse_chunk_size(buf, end){
	var start = 0;
	var limit = end;
	// Strip chunk-ext starting at ';'
	for(var i = 0; i < end; i++){
		if(buf[i] === 59){
			limit = i;
			break;
		}
	}
	while(start < limit && (buf[start] === 32 || buf[start] === 9))start++;
	while(limit > start && (buf[limit - 1] === 32 || buf[limit - 1] === 9))limit--;

	var hex_len = limit - start;
	if(hex_len === 0 || hex_len > 16)return -1;

	var size = 0;
	for(var j = start; j < limit; j++){
		var c = buf[j];
		var digit;
		if(c >= 48 && c <= 57)digit = c - 48;
		else if(c >= 65 && c <= 70)digit = c - 55;
		else if(c >= 97 && c <= 102)digit = c - 87;
		else return -1;
		size = (size * 16) + digit;
	}
	return Number.isSafeInteger(size) ? size : -1;
}

function has_crlf_boundary(chunks, next){
	// Check if \r\n\r\n spans the boundary between the tail of chunks (up to 3 bytes) and next
	var nlen = next.byteLength;
	if(nlen === 0)return false;

	// Collect up to 3 trailing bytes across prior chunks (handles 1-byte-at-a-time splits)
	var p1 = 0, p2 = 0, p3 = 0, got = 0;
	for(var ci = chunks.length - 1; ci >= 0 && got < 3; ci--){
		var c = chunks[ci];
		for(var bi = c.byteLength - 1; bi >= 0 && got < 3; bi--){
			var b = c[bi];
			if(got === 0)p1 = b;
			else if(got === 1)p2 = b;
			else p3 = b;
			got++;
		}
	}
	if(got === 0)return false;

	var n0 = next[0];
	var n1 = nlen >= 2 ? next[1] : 0;
	var n2 = nlen >= 3 ? next[2] : 0;

	if(p1 === 13 && n0 === 10 && n1 === 13 && n2 === 10)return true;
	if(p2 === 13 && p1 === 10 && n0 === 13 && n1 === 10)return true;
	if(p3 === 13 && p2 === 10 && p1 === 13 && n0 === 10)return true;
	return false;
}

exports.create_request_parser = (options = {}) => {
	var max_body = typeof options.max_body == 'number' ? options.max_body : exports.max_body,
		max_header_size = typeof options.max_header_size == 'number' ? options.max_header_size : exports.max_header_size,
		socket = options.socket,
		on_request = options.on_request || (() => {}),
		on_error = options.on_error || (() => {});

	var state = 'headers',
		stopped = false,
		pending = EMPTY_BUF,
		header_chunks = null,
		header_bytes = 0,
		current_req = null,
		expected_length = 0,
		body_chunks = [],
		body_length = 0,
		chunk_remaining = 0,
		chunk_state = 'size';

	function fail(status_code, message){
		if(stopped)return;
		stopped = true;
		pending = EMPTY_BUF;
		header_chunks = null;
		header_bytes = 0;
		body_chunks = [];
		current_req = null;

		var err = new Error(message);
		err.statusCode = status_code;
		on_error(err);
	}

	function reset_for_next(){
		state = 'headers';
		current_req = null;
		expected_length = 0;
		body_chunks = [];
		body_length = 0;
		chunk_remaining = 0;
		chunk_state = 'size';
	}

	function emit_request(body){
		var req = current_req;
		req.body = body;
		reset_for_next();
		on_request(req);
	}

	function process(){
		while(!stopped){
			if(state === 'headers'){
				var headers_end = pending.indexOf('\r\n\r\n');
				if(headers_end === -1){
					if(pending.byteLength > max_header_size){
						fail(431, 'Request Header Fields Too Large');
					}else if(pending.byteLength > 0){
						header_chunks = [ pending ];
						header_bytes = pending.byteLength;
						pending = EMPTY_BUF;
					}
					return;
				}

				if(headers_end > max_header_size){
					fail(431, 'Request Header Fields Too Large');
					return;
				}

				var head_buf = pending.subarray(0, headers_end);
				pending = pending.subarray(headers_end + 4);

				var parsed = parse_request_head(head_buf, socket);
				if(parsed.errors.length){
					fail(400, parsed.errors[0]);
					return;
				}

				current_req = parsed;

				var te = parsed.headers['transfer-encoding'];
				var cl_hdr = parsed.headers['content-length'];

				if(te !== undefined){
					if(cl_hdr !== undefined){
						fail(400, 'Transfer-Encoding and Content-Length cannot both be present');
						return;
					}
					if(typeof te !== 'string' || (te !== 'chunked' && te.toLowerCase() !== 'chunked')){
						fail(400, 'Unsupported Transfer-Encoding');
						return;
					}
					state = 'chunked';
					chunk_state = 'size';
					chunk_remaining = 0;
					body_chunks = [];
					body_length = 0;
					continue;
				}

				if(cl_hdr !== undefined){
					var cl = parse_content_length(cl_hdr);
					if(cl === -1){
						fail(400, 'Invalid Content-Length');
						return;
					}
					if(cl > max_body){
						fail(413, 'Payload Too Large');
						return;
					}
					if(cl === 0){
						emit_request(EMPTY_BUF);
						continue;
					}
					state = 'body';
					expected_length = cl;
					body_chunks = [];
					body_length = 0;
					continue;
				}

				emit_request(EMPTY_BUF);
				continue;
			}

			if(state === 'body'){
				if(pending.byteLength === 0)return;

				var need = expected_length - body_length;
				if(pending.byteLength >= need){
					body_chunks.push(pending.subarray(0, need));
					pending = pending.subarray(need);

					var full_body = body_chunks.length === 1
						? body_chunks[0]
						: Buffer.concat(body_chunks, expected_length);
					emit_request(full_body);
					continue;
				}

				body_chunks.push(pending);
				body_length += pending.byteLength;
				pending = EMPTY_BUF;
				return;
			}

			if(state === 'chunked'){
				if(chunk_state === 'size'){
					var crlf = pending.indexOf('\r\n');
					if(crlf === -1){
						if(pending.byteLength > 1024){
							fail(400, 'Invalid chunk size line');
						}
						return;
					}

					var chunk_size = parse_chunk_size(pending, crlf);
					if(chunk_size === -1){
						fail(400, 'Invalid chunk size');
						return;
					}

					pending = pending.subarray(crlf + 2);

					if(chunk_size === 0){
						chunk_state = 'trailers';
						continue;
					}

					if(body_length + chunk_size > max_body){
						fail(413, 'Payload Too Large');
						return;
					}

					chunk_remaining = chunk_size;
					chunk_state = 'data';
					continue;
				}

				if(chunk_state === 'data'){
					if(pending.byteLength === 0)return;

					var take = Math.min(pending.byteLength, chunk_remaining);
					body_chunks.push(pending.subarray(0, take));
					body_length += take;
					chunk_remaining -= take;
					pending = pending.subarray(take);

					if(chunk_remaining === 0){
						chunk_state = 'crlf';
					}
					continue;
				}

				if(chunk_state === 'crlf'){
					if(pending.byteLength < 2)return;
					if(pending[0] !== 13 || pending[1] !== 10){
						fail(400, 'Invalid chunk terminator');
						return;
					}
					pending = pending.subarray(2);
					chunk_state = 'size';
					continue;
				}

				if(chunk_state === 'trailers'){
					if(pending.byteLength < 2)return;
					if(pending[0] === 13 && pending[1] === 10){
						pending = pending.subarray(2);
					}else{
						var trailer_end = pending.indexOf('\r\n\r\n');
						if(trailer_end === -1){
							if(pending.byteLength > max_header_size){
								fail(431, 'Request Header Fields Too Large');
							}
							return;
						}
						pending = pending.subarray(trailer_end + 4);
					}

					var chunked_body = body_chunks.length === 0
						? EMPTY_BUF
						: (body_chunks.length === 1 ? body_chunks[0] : Buffer.concat(body_chunks, body_length));
					emit_request(chunked_body);
					continue;
				}
			}
		}
	}

	return {
		push(chunk){
			if(stopped)return;
			var buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
			if(!buf.byteLength)return;

			if(state === 'body'){
				var need = expected_length - body_length;
				if(buf.byteLength < need){
					body_chunks.push(buf);
					body_length += buf.byteLength;
					return;
				}
				if(buf.byteLength === need){
					body_chunks.push(buf);
					var exact_body = body_chunks.length === 1
						? body_chunks[0]
						: Buffer.concat(body_chunks, expected_length);
					emit_request(exact_body);
					return;
				}
				body_chunks.push(buf.subarray(0, need));
				pending = buf.subarray(need);
				var full_body = body_chunks.length === 1
					? body_chunks[0]
					: Buffer.concat(body_chunks, expected_length);
				emit_request(full_body);
				if(!stopped && pending.byteLength)process();
				return;
			}

			if(state === 'headers' && header_chunks !== null){
				var found = buf.indexOf('\r\n\r\n') !== -1 || has_crlf_boundary(header_chunks, buf);
				header_chunks.push(buf);
				header_bytes += buf.byteLength;

				if(found){
					pending = Buffer.concat(header_chunks, header_bytes);
					header_chunks = null;
					header_bytes = 0;
					process();
					return;
				}

				if(header_bytes > max_header_size){
					fail(431, 'Request Header Fields Too Large');
				}
				return;
			}

			pending = pending.byteLength ? Buffer.concat([ pending, buf ]) : buf;
			process();
		},
		drain(){
			var rem;
			if(header_chunks !== null){
				rem = header_chunks.length === 1 ? header_chunks[0] : Buffer.concat(header_chunks, header_bytes);
				header_chunks = null;
				header_bytes = 0;
			}else{
				rem = pending;
				pending = EMPTY_BUF;
			}
			return rem;
		},
		reset(){
			stopped = false;
			pending = EMPTY_BUF;
			header_chunks = null;
			header_bytes = 0;
			reset_for_next();
		},
		stop(){
			stopped = true;
			pending = EMPTY_BUF;
			header_chunks = null;
			header_bytes = 0;
			body_chunks = [];
		},
		get stopped(){
			return stopped;
		},
	};
};

exports.status_codes = {100:'Continue',101:'Switching Protocols',102:'Processing',103:'Early Hints',200:'OK',201:'Created',202:'Accepted',203:'Non-Authoritative Information',204:'No Content',205:'Reset Content',206:'Partial Content',207:'Multi-Status',208:'Already Reported',226:'IM Used',300:'Multiple Choices',301:'Moved Permanently',302:'Found',303:'See Other',304:'Not Modified',305:'Use Proxy',307:'Temporary Redirect',308:'Permanent Redirect',400:'Bad Request',401:'Unauthorized',402:'Payment Required',403:'Forbidden',404:'Not Found',405:'Method Not Allowed',406:'Not Acceptable',407:'Proxy Authentication Required',408:'Request Timeout',409:'Conflict',410:'Gone',411:'Length Required',412:'Precondition Failed',413:'Payload Too Large',414:'URI Too Long',415:'Unsupported Media Type',416:'Range Not Satisfiable',417:'Expectation Failed',418:'I\'m a Teapot',421:'Misdirected Request',422:'Unprocessable Entity',423:'Locked',424:'Failed Dependency',425:'Too Early',426:'Upgrade Required',428:'Precondition Required',429:'Too Many Requests',431:'Request Header Fields Too Large',451:'Unavailable For Legal Reasons',500:'Internal Server Error',501:'Not Implemented',502:'Bad Gateway',503:'Service Unavailable',504:'Gateway Timeout',505:'HTTP Version Not Supported',506:'Variant Also Negotiates',507:'Insufficient Storage',508:'Loop Detected',509:'Bandwidth Limit Exceeded',510:'Not Extended',511:'Network Authentication Required'};
