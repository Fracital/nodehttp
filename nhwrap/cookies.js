// CookieStore implementation
'use strict';

class CookieStore {
	constructor(value){
		this.value = Object.create(null);

		this.read(value);

		// set-cookie
		this.modifications = [];
	}
	read(value){
		if(typeof value === 'string' && value){
			Object.assign(this.value, CookieStore.parse_object(value, true));
		}
	}
	equals_cookie(c1, c2){
		if(!c1 || !c2)return false;

		if(typeof c1 === 'string')c1 = { name: c1 };
		if(typeof c2 === 'string')c2 = { name: c2 };

		return c1.name === c2.name;
	}
	get(cookie){
		const name = typeof cookie === 'string' ? cookie : (cookie && typeof cookie === 'object' ? cookie.name : undefined);
		if(typeof name !== 'string')return undefined;
		const entry = this.value[name];
		return entry !== undefined ? Object.assign({}, entry) : undefined;
	}
	getAll(cookie){
		const name = typeof cookie === 'string' ? cookie : (cookie && typeof cookie === 'object' ? cookie.name : undefined);
		if(typeof name !== 'string')return undefined;
		const entry = this.value[name];
		return entry !== undefined ? [ Object.assign({}, entry) ] : undefined;
	}
	delete(cookie){
		const name = typeof cookie === 'string' ? cookie : (cookie && typeof cookie === 'object' ? cookie.name : undefined);
		if(typeof name !== 'string')return;
		if(this.value[name] !== undefined){
			delete this.value[name];
			this.modifications.push(`${name}=;`);
		}
	}
	set(name, value, options){
		let cookie;

		if(typeof name === 'string'){
			cookie = Object.assign({}, options && typeof options === 'object' ? options : null, { name, value });
		}else if(name && typeof name === 'object'){
			cookie = Object.assign({}, name);
		}else{
			throw new TypeError('Cookie name must be a string or cookie object');
		}

		if(typeof cookie.name !== 'string' || !cookie.name){
			throw new TypeError('Cookie name must be a non-empty string');
		}

		this.value[cookie.name] = cookie;

		const formatted = CookieStore.format(cookie);
		if(formatted)this.modifications.push(formatted);
	}
}

CookieStore.max_size = 4096;

CookieStore.parse = string => {
	const array = [];

	if(typeof string === 'string')string.split(';').forEach(raw => {
		const data = raw.trim();
		if(!data)return;

		const eq = data.indexOf('=');
		const name = eq === -1 ? data : data.slice(0, eq).trim();
		const value = eq === -1 ? '' : data.slice(eq + 1).trim();
		const lower_name = name.toLowerCase();

		if(['domain', 'expires', 'path', 'httponly', 'samesite', 'secure', 'max-age', 'priority'].includes(lower_name)){
			const cookie = array[array.length - 1];

			if(cookie)switch(lower_name){
				case 'expires':
					cookie.expires = new Date(value);
					break;
				case 'path':
					cookie.path = value;
					break;
				case 'httponly':
					cookie.http_only = true;
					break;
				case 'samesite':
					cookie.sameSite = value ? value.toLowerCase() : 'none';
					break;
				case 'secure':
					cookie.secure = true;
					break;
				case 'max-age': {
					const maxAge = parseInt(value, 10);
					if(!Number.isNaN(maxAge))cookie.maxAge = maxAge;
					break;
				}
				case 'priority':
					cookie.priority = value.toLowerCase();
					break;
				case 'domain':
					cookie.domain = value;
					break;
			}
		}else{
			array.push({ name, value });
		}
	});

	return array;
};

CookieStore.format = parsed => {
	if(Array.isArray(parsed)){
		return parsed.map(CookieStore.format).filter(Boolean).join('; ');
	}

	if(!parsed || typeof parsed !== 'object' || typeof parsed.name !== 'string' || !parsed.name){
		return '';
	}

	if(parsed.value === undefined || parsed.value === null || parsed.value === ''){
		return '';
	}

	const out = [];

	out.push(parsed.name + '=' + parsed.value);

	if(parsed.path)out.push('Path=' + parsed.path);

	if(parsed.domain)out.push('Domain=' + parsed.domain);

	if(parsed.expires){
		out.push('Expires=' + (parsed.expires instanceof Date ? parsed.expires.toUTCString() : parsed.expires));
	}

	const maxAge = parsed.maxAge !== undefined ? parsed.maxAge : parsed.max_age;
	if(maxAge !== undefined && maxAge !== null && !Number.isNaN(Number(maxAge))){
		out.push('Max-Age=' + maxAge);
	}

	if(parsed.secure)out.push('Secure');

	if(parsed.httpOnly || parsed.http_only)out.push('HttpOnly');

	const sameSite = parsed.sameSite || parsed.samesite;
	if(sameSite)out.push('SameSite=' + sameSite);

	return out.join('; ').slice(0, CookieStore.max_size);
};

CookieStore.parse_object = (string, detail) => {
	// detail determines if cookie should be an object with detail or a string
	const out = CookieStore.parse(string);
	const obj = {};

	out.forEach(cookie => {
		obj[cookie.name] = detail ? cookie : cookie.value;
	});

	return obj;
};

CookieStore.format_object = object => {
	const out = [];

	if(object && typeof object === 'object'){
		for(const name of Object.keys(object)){
			const entry = typeof object[name] === 'string' ? { value: object[name] } : object[name];
			out.push(CookieStore.format(Object.assign({}, entry, { name })));
		}
	}

	return out.filter(Boolean);
};

module.exports = CookieStore;
