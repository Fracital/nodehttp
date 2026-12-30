'use strict';

const HEADER_INVALID_RE = /[\r\n\0]/;

const assert_valid_value = value => {
	if(Array.isArray(value)){
		for(let i = 0; i < value.length; i++)assert_valid_value(value[i]);
		return;
	}
	if(value !== null && value !== undefined && HEADER_INVALID_RE.test(typeof value === 'string' ? value : String(value))){
		throw new TypeError('Invalid header value');
	}
};

const format_header_val = val => Array.isArray(val) ? val.join(', ') : (val === null ? '' : String(val));

/**
* Headers implementation
*/
class Headers {
	/**
	* Creates headers
	* @param {Object|Headers} [data] - Pre-existing headers that will be parsed
	*/
	constructor(data = {}){
		this.data = Object.create(null);

		if(data instanceof Headers){
			for(const key in data.data){
				const val = data.data[key];
				this.data[key] = Array.isArray(val) ? val.slice() : val;
			}
		}else if(data && typeof data === 'object'){
			const keys = Object.keys(data);
			for(let i = 0; i < keys.length; i++){
				const key = keys[i];
				const value = data[key];
				if(value === undefined)continue;
				this.data[this.normal_header(key)] = this.normal_value(value);
			}
		}
	}
	/**
	* Retrieves a header
	* @param {String} header
	* @returns {String|null}
	*/
	get(header){
		const val = this.data[this.normal_header(header)];
		if(val === undefined)return null;

		return format_header_val(val);
	}
	/**
	* Retrieves header values (by set or append)
	* @see https://github.com/whatwg/fetch/issues/973
	* @param {String} header
	* @returns {Array|null}
	*/
	getAll(header){
		const val = this.data[this.normal_header(header)];
		if(val === undefined)return null;

		return Array.isArray(val) ? val.slice() : [ val ];
	}
	/**
	* Determines if specified key exists or not
	* @param {String} header
	* @returns {Boolean}
	*/
	has(header){
		return this.normal_header(header) in this.data;
	}
	/**
	* Removes specified header
	* @param {String} header
	* @returns {Boolean} - If deleting was successful
	*/
	delete(header){
		return delete this.data[this.normal_header(header)];
	}
	/**
	* Sets or updates a header
	* @param {String} header
	* @param {String|Array} value
	*/
	set(header, value){
		const key = this.normal_header(header);
		if(HEADER_INVALID_RE.test(key))throw new TypeError('Invalid header name');
		assert_valid_value(value);
		this.data[key] = this.normal_value(value);
	}
	/**
	* Sets or appends to a header
	* @param {String} header
	* @param {String|Array} value
	*/
	append(header, value){
		const key = this.normal_header(header);
		if(HEADER_INVALID_RE.test(key))throw new TypeError('Invalid header name');
		assert_valid_value(value);
		const normalized = this.normal_value(value);
		const existing = this.data[key];

		if(existing === undefined){
			this.data[key] = normalized;
			return;
		}

		if(Array.isArray(existing)){
			if(Array.isArray(normalized)){
				for(let i = 0; i < normalized.length; i++)existing.push(normalized[i]);
			}else{
				existing.push(normalized);
			}
		}else if(Array.isArray(normalized)){
			this.data[key] = [ existing, ...normalized ];
		}else{
			this.data[key] = [ existing, normalized ];
		}
	}
	/**
	* Executes a function provided once per pair
	* @param {Function} callback
	* @param {Object} [thisArg]
	*/
	forEach(callback, thisArg){
		const target = thisArg || this;
		for(const header in this.data){
			callback.call(target, format_header_val(this.data[header]), header, this);
		}
	}
	* keys(){
		for(const prop in this.data)yield prop;
	}
	* entries(){
		for(const header in this.data)yield [ header, format_header_val(this.data[header]) ];
	}
	* entriesAll(){
		for(const header in this.data){
			const val = this.data[header];
			yield [ header, Array.isArray(val) ? val.slice() : [ val ] ];
		}
	}
	* values(){
		for(const header in this.data)yield format_header_val(this.data[header]);
	}
	[Symbol.iterator](){
		return this.entries();
	}
	normal_header(header){
		if(typeof header !== 'string')throw new TypeError('`header` must be a string');

		return header.toLowerCase();
	}
	normal_value(value){
		if(Array.isArray(value))return value.map(val => this.normal_value(val));

		return value;
	}
}

module.exports = Headers;
