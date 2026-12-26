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
const fs_promises_exists = target => fs.promises.access(target, fs.constants.F_OK).then(() => true, () => false);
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
const html = {
	sanitize: string => (string + '').split('').map(char => '&#' + char.charCodeAt() + ';').join(''),
	redirect: url => `<meta http-equiv='refresh' content='0;url=${url}' />`,
};
const create_require = (ctx, res, base, cache = {}, base_require = mod.createRequire(base + '/')) => fn => {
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
const fetch = typeof globalThis.fetch === 'function' ? globalThis.fetch : require('node-fetch');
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
		this.headers = new Headers(impl.headers);
		this.time = new Date();
		this.cookies = new cookies(this.headers.get('cookie'));
		const rawUrl = String(impl.url || '/').replace(/[\/\\]+/g, '/');
		const host = (this.forwarded && this.forwarded.host) || 'localhost';
		this.url = new ReqURL(rawUrl, 'http' + (this.secure ? 's' : '') + '://' + host);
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
		this.headers = new Headers(this[reader.http_impl].headers);
	}
	flush_cookies(){
		if(this.request && this.request.cookies && this.request.cookies.modifications.length){
			for(const value of this.request.cookies.modifications){
				this.headers.append('set-cookie', value);
			}
			this.request.cookies.modifications.length = 0;
		}
	}
	sync_headers(){
		this.flush_cookies();
		const target = this[reader.http_impl].headers;
		if(!target || typeof target !== 'object')return;
		for(const key of Object.keys(target)){
			if(!this.headers.has(key))delete target[key];
		}
		for(const [ key, values ] of this.headers.entriesAll()){
			target[key] = values.length === 1 ? values[0] : values;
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
		this.headers.set('content-type', 'application/json');
		return this.send(JSON.stringify(data));
	}
	redirect(...args){
		const url = args.find(arg => typeof arg === 'string');

		if(typeof url === 'undefined')throw new Error('Invalid URL.');

		this.status(args.find(arg => typeof arg === 'number') || 302);
		this.headers.set('location', url);
		return this.end();
	}
	write_head(status, headers){
		this.flush_cookies();

		if(headers === undefined)headers = this.headers;
		if(headers instanceof Headers){
			const out = {};
			for(const [ key, values ] of headers.entriesAll()){
				out[key] = values.length === 1 ? values[0] : values;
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
	compress(body){
		const accept_encoding = this.parse_accept(this.request ? this.request.headers.get('accept-encoding') || '' : '');
		const types = ['gzip', 'deflate'].concat(this.version > 1 ? 'br' : []);
		const type = types.find(t => accept_encoding.has(t) && accept_encoding.get(t) > 0);
		const identityQ = accept_encoding.has('identity') ? accept_encoding.get('identity') : -1;

		if(!type || (identityQ > 0 && identityQ >= accept_encoding.get(type))){
			return body instanceof stream ? body.pipe(this) : this.end(body);
		}

		const compressed = type === 'br' ? zlib.createBrotliCompress() : type === 'gzip' ? zlib.createGzip() : zlib.createDeflate();

		this.headers.set(this.version > 1 ? 'content-encoding' : 'content-coding', type);

		if(body instanceof stream)body.pipe(compressed);
		else compressed.end(body);

		return compressed.pipe(this);
	}
	do_cache(do_etag, modified){
		if(!this.request)return false;
		if(this.request.headers.get(this.version > 1 ? 'cache-control' : 'pragma') === 'no-cache')return false;

		if(
			(this.request.headers.has('if-modified-since') && !date.compare(modified, this.request.headers.get('if-modified-since'))) ||
			(do_etag && this.request.headers.has('if-none-match') && this.request.headers.get('if-none-match') === this.headers.get('etag'))
		){
			this.status(304);
			this.end();
			return true;
		}
		return false;
	}
	send_file(file, options = {}){
		return new Promise(async (resolve, reject) => {
			let stats;
			const fserr = err => {
				if(err && err.code === 'EISDIR')reject(404);
				else{
					console.error(err);
					reject(404);
				}
			};

			try{
				stats = await fs.promises.stat(file);
			}catch(err){
				return fserr(err);
			}

			if(stats.isDirectory())return reject(404);

			const ext = path.extname(file) || '';
			const isExec = Array.isArray(options.execute) && options.execute.includes(ext);
			const mime = isExec ? 'text/html' : HTTPNodehttpResponse.mimes[ext.slice(1)] || 'application/octet-stream';

			this.status(200);
			this.headers.set('content-type', mime);
			this.headers.set('date', date.format(this.request ? this.request.time : new Date()));

			// executable file
			if(isExec){
				try{
					const data = await fs.promises.readFile(file);
					await this.execute(file, data, true, options.global);
					return resolve();
				}catch(err){
					return fserr(err);
				}
			}

			if(options.last_modified !== false)this.headers.set('last-modified', date.format(stats.mtimeMs));

			if(options.max_age !== undefined && !Number.isNaN(Number(options.max_age))){
				this.headers.set('cache-control', 'max-age=' + options.max_age);
			}

			if(typeof options.set_headers === 'function'){
				try{
					await options.set_headers(this, file, stats);
				}catch(err){
					return reject(err);
				}
			}

			if(this.do_cache(false, stats.mtimeMs))return resolve();

			if(stats.size < 6e6){
				try{
					const data = await fs.promises.readFile(file);
					if(options.etag !== false)this.headers.set('etag', this.etag(data));
					if(this.do_cache(options.etag !== false, stats.mtimeMs))return resolve();
					if(!this.body_sent)this.end(data);
					return resolve();
				}catch(err){
					return fserr(err);
				}
			}

			const readStream = fs.createReadStream(file);
			readStream.on('error', fserr);
			readStream.on('end', () => resolve());
			if(!this.body_sent)this.compress(readStream);
			else resolve();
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

				let text = await fs.promises.readFile(resolved, 'utf8');

				if(path.extname(resolved) === '.js')text = '<?js\n' + text + '\n?>';

				// pass global
				return this.execute(resolved, text, false, ctx);
			},
			require: create_require(ctx, this, path.dirname(filename)),
			filemtime: async file => (await fs.promises.stat(base.file(file))).mtimeMs,
			handle_uncaught: err => {
				base.echo('<pre>' + html.sanitize(err instanceof Error ? err.toString() : err) + '</pre>');

				console.error(err);
			},
			echo: (...args) => (args.forEach(arg => this.write(util.format(arg))), true),
			header: (raw, replace = true, status) => {
				const add_http = raw.toLowerCase().startsWith('http/');
				const data = reader.read_response(add_http ? raw + '\r\n' : 'GET / HTTP/' + (this.version == 1 ? '1.0' : '1.1') + '\r\n' + raw + '\r\n');

				if(typeof status === 'number')this.status(status);
				else if(add_http && typeof data.status === 'number')this.status(data.status, data.message);

				new Headers(data.headers).forEach((value, header) => {
					if(header === 'location' && typeof status !== 'number' && (!add_http || typeof data.status === 'number'))this.status(302);

					if(replace)this.headers.set(header, value);
					else this.headers.append(header, value);
				});
			},
		};

		base.global = ctx;

		return base;
	}
	async execute(source, body, end_auto, ctx = {}){
		this.execute_sent = true;

		const base = this.execute_base(ctx, source);

		try{
			await new AsyncFunction(Object.keys(base), Object.keys(ctx), syntax(body.toString(), source, true)).call(ctx, ...Object.values(base), ...Object.values(ctx));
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

HTTPNodehttpResponse.mimes = {html:'text/html',htm:'text/html',shtml:'text/html',css:'text/css',xml:'text/xml',gif:'image/gif',jpeg:'image/jpeg',jpg:'image/jpeg',js:'application/javascript',atom:'application/atom+xml',rss:'application/rss+xml',mml:'text/mathml',txt:'text/plain',jad:'text/vnd.sun.j2me.app-descriptor',wml:'text/vnd.wap.wml',htc:'text/x-component',png:'image/png',tif:'image/tiff',tiff:'image/tiff',wbmp:'image/vnd.wap.wbmp',ico:'image/x-icon',jng:'image/x-jng',bmp:'image/x-ms-bmp',svg:'image/svg+xml',svgz:'image/svg+xml',webp:'image/webp',woff:'application/font-woff',jar:'application/java-archive',war:'application/java-archive',ear:'application/java-archive',json:'application/json',hqx:'application/mac-binhex40',doc:'application/msword',pdf:'application/pdf',ps:'application/postscript',eps:'application/postscript',ai:'application/postscript',rtf:'application/rtf',m3u8:'application/vnd.apple.mpegurl',xls:'application/vnd.ms-excel',eot:'application/vnd.ms-fontobject',ppt:'application/vnd.ms-powerpoint',wmlc:'application/vnd.wap.wmlc',kml:'application/vnd.google-earth.kml+xml',kmz:'application/vnd.google-earth.kmz','7z':'application/x-7z-compressed',cco:'application/x-cocoa',jardiff:'application/x-java-archive-diff',jnlp:'application/x-java-jnlp-file',run:'application/x-makeself',pl:'application/x-perl',pm:'application/x-perl',prc:'application/x-pilot',pdb:'application/x-pilot',rar:'application/x-rar-compressed',rpm:'application/x-redhat-package-manager',sea:'application/x-sea',swf:'application/x-shockwave-flash',sit:'application/x-stuffit',tcl:'application/x-tcl',tk:'application/x-tcl',der:'application/x-x509-ca-cert',pem:'application/x-x509-ca-cert',crt:'application/x-x509-ca-cert',xpi:'application/x-xpinstall',xhtml:'application/xhtml+xml',xspf:'application/xspf+xml',zip:'application/zip',docx:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',xlsx:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',pptx:'application/vnd.openxmlformats-officedocument.presentationml.presentation',mid:'audio/midi',midi:'audio/midi',kar:'audio/midi',mp3:'audio/mpeg',ogg:'audio/ogg',m4a:'audio/x-m4a',ra:'audio/x-realaudio','3gpp':'video/3gpp','3gp':'video/3gpp',ts:'video/mp2t',mp4:'video/mp4',mpeg:'video/mpeg',mpg:'video/mpeg',mov:'video/quicktime',webm:'video/webm',flv:'video/x-flv',m4v:'video/x-m4v',mng:'video/x-mng',asx:'video/x-ms-asf',asf:'video/x-ms-asf',wmv:'video/x-ms-wmv',avi:'video/x-msvideo',wasm:'application/wasm',ttf:'font/ttf'};

const proxy_impl = (target, ...props) => props.forEach(prop => Object.defineProperty(target.prototype, prop, {
	get(){ return typeof this[reader.http_impl][prop] === 'function' ? this[reader.http_impl][prop].bind(this[reader.http_impl]) : this[reader.http_impl][prop]; },
	set(value){ return this[reader.http_impl][prop] = value; },
}));

proxy_impl(HTTPNodehttpRequest, 'method', 'route', 'server', 'body', 'forwarded', 'secure');
proxy_impl(HTTPNodehttpResponse, 'head_sent', 'body_sent', 'status', 'version');

exports.request = HTTPNodehttpRequest;
exports.response = HTTPNodehttpResponse;
exports.static = (root, options = {}, _static) => _static = Object.assign(async (req, res, next) => {
	const error = async (code, message) => {
		const error_page = !_static.error && _static.fallthrough || !_static.error || await fs.promises.readFile(_static.error).catch(err => err);

		if(!Buffer.isBuffer(error_page))return next();

		res.status(code);
		res.headers.set('content-type', 'text/html');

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

		return res.execute(_static.error, error_page, true, args);
	};

	let file = safe_resolve(_static.root, req.relative);
	if(!file)return error(403);

	let stat = await fs.promises.stat(file).catch(() => false);
	if(!stat)return error(404);

	if(path.basename(file).startsWith('.') && _static.dot_files !== 'allow'){
		return error(_static.dot_files === 'ignore' ? 404 : 403);
	}

	if(_static.index && stat.isDirectory()){
		for(const indexFile of _static.index){
			const candidate = path.join(file, indexFile);
			if(await fs_promises_exists(candidate)){
				// index found but trailing slash needed
				if(!req.url.pathname.endsWith('/') && _static.redirect){
					res.status(301);
					res.headers.set('location', req.url.pathname + '/');
					return res.end();
				}

				file = candidate;
				stat = await fs.promises.stat(file);
				break;
			}
		}
	}

	if(path.basename(file).startsWith('.') && _static.dot_files !== 'allow'){
		return error(_static.dot_files === 'ignore' ? 404 : 403);
	}

	return res.send_file(file, _static).catch(() => error(404));
}, {
	root: root,
	listing: [],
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
	return res.execute(templatePath, await fs.promises.readFile(templatePath), true, { folder: current });
};

exports.ReqURL = ReqURL;
