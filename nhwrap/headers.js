'use strict';

/**
* Headers implementation
*/
class Headers {
	/**
	* Creates headers
	* @param {Object|Headers} [data] - Pre-existing headers that will be parsed
	*/
	constructor(data = {}){
		this.data = {};

		if(data instanceof Headers){
			for(const [ header, values ] of data.entriesAll()){
				this.data[header] = values.slice();
			}
		}else if(data && typeof data === 'object'){
			for(const key of Object.keys(data)){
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
		const key = this.normal_header(header);
		if(!this.has(key))return null;

		return [].concat(this.data[key]).join(', ');
	}
	/**
	* Retrieves header values (by set or append)
	* @see https://github.com/whatwg/fetch/issues/973
	* @param {String} header
	* @returns {Array|null}
	*/
	getAll(header){
		const key = this.normal_header(header);
		if(!this.has(key))return null;

		return [].concat(this.data[key]);
	}
	/**
	* Determines if specified key exists or not
	* @param {String} header
	* @returns {Boolean}
	*/
	has(header){
		return Object.prototype.hasOwnProperty.call(this.data, this.normal_header(header));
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
		this.data[key] = this.normal_value(value);
	}
	/**
	* Sets or appends to a header
	* @param {String} header
	* @param {String|Array} value
	*/
	append(header, value){
		const key = this.normal_header(header);
		const normalized = this.normal_value(value);

		if(!this.has(key)){
			this.data[key] = normalized;
			return;
		}

		this.data[key] = [].concat(this.data[key], normalized);
	}
	/**
	* Executes a function provided once per pair
	* @param {Function} callback
	* @param {Object} [thisArg]
	*/
	forEach(callback, thisArg){
		for(const header of this.keys()){
			callback.call(thisArg || this, this.get(header), header, this);
		}
	}
	* keys(){
		for(const prop of Object.keys(this.data))yield prop;
	}
	* entries(){
		for(const header of this.keys())yield [ header, this.get(header) ];
	}
	* entriesAll(){
		for(const header of this.keys())yield [ header, this.getAll(header) ];
	}
	* values(){
		for(const header of this.keys())yield this.get(header);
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
