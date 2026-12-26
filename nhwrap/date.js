// date utilities
'use strict';

exports.days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
exports.months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
* Makes a parsable GMT string for the client
* @param {Date|Number|String} date
* @returns {String}
*/
exports.format = date => {
	if(typeof date === 'number' || typeof date === 'string')date = new Date(date);
	if(!(date instanceof Date) || Number.isNaN(date.getTime()))return '';

	const day_name = exports.days[date.getUTCDay()];
	const month = exports.months[date.getUTCMonth()];
	const timestamp = [date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds()]
		.map(num => String(num).padStart(2, '0'))
		.join(':');
	const day = String(date.getUTCDate()).padStart(2, '0');
	const year = date.getUTCFullYear();

	// <day-name>, <day> <month> <year> <hour>:<minute>:<second> GMT
	return day_name + ', ' + day + ' ' + month + ' ' + year + ' ' + timestamp + ' GMT';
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
