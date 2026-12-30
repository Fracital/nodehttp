// This file was copied from https://github.com/substack/node-bufferlist
// and modified to be able to copy bytes from the bufferlist directly into
// a pre-existing fixed-size buffer without an additional memory allocation.

// bufferlist.js
// Treat a linked list of buffers as a single variable-size buffer.
var Buffer = require('buffer').Buffer;
var bufferAllocUnsafe = require('./utils').bufferAllocUnsafe;

module.exports = BufferList;
module.exports.BufferList = BufferList; // backwards compatibility

function BufferList(opts) {
    if (!(this instanceof BufferList)) return new BufferList(opts);
    if (typeof opts === 'undefined') opts = {};

    // default encoding to use for take(). Leaving as 'undefined'
    // makes take() return a Buffer instead.
    this.encoding = opts.encoding;

    this._head = null;
    this._last = null;
    this._offset = 0;
    this.length = 0;
}

// Write to the bufferlist. Always returns true.
BufferList.prototype.write = function(buf) {
    if (buf.length === 0) {
        return true;
    }
    var node = { next: null, buffer: buf };
    if (this._head === null) {
        this._head = node;
        this._last = node;
    } else {
        this._last.next = node;
        this._last = node;
    }
    this.length += buf.length;
    return true;
};

BufferList.prototype.end = function(buf) {
    if (Buffer.isBuffer(buf)) this.write(buf);
};

// Push buffers to the end of the linked list. (deprecated)
// Return this.
BufferList.prototype.push = function() {
    var args = [].concat.apply([], arguments);
    for (var i = 0; i < args.length; i++) {
        this.write(args[i]);
    }
    return this;
};

// For each buffer, perform some action.
// If fn's result is a true value, cut out early.
// Returns this.
BufferList.prototype.forEach = function(fn) {
    if (this._head === null) return bufferAllocUnsafe(0);

    var headBuf = this._head.buffer;
    if (headBuf.length - this._offset <= 0) return this;
    var firstBuf = this._offset === 0 ? headBuf : headBuf.subarray(this._offset);

    if (fn(firstBuf)) return this;
    var node = this._head.next;
    while (node !== null) {
        if (fn(node.buffer)) break;
        node = node.next;
    }

    return this;
};

// Create a single Buffer out of all the chunks or some subset specified by
// start and one-past the end (like slice) in bytes.
BufferList.prototype.join = function(start, end) {
    if (this._head === null) return bufferAllocUnsafe(0);
    if (start === undefined) start = 0;
    if (end === undefined) end = this.length;
    var len = end - start;
    if (len <= 0) return bufferAllocUnsafe(0);

    var big = bufferAllocUnsafe(len);
    var headBuf = this._head.buffer;
    var headAvail = headBuf.length - this._offset;
    if (end <= headAvail) {
        headBuf.copy(big, 0, this._offset + start, this._offset + end);
        return big;
    }

    var ix = 0;
    var node = this._head;
    var off = this._offset;
    while (node !== null && ix < end) {
        var buf = node.buffer;
        var bufLen = buf.length - off;
        if (start < ix + bufLen) {
            var copyStart = off + (start > ix ? start - ix : 0);
            var copyEnd = off + (end - ix < bufLen ? end - ix : bufLen);
            var targetStart = ix > start ? ix - start : 0;
            buf.copy(big, targetStart, copyStart, copyEnd);
        }
        ix += bufLen;
        off = 0;
        node = node.next;
    }

    return big;
};

BufferList.prototype.joinInto = function(targetBuffer, targetStart, sourceStart, sourceEnd) {
    if (this._head === null) return targetBuffer;
    if (sourceStart === undefined) sourceStart = 0;
    if (sourceEnd === undefined) sourceEnd = this.length;
    var len = sourceEnd - sourceStart;
    if (len <= 0) return targetBuffer;

    if (targetBuffer.length - targetStart < len) {
        throw new Error('Insufficient space available in target Buffer.');
    }

    var headBuf = this._head.buffer;
    var headAvail = headBuf.length - this._offset;
    if (sourceEnd <= headAvail) {
        headBuf.copy(targetBuffer, targetStart, this._offset + sourceStart, this._offset + sourceEnd);
        return targetBuffer;
    }

    var ix = 0;
    var node = this._head;
    var off = this._offset;
    while (node !== null && ix < sourceEnd) {
        var buf = node.buffer;
        var bufLen = buf.length - off;
        if (sourceStart < ix + bufLen) {
            var copyStart = off + (sourceStart > ix ? sourceStart - ix : 0);
            var copyEnd = off + (sourceEnd - ix < bufLen ? sourceEnd - ix : bufLen);
            var dstStart = targetStart + (ix > sourceStart ? ix - sourceStart : 0);
            buf.copy(targetBuffer, dstStart, copyStart, copyEnd);
        }
        ix += bufLen;
        off = 0;
        node = node.next;
    }

    return targetBuffer;
};

// Advance the buffer stream by n bytes.
// Clamps when n >= length so offset resets cleanly to 0.
// Returns this.
BufferList.prototype.advance = function(n) {
    if (n <= 0) return this;
    if (n >= this.length) {
        this._head = null;
        this._last = null;
        this._offset = 0;
        this.length = 0;
        return this;
    }
    this._offset += n;
    this.length -= n;
    while (this._head !== null && this._offset >= this._head.buffer.length) {
        this._offset -= this._head.buffer.length;
        this._head = this._head.next;
    }
    if (this._head === null) {
        this._last = null;
        this._offset = 0;
    }
    return this;
};

// Take n bytes from the start of the buffers.
// Returns a Buffer unless an encoding is specified.
BufferList.prototype.take = function(n, encoding) {
    if (n === undefined) n = this.length;
    else if (typeof n !== 'number') {
        encoding = n;
        n = this.length;
    }
    if (!encoding) encoding = this.encoding;
    if (this._head === null || n <= 0) {
        return encoding ? '' : bufferAllocUnsafe(0);
    }
    if (n > this.length) n = this.length;

    var headBuf = this._head.buffer;
    var headAvail = headBuf.length - this._offset;
    if (encoding) {
        if (n <= headAvail) {
            return headBuf.toString(encoding, this._offset, this._offset + n);
        }
        var acc = '';
        var node = this._head;
        var off = this._offset;
        var rem = n;
        while (node !== null && rem > 0) {
            var buf = node.buffer;
            var takeLen = buf.length - off;
            if (takeLen > rem) takeLen = rem;
            acc += buf.toString(encoding, off, off + takeLen);
            rem -= takeLen;
            off = 0;
            node = node.next;
        }
        return acc;
    }

    if (n <= headAvail) {
        var out = bufferAllocUnsafe(n);
        headBuf.copy(out, 0, this._offset, this._offset + n);
        return out;
    }
    return this.join(0, n);
};

// The entire concatenated buffer as a string.
BufferList.prototype.toString = function() {
    return this.take('binary');
};
