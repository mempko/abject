import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_HEAD_TAIL_BUFFER_BYTES,
  DEFAULT_MIDDLE_TRUNCATE_CHARS,
  HeadTailBuffer,
  formatSize,
  truncateHead,
  truncateTail,
  truncateMiddle,
} from './tool-output.js';

function hasLoneSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return true;
    }
  }
  return false;
}

describe('tool-output constants and helpers', () => {
  it('exposes 4 MiB head+tail buffer and 40K middle-truncation defaults', () => {
    assert.equal(DEFAULT_HEAD_TAIL_BUFFER_BYTES, 4 * 1024 * 1024);
    assert.equal(DEFAULT_MIDDLE_TRUNCATE_CHARS, 40_000);
    assert.equal(formatSize(512), '512B');
    assert.equal(formatSize(2048), '2.0KB');
    assert.equal(formatSize(2 * 1024 * 1024), '2.0MB');
  });

  it('preserves truncateHead and truncateTail behavior', () => {
    const lines = Array.from({ length: 10 }, (_, i) => `row-${i + 1}`).join('\n');
    const head = truncateHead(lines, { maxLines: 3, maxBytes: 0 });
    assert.equal(head.truncated, true);
    assert.equal(head.truncatedBy, 'lines');
    assert.equal(head.content, 'row-1\nrow-2\nrow-3');

    const tail = truncateTail(lines, { maxLines: 3, maxBytes: 0 });
    assert.equal(tail.truncated, true);
    assert.equal(tail.truncatedBy, 'lines');
    assert.equal(tail.content, 'row-8\nrow-9\nrow-10');
  });
});

describe('HeadTailBuffer', () => {
  it('returns empty output and zero stats when untouched', () => {
    const buf = new HeadTailBuffer(64);
    assert.equal(buf.toString(), '');
    assert.deepEqual(buf.stats(), {
      maxBytes: 64,
      totalBytes: 0,
      keptBytes: 0,
      headBytes: 0,
      tailBytes: 0,
      droppedBytes: 0,
      droppedLines: 0,
      truncated: false,
    });
  });

  it('retains exact content when total bytes stay within capacity', () => {
    const buf = new HeadTailBuffer(64);
    buf.append('hello\n');
    buf.append('world\n');
    assert.equal(buf.toString(), 'hello\nworld\n');
    const s = buf.stats();
    assert.equal(s.truncated, false);
    assert.equal(s.droppedBytes, 0);
    assert.equal(s.keptBytes, 12);
    assert.equal(s.totalBytes, 12);
  });

  it('retains head and rolling tail across multiple chunks and counts dropped bytes/lines', () => {
    const buf = new HeadTailBuffer(20);
    buf.append('0123456789\n');
    buf.append('middle-1\n');
    buf.append('middle-2\n');
    buf.append('abcdefghij');

    const s = buf.stats();
    assert.equal(s.truncated, true);
    assert.equal(s.totalBytes, 39);
    assert.equal(s.headBytes, 10);
    assert.equal(s.tailBytes, 10);
    assert.equal(s.keptBytes, 20);
    assert.equal(s.droppedBytes, 19);
    assert.equal(s.droppedLines, 3);

    const text = buf.toString();
    assert.ok(text.startsWith('0123456789'));
    assert.ok(text.endsWith('abcdefghij'));
    assert.ok(text.includes('omitted from in-memory buffer'));
  });

  it('handles a single chunk larger than capacity while maintaining invariants', () => {
    const buf = new HeadTailBuffer(20);
    buf.append('A'.repeat(10) + 'B'.repeat(5) + 'C'.repeat(30) + 'Z'.repeat(10));
    const s = buf.stats();
    assert.equal(s.totalBytes, 55);
    assert.equal(s.headBytes, 10);
    assert.equal(s.tailBytes, 10);
    assert.equal(s.droppedBytes, 35);
    assert.equal(s.truncated, true);
    const text = buf.toString();
    assert.ok(text.startsWith('A'.repeat(10)));
    assert.ok(text.endsWith('Z'.repeat(10)));
  });

  it('trims incomplete multi-byte UTF-8 sequences at head and tail cuts', () => {
    // Each rocket emoji is 4 bytes; maxBytes=22 splits 11 head + 11 tail (mid-codepoint).
    const buf = new HeadTailBuffer(22);
    buf.append('🚀'.repeat(20));
    const text = buf.toString();
    assert.equal(buf.stats().truncated, true);
    assert.equal(text.includes('\uFFFD'), false);
    assert.ok(text.startsWith('🚀'));
    assert.ok(text.endsWith('🚀'));
  });

  it('enforces the 4 MiB default buffer cap on >4 MiB streams', () => {
    const buf = new HeadTailBuffer();
    const chunk = Buffer.alloc(1024 * 1024, 0x61);
    for (let i = 0; i < 5; i++) {
      buf.append(chunk);
    }
    const s = buf.stats();
    assert.equal(s.maxBytes, DEFAULT_HEAD_TAIL_BUFFER_BYTES);
    assert.equal(s.totalBytes, 5 * 1024 * 1024);
    assert.equal(s.keptBytes, DEFAULT_HEAD_TAIL_BUFFER_BYTES);
    assert.equal(s.droppedBytes, 1024 * 1024);
    assert.equal(s.truncated, true);
  });

  it('rejects non-positive or non-integer maxBytes via contract', () => {
    assert.throws(() => new HeadTailBuffer(0));
    assert.throws(() => new HeadTailBuffer(-10));
    assert.throws(() => new HeadTailBuffer(1.5));
  });
});

describe('truncateMiddle', () => {
  it('returns empty and short strings unchanged without truncation', () => {
    const empty = truncateMiddle('');
    assert.equal(empty.text, '');
    assert.equal(empty.truncated, false);
    assert.equal(empty.droppedChars, 0);
    assert.equal(empty.droppedLines, 0);

    const short = truncateMiddle('first line\nsecond line');
    assert.equal(short.text, 'first line\nsecond line');
    assert.equal(short.truncated, false);
    assert.equal(short.droppedChars, 0);
    assert.equal(short.totalLines, 2);
  });

  it('middle-truncates over the 40K default cap and embeds the pointer hint', () => {
    const input = 'H'.repeat(25_000) + '\n' + 'M'.repeat(20_000) + '\n' + 'T'.repeat(25_000);
    const hint = 'Use read_output with id=proc-123, offset=0, length=30000';
    const res = truncateMiddle(input, { pointerHint: hint });

    assert.equal(res.truncated, true);
    assert.equal(res.totalChars, input.length);
    assert.ok(res.droppedChars > 0);
    assert.ok(res.text.startsWith('H'.repeat(100)));
    assert.ok(res.text.endsWith('T'.repeat(100)));
    assert.ok(res.text.includes(hint));
  });

  it('middle-truncates by maxLines when maxChars is disabled', () => {
    const input = Array.from({ length: 40 }, (_, i) => `line-${String(i + 1).padStart(3, '0')}`).join('\n');
    const res = truncateMiddle(input, {
      maxChars: 0,
      maxLines: 10,
      pointerHint: 'log:/tmp/output.log',
    });

    assert.equal(res.truncated, true);
    assert.equal(res.totalLines, 40);
    assert.ok(res.droppedLines > 0);
    assert.ok(res.text.includes('line-001'));
    assert.ok(res.text.includes('line-040'));
    assert.equal(res.text.includes('line-020'), false);
    assert.ok(res.text.includes('log:/tmp/output.log'));
  });

  it('does not split UTF-16 surrogate pairs on odd char budgets', () => {
    const input = '😀'.repeat(500);
    const res = truncateMiddle(input, { maxChars: 101 });
    assert.equal(res.truncated, true);
    assert.equal(hasLoneSurrogate(res.text), false);
  });
});
