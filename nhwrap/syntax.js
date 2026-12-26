// parsing executable files
'use strict';

const count_newlines = str => {
	let count = 0;
	for(let i = 0; i < str.length; i++){
		if(str.charCodeAt(i) === 10)count++;
	}
	return count;
};

module.exports = (string, source) => {
	const input = typeof string === 'string' ? string : String(string);
	let output = '"use strict";';
	let pos = 0;

	while(pos < input.length){
		const open = input.indexOf('<?', pos);
		const text = open === -1 ? input.slice(pos) : input.slice(pos, open);

		if(text.length){
			output += 'echo(' + JSON.stringify(text) + ');';
			const nl = count_newlines(text);
			if(nl)output += '\n'.repeat(nl);
		}

		if(open === -1)break;

		let codeStart = open + 2;
		let isExpr = false;

		if(input[codeStart] === '='){
			isExpr = true;
			codeStart += 1;
		}else if(
			input.startsWith('js', codeStart) &&
			(codeStart + 2 >= input.length || /[\s?]/.test(input[codeStart + 2]))
		){
			codeStart += 2;
		}

		const close = input.indexOf('?>', codeStart);
		const code = close === -1 ? input.slice(codeStart) : input.slice(codeStart, close);

		if(isExpr){
			if(code.trim().length){
				output += 'echo(' + code + ');';
			}else{
				const nl = count_newlines(code);
				if(nl)output += '\n'.repeat(nl);
			}
		}else if(code.trim().length){
			output += code;
		}else{
			const nl = count_newlines(code);
			if(nl)output += '\n'.repeat(nl);
		}

		if(close === -1)break;
		pos = close + 2;
	}

	return output + (source ? '\n//# sourceURL=' + source : '');
};
