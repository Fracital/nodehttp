// date utilities
'use strict';

exports.days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
exports.months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const TWO_DIGIT = new Array(60);
for(let i = 0; i < 60; i++)TWO_DIGIT[i] = i < 10 ? '0' + i : String(i);

let lastSec = -1;
let lastStr = '';

/**
* Makes a parsable GMT string for the client
* @param {Date|Number|String} date
* @returns {String}
*/
exports.format = date => {
	let ms;
	if(typeof date === 'number'){
		if(!Number.isFinite(date))return '';
		ms = date;
	}else if(date instanceof Date){
		ms = date.getTime();
		if(Number.isNaN(ms))return '';
	}else if(typeof date === 'string'){
		date = new Date(date);
		ms = date.getTime();
		if(Number.isNaN(ms))return '';
	}else{
		return '';
	}

	const sec = Math.floor(ms / 1000);
	if(sec === lastSec)return lastStr;

	if(!(date instanceof Date))date = new Date(ms);

	// <day-name>, <day> <month> <year> <hour>:<minute>:<second> GMT
	const str =
		exports.days[date.getUTCDay()] + ', ' +
		TWO_DIGIT[date.getUTCDate()] + ' ' +
		exports.months[date.getUTCMonth()] + ' ' +
		date.getUTCFullYear() + ' ' +
		TWO_DIGIT[date.getUTCHours()] + ':' +
		TWO_DIGIT[date.getUTCMinutes()] + ':' +
		TWO_DIGIT[date.getUTCSeconds()] + ' GMT';

	lastSec = sec;
	lastStr = str;
	return str;
};

/**
* Parses a client date eg if-modified-since
* @param {String|Date|Number} date
* @returns {Date}
*/
exports.parse = date => {
	if(typeof date === 'number')return new Date(date);
	if(date instanceof Date)return new Date(date.getTime());
	if(typeof date !== 'string')return new Date(NaN);

	const parts = date.trim().split(/\s+/);
	if(parts.length < 5)return new Date(NaN);

	const [ , dayStr, month, yearStr, timestamp ] = parts;
	const day = parseInt(dayStr, 10);
	const monthIndex = exports.months.indexOf(month);
	const year = parseInt(yearStr, 10);
	const timeParts = (timestamp || '').split(':');

	if(timeParts.length !== 3)return new Date(NaN);

	const [ hours, minutes, seconds ] = timeParts.map(num => parseInt(num, 10));

	if(
		monthIndex === -1 ||
		Number.isNaN(day) || day < 1 || day > 31 ||
		Number.isNaN(year) || year < 0 ||
		Number.isNaN(hours) || hours < 0 || hours > 23 ||
		Number.isNaN(minutes) || minutes < 0 || minutes > 59 ||
		Number.isNaN(seconds) || seconds < 0 || seconds > 59
	)return new Date(NaN);

	return new Date(Date.UTC(year, monthIndex, day, hours, minutes, seconds));
};

/**
* Compares if date 1 is greater than date 2
* @param {String|Date|Number} date1
* @param {String|Date|Number} date2
* @returns {Boolean}
*/
exports.compare = (date1, date2) => {
	const d1 = exports.parse(date1);
	const d2 = exports.parse(date2);
	const t1 = d1.getTime();
	const t2 = d2.getTime();

	if(Number.isNaN(t1) || Number.isNaN(t2))return false;

	return Math.floor(t1 / 1000) > Math.floor(t2 / 1000);
};
