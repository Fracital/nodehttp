'use strict';

exports.methods = ['ACL','BIND','CHECKOUT','CONNECT','COPY','DELETE','GET','HEAD','LINK','LOCK','M-SEARCH','MERGE','MKACTIVITY','MKCALENDAR','MKCOL','MOVE','NOTIFY','OPTIONS','PATCH','POST','PRI','PROPFIND','PROPPATCH','PURGE','PUT','REBIND','REPORT','SEARCH','SOURCE','SUBSCRIBE','TRACE','UNBIND','UNLINK','UNLOCK','UNSUBSCRIBE'];

exports.http_impl = Symbol();

exports.max_body = 1e7;
exports.max_header_size = 65536;

exports.pathname = url => {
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

function parse_headers_into(lines, headers, errors){
	for(var i = 0; i < lines.length; i++){
		var line = lines[i];
		if(!line)continue;

		var colon = line.indexOf(':');
		if(colon <= 0){
			errors.push('Invalid header');
			continue;
		}

		var name = line.slice(0, colon).trim().toLowerCase(),
			value = line.slice(colon + 1).replace(/^\s+/, '');

		if(!name){
			errors.push('Invalid header');
			continue;
		}

		if(Object.prototype.hasOwnProperty.call(headers, name)){
			headers[name] = [].concat(headers[name], value);
		}else{
			headers[name] = value;
		}
	}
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
			body: Buffer.alloc(0),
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
			value = line.slice(colon + 1).replace(/^\s+/, '');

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

	result.body = headers_end === -1 ? Buffer.alloc(0) : buf.slice(headers_end + 4);

	return result;
};

function parse_request_head(head_buf, socket){
	var result = {
			method: 'GET',
			url: '',
			http: 1.1,
			headers: {},
			errors: [],
		},
		split = head_buf.toString('latin1').split('\r\n');

	if(socket){
		result.encrypted = socket.encrypted;
		result.remoteAddress = socket.remoteAddress;
	}

	if(!split[0]){
		result.errors.push('Invalid line');
		return result;
	}

	var parts = split.shift().trim().split(/\s+/),
		method = (parts[0] || '').toUpperCase(),
		url = parts[1],
		http = parts[2];

	if(exports.methods.includes(method))result.method = method;
	else result.errors.push('Invalid method');

	if(url)result.url = url;
	else result.errors.push('No URL specified');

	if(http){
		var match = /^HTTP\/(\d+\.\d+)$/i.exec(http),
			version = match ? Number(match[1]) : NaN;

		if(version === 1 || version === 1.1){
			result.http = version;
		}else{
			result.errors.push('Invalid HTTP version');
			result.http = 1.1;
		}
	}else{
		result.errors.push('No HTTP version specified');
	}

	parse_headers_into(split, result.headers, result.errors);

	return result;
}

exports.read_request = (data, socket) => {
	var buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
	buf = buf.slice(0, exports.max_body);

	var headers_end = buf.indexOf('\r\n\r\n'),
		head = headers_end === -1 ? buf : buf.slice(0, headers_end),
		result = parse_request_head(head, socket);

	result.body = headers_end === -1 ? Buffer.alloc(0) : buf.slice(headers_end + 4);

	return result;
};

function has_chunked_encoding(header){
	if(!header)return false;
	var value = Array.isArray(header) ? header.join(',') : String(header);
	return value.toLowerCase().split(',').some(part => part.trim() === 'chunked');
}

function parse_content_length(header){
	if(header === undefined || header === null)return null;
	var values = Array.isArray(header) ? header : [ header ];
	var parsed = null;

	for(var i = 0; i < values.length; i++){
		var raw = String(values[i]).trim();
		if(!/^\d+$/.test(raw))return -1;
		var num = Number(raw);
		if(!Number.isSafeInteger(num) || num < 0)return -1;
		if(parsed !== null && parsed !== num)return -1;
		parsed = num;
	}

	return parsed;
}

exports.create_request_parser = (options = {}) => {
	var max_body = typeof options.max_body == 'number' ? options.max_body : exports.max_body,
		max_header_size = typeof options.max_header_size == 'number' ? options.max_header_size : exports.max_header_size,
		socket = options.socket,
		on_request = options.on_request || (() => {}),
		on_error = options.on_error || (() => {});

	var state = 'headers',
		stopped = false,
		pending = Buffer.alloc(0),
		current_req = null,
		expected_length = 0,
		body_chunks = [],
		body_length = 0,
		chunk_remaining = 0,
		chunk_state = 'size';

	function fail(status_code, message){
		if(stopped)return;
		stopped = true;
		pending = Buffer.alloc(0);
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

				if(has_chunked_encoding(parsed.headers['transfer-encoding'])){
					state = 'chunked';
					chunk_state = 'size';
					chunk_remaining = 0;
					body_chunks = [];
					body_length = 0;
					continue;
				}

				var cl = parse_content_length(parsed.headers['content-length']);
				if(cl === -1){
					fail(400, 'Invalid Content-Length');
					return;
				}

				if(cl !== null){
					if(cl > max_body){
						fail(413, 'Payload Too Large');
						return;
					}
					if(cl === 0){
						emit_request(Buffer.alloc(0));
						continue;
					}
					state = 'body';
					expected_length = cl;
					body_chunks = [];
					body_length = 0;
					continue;
				}

				emit_request(Buffer.alloc(0));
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
				pending = Buffer.alloc(0);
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

					var size_line = pending.subarray(0, crlf).toString('latin1'),
						semi = size_line.indexOf(';'),
						hex = (semi === -1 ? size_line : size_line.slice(0, semi)).trim();

					if(!/^[0-9a-fA-F]+$/.test(hex)){
						fail(400, 'Invalid chunk size');
						return;
					}

					var chunk_size = parseInt(hex, 16);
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
						? Buffer.alloc(0)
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

			pending = pending.byteLength ? Buffer.concat([ pending, buf ]) : buf;
			process();
		},
		reset(){
			stopped = false;
			pending = Buffer.alloc(0);
			reset_for_next();
		},
		stop(){
			stopped = true;
			pending = Buffer.alloc(0);
			body_chunks = [];
		},
		get stopped(){
			return stopped;
		},
	};
};

exports.status_codes = {100:'Continue',101:'Switching Protocols',102:'Processing',103:'Early Hints',200:'OK',201:'Created',202:'Accepted',203:'Non-Authoritative Information',204:'No Content',205:'Reset Content',206:'Partial Content',207:'Multi-Status',208:'Already Reported',226:'IM Used',300:'Multiple Choices',301:'Moved Permanently',302:'Found',303:'See Other',304:'Not Modified',305:'Use Proxy',307:'Temporary Redirect',308:'Permanent Redirect',400:'Bad Request',401:'Unauthorized',402:'Payment Required',403:'Forbidden',404:'Not Found',405:'Method Not Allowed',406:'Not Acceptable',407:'Proxy Authentication Required',408:'Request Timeout',409:'Conflict',410:'Gone',411:'Length Required',412:'Precondition Failed',413:'Payload Too Large',414:'URI Too Long',415:'Unsupported Media Type',416:'Range Not Satisfiable',417:'Expectation Failed',418:'I\'m a Teapot',421:'Misdirected Request',422:'Unprocessable Entity',423:'Locked',424:'Failed Dependency',425:'Too Early',426:'Upgrade Required',428:'Precondition Required',429:'Too Many Requests',431:'Request Header Fields Too Large',451:'Unavailable For Legal Reasons',500:'Internal Server Error',501:'Not Implemented',502:'Bad Gateway',503:'Service Unavailable',504:'Gateway Timeout',505:'HTTP Version Not Supported',506:'Variant Also Negotiates',507:'Insufficient Storage',508:'Loop Detected',509:'Bandwidth Limit Exceeded',510:'Not Extended',511:'Network Authentication Required'};
