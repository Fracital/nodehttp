// basic wrapper
'use strict';
const fs = require('fs');
const mod = require('module');
const path = require('path');
const zlib = require('zlib');
const util = require('util');
const crypto = require('crypto');
const stream = require('stream');
const events = require('events');
const AsyncFunction = (async () => {}).constructor;
const template_cache = new Map();
const file_cache = new Map();
let file_cache_bytes = 0;
const FILE_CACHE_MAX_ENTRY_BYTES = 512 * 1024;
const COMPRESSIBLE_MIME_RE = /^(?:text\/|application\/(?:javascript|json|xml|xhtml\+xml|atom\+xml|rss\+xml)|image\/svg\+xml)/i;
const COMPRESS_MIN_BYTES = 1024;
const HEADER_INVALID_RE = /[\r\n\0]/;
const NO_CACHE_RE = /\bno-cache\b/i;
const SUPPORTED_V2 = new Set(['gzip', 'deflate', 'br']);
const SUPPORTED_V1 = new Set(['gzip', 'deflate']);
const BROTLI_OPTS = { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } };
const zlib_compress = {
	br: buf => new Promise((resolve, reject) => zlib.brotliCompress(buf, BROTLI_OPTS, (err, res) => err ? reject(err) : resolve(res))),
	gzip: util.promisify(zlib.gzip),
	deflate: util.promisify(zlib.deflate),
};
const template_cache_get = key => {
	if(!template_cache.has(key))return undefined;
	const fn = template_cache.get(key);
	template_cache.delete(key);
	template_cache.set(key, fn);
	return fn;
};
const template_cache_set = (key, fn) => {
	const max = HTTPNodehttpResponse.template_cache_max;
	if(!(max > 0))return;
	if(template_cache.has(key))template_cache.delete(key);
	else while(template_cache.size >= max){
		template_cache.delete(template_cache.keys().next().value);
	}
	template_cache.set(key, fn);
};
const file_cache_evict = maxBytes => {
	while(file_cache_bytes > maxBytes && file_cache.size > 0){
		const oldestKey = file_cache.keys().next().value;
		const oldest = file_cache.get(oldestKey);
		file_cache.delete(oldestKey);
		file_cache_bytes -= oldest.bytes;
	}
};
const file_cache_get = (file, stats) => {
	const entry = file_cache.get(file);
	if(!entry)return null;
	if(entry.mtimeMs !== stats.mtimeMs || entry.size !== stats.size){
		file_cache.delete(file);
		file_cache_bytes -= entry.bytes;
		return null;
	}
	file_cache.delete(file);
	file_cache.set(file, entry);
	return entry;
};
const file_cache_set = (file, entry) => {
	const maxBytes = HTTPNodehttpResponse.file_cache_max_bytes;
	if(!(maxBytes > 0) || entry.bytes > maxBytes)return;
	const prev = file_cache.get(file);
	if(prev){
		file_cache.delete(file);
		file_cache_bytes -= prev.bytes;
	}
	file_cache.set(file, entry);
	file_cache_bytes += entry.bytes;
	file_cache_evict(maxBytes);
};
const file_cache_add_compressed = (file, entry, enc, buf) => {
	if(entry.compressed[enc])return;
	const maxBytes = HTTPNodehttpResponse.file_cache_max_bytes;
	if(!(maxBytes > 0) || entry.bytes + buf.byteLength > maxBytes)return;
	entry.compressed[enc] = buf;
	entry.bytes += buf.byteLength;
	if(file_cache.get(file) === entry){
		file_cache_bytes += buf.byteLength;
		file_cache_evict(maxBytes);
	}
};
const get_req_header = (req, name) => {
	if(!req)return null;
	if(req._headers !== null)return req._headers.get(name);
	const raw = req[reader.http_impl].headers;
	if(!raw)return null;
	const val = raw[name];
	if(val === undefined)return null;
	return Array.isArray(val) ? val.join(', ') : String(val);
};
const set_res_header = (res, key, value) => {
	if(res._headers === null)res[reader.http_impl].headers[key] = value;
	else res._headers.set(key, value);
};
const get_res_header = (res, key) => {
	if(res._headers === null){
		const val = res[reader.http_impl].headers[key];
		return val === undefined ? null : (Array.isArray(val) ? val.join(', ') : String(val));
	}
	return res._headers.get(key);
};
const del_res_header = (res, key) => {
	if(res._headers === null)delete res[reader.http_impl].headers[key];
	else res._headers.delete(key);
};
const append_vary_res = (res, field) => {
	const existing = get_res_header(res, 'vary');
	if(!existing){
		set_res_header(res, 'vary', field);
		return;
	}
	const parts = existing.split(',').map(p => p.trim().toLowerCase());
	if(parts.includes('*') || parts.includes(field.toLowerCase()))return;
	set_res_header(res, 'vary', existing + ', ' + field);
};
const strip_weak = tag => (tag.startsWith('W/') || tag.startsWith('w/')) ? tag.slice(2) : tag;
const etag_matches = (ifNoneMatch, etag) => {
	const header = String(ifNoneMatch).trim();
	if(header === '*')return true;
	if(!etag)return false;
	const target = strip_weak(String(etag).trim());
	if(strip_weak(header) === target)return true;
	if(!header.includes(','))return false;
	const parts = header.split(',');
	for(let i = 0; i < parts.length; i++){
		const part = parts[i].trim();
		if(part === '*' || strip_weak(part) === target)return true;
	}
	return false;
};
const has_dot_segment = (resolvedRoot, file) => {
	const rel = path.relative(resolvedRoot, file);
	if(!rel)return false;
	const parts = rel.split(path.sep);
	for(let i = 0; i < parts.length; i++){
		if(parts[i].startsWith('.'))return true;
	}
	return false;
};
const normalize_raw_url = url => {
	const str = String(url || '/');
	let sep = str.indexOf('?');
	const hash = str.indexOf('#');
	if(hash !== -1 && (sep === -1 || hash < sep))sep = hash;
	const rawPath = sep === -1 ? str : str.slice(0, sep);
	const suffix = sep === -1 ? '' : str.slice(sep);
	const cleanPath = rawPath.replace(/[\/\\]+/g, '/');
	return (cleanPath.charCodeAt(0) === 47 ? cleanPath : '/' + cleanPath) + suffix;
};
const build_req_url = req => {
	const impl = req[reader.http_impl];
	const rawUrl = normalize_raw_url(impl.url);
	const proto = req.secure ? 'https://' : 'http://';
	const host = (req.forwarded && req.forwarded.host) || 'localhost';
	try{
		return new ReqURL(rawUrl, proto + host);
	}catch(err){
		try{
			return new ReqURL(rawUrl, proto + 'localhost');
		}catch(err2){
			return new ReqURL('/', proto + 'localhost');
		}
	}
};
const safe_resolve = (base, reqRelative = '/') => {
	const resolvedBase = path.resolve(base);
	let decoded = String(reqRelative || '/');
	try{
		decoded = decodeURIComponent(decoded);
	}catch(err){
		return null;
	}
	if(decoded.includes('\0'))return null;
	const target = path.resolve(resolvedBase, '.' + path.posix.sep + decoded.replace(/\\/g, '/').replace(/^\/+/, ''));
	if(target !== resolvedBase && !target.startsWith(resolvedBase + path.sep))return null;
	return target;
};
const HTML_ESCAPE_RE = /[&<>"']/g;
const HTML_ESCAPE_MAP = {
	'&': '&amp;',
	'<': '&lt;',
	'>': '&gt;',
	'"': '&quot;',
	"'": '&#39;',
};
const html = {
	sanitize: string => String(string).replace(HTML_ESCAPE_RE, ch => HTML_ESCAPE_MAP[ch]),
	redirect: url => `<meta http-equiv='refresh' content='0;url=${html.sanitize(url)}' />`,
};
const create_require = (ctx, res, base, cache = {}, base_require) => fn => {
	if(!base_require)base_require = mod.createRequire(base + '/');
	const resolved = base_require.resolve(fn);

	// internal module
	if(!fs.existsSync(resolved))return require(resolved);

	if(cache[resolved])return cache[resolved].exports;

	const entry = cache[resolved] = Object.setPrototypeOf({
		_exports: {},
		get exports(){ return this._exports; },
		set exports(v){ return this._exports = v; },
		filename: resolved,
		id: resolved,
		path: path.dirname(resolved),
		loaded: true,
		children: [],
	}, null);
	const ext = path.extname(resolved);
	const script = (ext === '.json' ? 'module.exports=' : '') + fs.readFileSync(resolved) + '\n//@ sourceURL=' + resolved;
	const args = res.execute_base(ctx, resolved);

	new Function('module', 'exports', Object.keys(args), script)(entry, entry.exports, ...Object.values(args));

	return entry.exports;
};
const date = require('./date');
const fetch = globalThis.fetch;
const syntax = require('./syntax');
const reader = require('../reader');
const cookies = require('./cookies');
const Headers = require('./headers');

class ReqURL extends URL {
	get path(){
		return this.href.slice(this.origin.length);
	}
}

class HTTPNodehttpRequest extends events {
	constructor(impl){
		super();

		this[reader.http_impl] = impl;
		this._headers = null;
		this._cookies = null;
		this._url = null;
		this._time = null;
	}
	get headers(){
		if(this._headers === null)this._headers = new Headers(this[reader.http_impl].headers);
		return this._headers;
	}
	set headers(v){
		this._headers = v;
	}
	get time(){
		if(this._time === null)this._time = new Date();
		return this._time;
	}
	set time(v){
		this._time = v;
	}
	get cookies(){
		if(this._cookies === null){
			const raw = this._headers !== null
				? this._headers.get('cookie')
				: this[reader.http_impl].headers && this[reader.http_impl].headers['cookie'];
			this._cookies = new cookies(Array.isArray(raw) ? raw.join('; ') : raw);
		}
		return this._cookies;
	}
	set cookies(v){
		this._cookies = v;
	}
	get url(){
		if(this._url === null)this._url = build_req_url(this);
		return this._url;
	}
	set url(v){
		this._url = v;
	}
	// relative from route
	get relative(){
		if(!this.route)return this.url.pathname;
		const routePath = this.route.path === '*' ? '/' : (this.route.path || '');
		const routeLen = typeof routePath === 'string' ? routePath.length : 0;
		const raw = this.url.pathname.slice(routeLen);
		return path.posix.resolve('/', raw || '/');
	}
}

class HTTPNodehttpResponse extends events {
	constructor(impl){
		super();

		this[reader.http_impl] = impl;
		this._headers = null;
	}
	get headers(){
		if(this._headers === null)this._headers = new Headers(this[reader.http_impl].headers);
		return this._headers;
	}
	set headers(v){
		this._headers = v;
	}
	status(code, message){
		return this[reader.http_impl].status(code, message);
	}
	flush_cookies(){
		const c = this.request && this.request._cookies;
		if(!c || !c.modifications.length)return;
		if(this._headers !== null){
			for(let i = 0; i < c.modifications.length; i++){
				this._headers.append('set-cookie', c.modifications[i]);
			}
		}else{
			const target = this[reader.http_impl].headers;
			if(target && typeof target === 'object'){
				const existing = target['set-cookie'];
				if(existing === undefined){
					target['set-cookie'] = c.modifications.length === 1 ? c.modifications[0] : c.modifications.slice();
				}else if(Array.isArray(existing)){
					for(let i = 0; i < c.modifications.length; i++)existing.push(c.modifications[i]);
				}else{
					target['set-cookie'] = [ existing, ...c.modifications ];
				}
			}
		}
		c.modifications.length = 0;
	}
	sync_headers(){
		this.flush_cookies();
		if(this._headers === null)return;
		const target = this[reader.http_impl].headers;
		if(!target || typeof target !== 'object')return;
		const data = this._headers.data;
		for(const key in target){
			if(!(key in data))delete target[key];
		}
		for(const key in data){
			const val = data[key];
			target[key] = Array.isArray(val) ? (val.length === 1 ? val[0] : val) : val;
		}
	}
	etag(data){
		return '"' + Buffer.byteLength(data || '').toString(16) + '-' + crypto.createHash('sha1').update(data || '', 'utf8').digest('base64').substring(0, 27) + '"';
	}
	send(data){
		if(typeof data === 'number'){
			this.status(data);
			return this.end();
		}

		return this.end(data);
	}
	json(data){
		if(this._headers === null){
			this[reader.http_impl].headers['content-type'] = 'application/json';
		}else{
			this._headers.set('content-type', 'application/json');
		}
		return this.end(JSON.stringify(data));
	}
	redirect(...args){
		const url = args.find(arg => typeof arg === 'string');

		if(typeof url === 'undefined')throw new Error('Invalid URL.');
		if(HEADER_INVALID_RE.test(url))throw new TypeError('Invalid redirect URL');

		this.status(args.find(arg => typeof arg === 'number') || 302);
		if(this._headers === null){
			this[reader.http_impl].headers['location'] = url;
		}else{
			this._headers.set('location', url);
		}
		return this.end();
	}
	write_head(status, headers){
		this.flush_cookies();

		if(headers === undefined){
			if(this._headers === null){
				return this[reader.http_impl].write_head(status, this[reader.http_impl].headers);
			}
			headers = this._headers;
		}
		if(headers instanceof Headers){
			const out = {};
			const data = headers.data;
			for(const key in data){
				const val = data[key];
				out[key] = Array.isArray(val) ? (val.length === 1 ? val[0] : val) : val;
			}
			headers = out;
		}

		return this[reader.http_impl].write_head(status, headers);
	}
	write(data){
		if(!this[reader.http_impl].head_sent)this.sync_headers();
		return this[reader.http_impl].write(data);
	}
	end(data){
		if(!this[reader.http_impl].head_sent)this.sync_headers();
		return this[reader.http_impl].end(data);
	}
	parse_accept(string){
		const entries = [];
		if(typeof string !== 'string' || !string)return new Map();

		for(const part of string.split(',')){
			const trimmed = part.trim();
			if(!trimmed)continue;
			trimmed.replace(/^([a-zA-Z0-9*\/+-]+)(?:\s*;\s*q=([\d.]+))?/, (match, label, weight) => {
				const key = (label.startsWith('x-') ? label.slice(2) : label).toLowerCase();
				const q = weight === undefined ? 1 : parseFloat(weight);
				if(!Number.isNaN(q))entries.push([key, q]);
			});
		}

		entries.sort((a, b) => b[1] - a[1]);
		return new Map(entries);
	}
	select_encoding(acceptHeader, version = this.version){
		if(typeof acceptHeader !== 'string' || !acceptHeader)return null;
		const supported = version > 1 ? SUPPORTED_V2 : SUPPORTED_V1;

		if(!acceptHeader.includes(';')){
			const lower = acceptHeader.toLowerCase();
			if(!lower.includes('identity')){
				const parts = lower.split(',');
				for(let i = 0; i < parts.length; i++){
					let enc = parts[i].trim();
					if(enc.startsWith('x-'))enc = enc.slice(2);
					if(supported.has(enc))return enc;
				}
				return null;
			}
		}

		const accept_encoding = this.parse_accept(acceptHeader);
		const identityQ = accept_encoding.has('identity') ? accept_encoding.get('identity') : -1;

		for(const [ enc, q ] of accept_encoding.entries()){
			if(q <= 0)continue;
			if(supported.has(enc)){
				if(identityQ > 0 && identityQ >= q)return null;
				return enc;
			}
		}

		return null;
	}
	compress(body){
		const type = this.select_encoding(get_req_header(this.request, 'accept-encoding') || '', this.version);

		if(!type){
			return body instanceof stream ? body.pipe(this) : this.end(body);
		}

		const compressed = type === 'br' ? zlib.createBrotliCompress(BROTLI_OPTS) : type === 'gzip' ? zlib.createGzip() : zlib.createDeflate();
		compressed.on('error', err => {
			console.error(err);
			if(!this.body_sent)this.end();
		});

		set_res_header(this, this.version > 1 ? 'content-encoding' : 'content-coding', type);

		if(body instanceof stream)body.pipe(compressed);
		else compressed.end(body);

		return compressed.pipe(this);
	}
	do_cache(do_etag, modified){
		if(!this.request)return false;
		const cc = get_req_header(this.request, this.version > 1 ? 'cache-control' : 'pragma');
		if(cc && NO_CACHE_RE.test(cc))return false;

		const inm = get_req_header(this.request, 'if-none-match');
		if(inm !== null){
			if(!do_etag)return false;
			if(etag_matches(inm, get_res_header(this, 'etag'))){
				this.status(304);
				this.end();
				return true;
			}
			return false;
		}

		const ims = get_req_header(this.request, 'if-modified-since');
		if(ims !== null){
			const parsedIms = date.parse(ims);
			if(!Number.isNaN(parsedIms.getTime()) && !date.compare(modified, parsedIms)){
				this.status(304);
				this.end();
				return true;
			}
		}
		return false;
	}
	send_file(file, options = {}, _stats){
		return new Promise(async (resolve, reject) => {
			let stats = options.stats || _stats;
			const fserr = err => {
				if(err && err.code === 'EISDIR')reject(404);
				else{
					console.error(err);
					reject(404);
				}
			};

			if(!stats){
				try{
					stats = await fs.promises.stat(file);
				}catch(err){
					return fserr(err);
				}
			}

			if(stats.isDirectory())return reject(404);

			const ext = path.extname(file) || '';
			const isExec = Array.isArray(options.execute) && options.execute.includes(ext);
			const mime = isExec ? 'text/html' : HTTPNodehttpResponse.mimes[ext.slice(1)] || 'application/octet-stream';

			this.status(200);
			set_res_header(this, 'content-type', mime);
			set_res_header(this, 'date', date.format(this.request && this.request._time ? this.request._time : Date.now()));

			// executable file
			if(isExec){
				try{
					await this.execute_file(file, true, options.global, { stats });
					return resolve();
				}catch(err){
					return fserr(err);
				}
			}

			const isHead = Boolean(this.request && this.request.method === 'HEAD');
			const cached = !isHead && stats.size <= FILE_CACHE_MAX_ENTRY_BYTES ? file_cache_get(file, stats) : null;

			if(options.accept_ranges !== false)set_res_header(this, 'accept-ranges', 'bytes');

			if(options.last_modified !== false){
				set_res_header(this, 'last-modified', cached ? cached.lastModified : date.format(stats.mtimeMs));
			}

			if(options.max_age !== undefined && !Number.isNaN(Number(options.max_age))){
				set_res_header(this, 'cache-control', 'max-age=' + options.max_age);
			}

			if(typeof options.set_headers === 'function'){
				try{
					await options.set_headers(this, file, stats);
				}catch(err){
					return reject(err);
				}
			}

			if(this.do_cache(false, stats.mtimeMs))return resolve();

			const rangeHdr = options.accept_ranges !== false && stats.size > 0 ? get_req_header(this.request, 'range') : null;
			if(rangeHdr !== null){
				const rangeHeader = rangeHdr.trim();
				const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
				if(match){
					const startStr = match[1];
					const endStr = match[2];
					let start;
					let end;
					let valid = true;

					if(startStr === '' && endStr === ''){
						valid = false;
					}else if(startStr === ''){
						const suffix = Number(endStr);
						if(!Number.isFinite(suffix) || suffix <= 0){
							valid = false;
						}else{
							start = Math.max(0, stats.size - suffix);
							end = stats.size - 1;
						}
					}else{
						start = Number(startStr);
						end = endStr === '' ? stats.size - 1 : Math.min(Number(endStr), stats.size - 1);
						if(!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= stats.size || start > end){
							valid = false;
						}
					}

					if(!valid){
						this.status(416);
						set_res_header(this, 'content-range', `bytes */${stats.size}`);
						set_res_header(this, 'content-length', '0');
						del_res_header(this, 'transfer-encoding');
						if(!this.body_sent)this.end();
						return resolve();
					}

					this.status(206);
					set_res_header(this, 'content-range', `bytes ${start}-${end}/${stats.size}`);
					set_res_header(this, 'content-length', String(end - start + 1));
					// Response defaults to transfer-encoding: chunked on HTTP/1.1; remove it when setting content-length
					del_res_header(this, 'transfer-encoding');

					if(this.body_sent)return resolve();
					if(isHead){
						this.end();
						return resolve();
					}

					const rangeStream = fs.createReadStream(file, { start, end });
					let settled = false;
					rangeStream.on('error', err => {
						if(settled)return;
						settled = true;
						if(this.head_sent){
							if(!this.body_sent)this.end();
							return resolve();
						}
						fserr(err);
					});
					rangeStream.on('data', chunk => this.write(chunk));
					rangeStream.on('end', () => {
						if(settled)return;
						settled = true;
						if(!this.body_sent)this.end();
						resolve();
					});
					return;
				}
			}

			if(isHead){
				set_res_header(this, 'content-length', String(stats.size));
				del_res_header(this, 'transfer-encoding');
				if(!this.body_sent)this.end();
				return resolve();
			}

			if(stats.size < 6e6){
				try{
					let entry = cached;
					let data;
					if(entry){
						data = entry.rawBuf;
					}else{
						data = await fs.promises.readFile(file);
						if(stats.size <= FILE_CACHE_MAX_ENTRY_BYTES){
							entry = {
								mtimeMs: stats.mtimeMs,
								size: stats.size,
								lastModified: date.format(stats.mtimeMs),
								etag: options.etag !== false ? this.etag(data) : null,
								rawBuf: data,
								compressed: Object.create(null),
								bytes: data.byteLength,
							};
							file_cache_set(file, entry);
						}
					}

					const canCompress = options.compress !== false && stats.size >= COMPRESS_MIN_BYTES && COMPRESSIBLE_MIME_RE.test(mime);
					let encoding = null;

					if(canCompress){
						append_vary_res(this, 'Accept-Encoding');
						encoding = this.select_encoding(get_req_header(this.request, 'accept-encoding') || '', this.version);
					}

					if(options.etag !== false){
						if(entry && !entry.etag)entry.etag = this.etag(data);
						let tag = entry ? entry.etag : this.etag(data);
						if(encoding)tag = tag.slice(0, -1) + '-' + encoding + '"';
						set_res_header(this, 'etag', tag);
					}

					if(this.do_cache(options.etag !== false, stats.mtimeMs))return resolve();

					let payload = data;
					if(encoding){
						if(entry && entry.compressed[encoding]){
							payload = entry.compressed[encoding];
						}else{
							payload = await zlib_compress[encoding](data);
							if(entry)file_cache_add_compressed(file, entry, encoding, payload);
						}
						set_res_header(this, this.version > 1 ? 'content-encoding' : 'content-coding', encoding);
					}

					if(!this.body_sent)this.end(payload);
					return resolve();
				}catch(err){
					return fserr(err);
				}
			}

			if(this.body_sent)return resolve();

			const canCompress = options.compress !== false && COMPRESSIBLE_MIME_RE.test(mime);
			let encoding = null;
			if(canCompress){
				append_vary_res(this, 'Accept-Encoding');
				encoding = this.select_encoding(get_req_header(this.request, 'accept-encoding') || '', this.version);
			}

			const readStream = fs.createReadStream(file);
			let settled = false;
			const onErr = err => {
				if(settled)return;
				settled = true;
				readStream.destroy();
				if(this.head_sent){
					if(!this.body_sent)this.end();
					return resolve();
				}
				fserr(err);
			};
			readStream.on('error', onErr);

			if(encoding){
				const compressed = encoding === 'br'
					? zlib.createBrotliCompress(BROTLI_OPTS)
					: encoding === 'gzip'
						? zlib.createGzip()
						: zlib.createDeflate();
				set_res_header(this, this.version > 1 ? 'content-encoding' : 'content-coding', encoding);
				compressed.on('error', err => {
					compressed.destroy();
					onErr(err);
				});
				compressed.on('data', chunk => this.write(chunk));
				compressed.on('end', () => {
					if(settled)return;
					settled = true;
					if(!this.body_sent)this.end();
					resolve();
				});
				readStream.pipe(compressed);
			}else{
				set_res_header(this, 'content-length', String(stats.size));
				del_res_header(this, 'transfer-encoding');
				readStream.on('data', chunk => this.write(chunk));
				readStream.on('end', () => {
					if(settled)return;
					settled = true;
					if(!this.body_sent)this.end();
					resolve();
				});
			}
		});
	}
	execute_base(ctx, filename){
		const base = {
			__dirname: path.dirname(filename),
			__filename: filename,
			count(obj){
				if(typeof obj === 'string' || Array.isArray(obj))return obj.length;
				else if(obj && typeof obj === 'object')return Object.keys(obj).length;

				throw new TypeError('`obj` must be a string or object');
			},
			file(file){
				return path.resolve(base.__dirname, file);
			},
			html: html,
			fetch: fetch,
			setTimeout: setTimeout,
			setInterval: setInterval,
			clearTimeout: clearTimeout,
			clearInterval: clearInterval,
			process: process,
			req: this.request,
			res: this,
			server: this.request ? this.request.server : undefined,
			nodehttp: exports,
			fs: fs,
			path: path,
			btoa: str => Buffer.from(str || '', 'utf8').toString('base64'),
			atob: str => Buffer.from(str || '', 'base64').toString('utf8'),
			include: async file => {
				if(typeof file !== 'string')throw new TypeError('`file` must be a string');

				const resolved = path.isAbsolute(file) ? path.resolve(file) : path.resolve(base.__dirname, file);
				const resolvedBase = path.resolve(base.__dirname);
				if(resolved !== resolvedBase && !resolved.startsWith(resolvedBase + path.sep)){
					throw new Error('Access denied: include path outside base directory');
				}

				// pass global
				return this.execute_file(resolved, false, ctx, { wrapJs: path.extname(resolved) === '.js' });
			},
			require: create_require(ctx, this, path.dirname(filename)),
			filemtime: async file => (await fs.promises.stat(base.file(file))).mtimeMs,
			handle_uncaught: err => {
				base.echo('<pre>' + html.sanitize(err instanceof Error ? err.toString() : err) + '</pre>');

				console.error(err);
			},
			echo: (...args) => (args.forEach(arg => this.write(util.format(arg))), true),
			header: (raw, replace = true, status) => {
				if(raw === undefined || raw === null)return;
				const lines = String(raw).split(/\r?\n/);
				let idx = 0;
				while(idx < lines.length && !lines[idx].trim())idx++;
				if(idx >= lines.length)return;

				let hasStatusLine = false;
				let parsedStatus;
				let parsedMessage;
				const statusMatch = /^HTTP\/\d(?:\.\d)?\s+(\d{3})(?:\s+(.*))?$/i.exec(lines[idx].trim());
				if(statusMatch){
					hasStatusLine = true;
					parsedStatus = Number(statusMatch[1]);
					parsedMessage = statusMatch[2] ? statusMatch[2].trim() || undefined : undefined;
					idx++;
				}

				if(typeof status === 'number')this.status(status);
				else if(hasStatusLine)this.status(parsedStatus, parsedMessage);

				const seen = new Set();
				for(; idx < lines.length; idx++){
					const line = lines[idx];
					if(!line.trim())continue;
					const colon = line.indexOf(':');
					if(colon <= 0)continue;
					const name = line.slice(0, colon).trim().toLowerCase();
					if(!name)continue;
					const value = line.slice(colon + 1).trim();

					if(name === 'location' && typeof status !== 'number' && !hasStatusLine){
						this.status(302);
					}

					if(replace && !seen.has(name))this.headers.set(name, value);
					else this.headers.append(name, value);
					seen.add(name);
				}
			},
		};

		base.global = ctx;

		return base;
	}
	async execute_file(filePath, end_auto, ctx = {}, opts = {}){
		if(!ctx || typeof ctx !== 'object')ctx = {};
		const stats = opts.stats || await fs.promises.stat(filePath);
		const wrapJs = Boolean(opts.wrapJs);
		const ctxKeys = Object.keys(ctx);
		const cacheKey = 'f\0' + filePath + '\0' + stats.mtimeMs + '\0' + stats.size + '\0' + (wrapJs ? '1' : '0') + '\0' + ctxKeys.join('\0');

		let fn = template_cache_get(cacheKey);
		let text;
		if(!fn){
			text = await fs.promises.readFile(filePath, 'utf8');
			if(wrapJs)text = '<?js\n' + text + '\n?>';
		}

		this.execute_sent = true;
		const base = this.execute_base(ctx, filePath);

		try{
			if(!fn){
				fn = new AsyncFunction(Object.keys(base), ctxKeys, syntax(text, filePath, true));
				template_cache_set(cacheKey, fn);
			}
			await fn.call(ctx, ...Object.values(base), ...Object.values(ctx));
		}catch(err){
			console.error(err);
			if(!this.body_sent){
				return this[end_auto ? 'end' : 'write']('<pre>' + html.sanitize(util.format(err)) + '</pre>');
			}
			return;
		}

		if(end_auto && !this.body_sent)this.end();
	}
	async execute(source, body, end_auto, ctx = {}){
		if(!ctx || typeof ctx !== 'object')ctx = {};
		this.execute_sent = true;

		const base = this.execute_base(ctx, source);
		const bodyStr = body.toString();
		const ctxKeys = Object.keys(ctx);
		const bodySig = crypto.createHash('sha1').update(bodyStr, 'utf8').digest('base64');
		const cacheKey = 'm\0' + source + '\0' + bodyStr.length + '\0' + bodySig + '\0' + ctxKeys.join('\0');

		try{
			let fn = template_cache_get(cacheKey);
			if(!fn){
				fn = new AsyncFunction(Object.keys(base), ctxKeys, syntax(bodyStr, source, true));
				template_cache_set(cacheKey, fn);
			}
			await fn.call(ctx, ...Object.values(base), ...Object.values(ctx));
		}catch(err){
			console.error(err);
			if(!this.body_sent){
				return this[end_auto ? 'end' : 'write']('<pre>' + html.sanitize(util.format(err)) + '</pre>');
			}
			return;
		}

		if(end_auto && !this.body_sent)this.end();
	}
}

HTTPNodehttpResponse.template_cache_max = 256;
HTTPNodehttpResponse.clear_template_cache = () => template_cache.clear();
HTTPNodehttpResponse.file_cache_max_bytes = 32 * 1024 * 1024;
HTTPNodehttpResponse.clear_file_cache = () => {
	file_cache.clear();
	file_cache_bytes = 0;
};

HTTPNodehttpResponse.mimes = {html:'text/html',htm:'text/html',shtml:'text/html',css:'text/css',xml:'text/xml',gif:'image/gif',jpeg:'image/jpeg',jpg:'image/jpeg',js:'application/javascript',atom:'application/atom+xml',rss:'application/rss+xml',mml:'text/mathml',txt:'text/plain',jad:'text/vnd.sun.j2me.app-descriptor',wml:'text/vnd.wap.wml',htc:'text/x-component',png:'image/png',tif:'image/tiff',tiff:'image/tiff',wbmp:'image/vnd.wap.wbmp',ico:'image/x-icon',jng:'image/x-jng',bmp:'image/x-ms-bmp',svg:'image/svg+xml',svgz:'image/svg+xml',webp:'image/webp',woff:'application/font-woff',jar:'application/java-archive',war:'application/java-archive',ear:'application/java-archive',json:'application/json',hqx:'application/mac-binhex40',doc:'application/msword',pdf:'application/pdf',ps:'application/postscript',eps:'application/postscript',ai:'application/postscript',rtf:'application/rtf',m3u8:'application/vnd.apple.mpegurl',xls:'application/vnd.ms-excel',eot:'application/vnd.ms-fontobject',ppt:'application/vnd.ms-powerpoint',wmlc:'application/vnd.wap.wmlc',kml:'application/vnd.google-earth.kml+xml',kmz:'application/vnd.google-earth.kmz','7z':'application/x-7z-compressed',cco:'application/x-cocoa',jardiff:'application/x-java-archive-diff',jnlp:'application/x-java-jnlp-file',run:'application/x-makeself',pl:'application/x-perl',pm:'application/x-perl',prc:'application/x-pilot',pdb:'application/x-pilot',rar:'application/x-rar-compressed',rpm:'application/x-redhat-package-manager',sea:'application/x-sea',swf:'application/x-shockwave-flash',sit:'application/x-stuffit',tcl:'application/x-tcl',tk:'application/x-tcl',der:'application/x-x509-ca-cert',pem:'application/x-x509-ca-cert',crt:'application/x-x509-ca-cert',xpi:'application/x-xpinstall',xhtml:'application/xhtml+xml',xspf:'application/xspf+xml',zip:'application/zip',docx:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',xlsx:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',pptx:'application/vnd.openxmlformats-officedocument.presentationml.presentation',mid:'audio/midi',midi:'audio/midi',kar:'audio/midi',mp3:'audio/mpeg',ogg:'audio/ogg',m4a:'audio/x-m4a',ra:'audio/x-realaudio','3gpp':'video/3gpp','3gp':'video/3gpp',ts:'video/mp2t',mp4:'video/mp4',mpeg:'video/mpeg',mpg:'video/mpeg',mov:'video/quicktime',webm:'video/webm',flv:'video/x-flv',m4v:'video/x-m4v',mng:'video/x-mng',asx:'video/x-ms-asf',asf:'video/x-ms-asf',wmv:'video/x-ms-wmv',avi:'video/x-msvideo',wasm:'application/wasm',ttf:'font/ttf'};

const proxy_impl = (target, ...props) => props.forEach(prop => Object.defineProperty(target.prototype, prop, {
	get(){ return this[reader.http_impl][prop]; },
	set(value){ return this[reader.http_impl][prop] = value; },
}));

proxy_impl(HTTPNodehttpRequest, 'method', 'route', 'server', 'body', 'forwarded', 'secure');
proxy_impl(HTTPNodehttpResponse, 'head_sent', 'body_sent', 'version');

exports.request = HTTPNodehttpRequest;
exports.response = HTTPNodehttpResponse;
exports.static = (root, options = {}, _static) => {
	let cachedRoot = null;
	let resolvedRoot = null;
	const getResolvedRoot = () => {
		if(_static.root !== cachedRoot){
			cachedRoot = _static.root;
			resolvedRoot = path.resolve(cachedRoot);
		}
		return resolvedRoot;
	};
	return _static = Object.assign(async (req, res, next) => {
		const error = async (code, message) => {
			if(!_static.error)return next();

			const errStat = await fs.promises.stat(_static.error).catch(() => null);
			if(!errStat || !errStat.isFile())return next();

			res.status(code);
			set_res_header(res, 'content-type', 'text/html');

			const args = {
				error: {
					title: code + ' ' + reader.status_codes[code],
					code: code,
					message: message,
				},
			};

			if(message){
				let formatted = util.format(message);
				if(message instanceof Error)formatted = '<pre>' + formatted + '</pre>';
				args.error.message = formatted;
			}

			return res.execute_file(_static.error, true, args, { stats: errStat });
		};

		const rootDir = getResolvedRoot();
		let file = safe_resolve(rootDir, req.relative);
		if(!file)return error(403);

		let stat = await fs.promises.stat(file).catch(() => null);
		if(!stat)return error(404);

		if(_static.dot_files !== 'allow' && has_dot_segment(rootDir, file)){
			return error(_static.dot_files === 'ignore' ? 404 : 403);
		}

		if(_static.index && stat.isDirectory()){
			for(const indexFile of _static.index){
				const candidate = path.join(file, indexFile);
				const candStat = await fs.promises.stat(candidate).catch(() => null);
				if(candStat){
					// index found but trailing slash needed
					if(!req.url.pathname.endsWith('/') && _static.redirect){
						res.status(301);
						set_res_header(res, 'location', req.url.pathname + '/');
						return res.end();
					}

					file = candidate;
					stat = candStat;
					break;
				}
			}
		}

		if(_static.dot_files !== 'allow' && has_dot_segment(rootDir, file)){
			return error(_static.dot_files === 'ignore' ? 404 : 403);
		}

		return res.send_file(file, _static, stat).catch(() => error(404));
	}, {
		root: root,
		index: [ 'index.html', 'index.php' ],
		execute: ['.php', '.jhtml'],
		etag: true,
		fallthrough: true,
		error: false,
		last_modified: true,
		redirect: true,
		dot_files: 'ignore',
		max_age: 31536000,
	}, options);
};

exports.listing = folder => async (req, res, next) => {
	const current = safe_resolve(folder, req.relative);
	if(!current){
		res.status(403);
		return res.end('Forbidden');
	}

	const stat = await fs.promises.stat(current).catch(() => null);
	if(!stat || !stat.isDirectory())return next();

	const templatePath = path.join(__dirname, 'listing.php');
	res.headers.set('content-type', 'text/html');
	return res.execute_file(templatePath, true, { folder: current });
};

exports.ReqURL = ReqURL;
