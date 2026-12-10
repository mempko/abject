import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractFencedBlock } from './fenced-block.js';

const F = '```';
const JS = { languages: ['javascript', 'js'] };

test('a fence inside a regex literal does not end the block (issue #39)', () => {
  const code = [
    '({',
    '  parse(text) {',
    `    const m = text.match(/${F}(?:json)?\\s*([\\s\\S]*?)${F}/i);`,
    '    return m ? m[1] : text;',
    '  },',
    '})',
  ].join('\n');
  const raw = ['Here is the object:', `${F}javascript`, code, F, 'Done.'].join('\n');
  assert.equal(extractFencedBlock(raw, JS), code);
});

test('CRLF line endings and a longer outer fence', () => {
  const code = `const s = '${F}';\r\nreturn s;`;
  const raw = `\`\`\`\`js\r\n${code}\r\n\`\`\`\`\r\n`;
  assert.equal(extractFencedBlock(raw, JS), code.replace(/\r/g, ''));
});

test('a shorter fence inside a longer one does not close it', () => {
  const raw = ['````javascript', 'a();', F, 'b();', '````'].join('\n');
  assert.equal(extractFencedBlock(raw, JS), ['a();', F, 'b();'].join('\n'));
});

test('the first wanted block is returned and a second block after it is left alone', () => {
  const raw = [`${F}text`, 'not code', F, `${F}js`, 'one();', F, `${F}js`, 'two();', F].join('\n');
  assert.equal(extractFencedBlock(raw, JS), 'one();');
});

test('no wanted block gives undefined; a bare fence is allowed only when asked', () => {
  assert.equal(extractFencedBlock('just prose', JS), undefined);
  assert.equal(extractFencedBlock([F, 'x();', F].join('\n'), JS), undefined);
  assert.equal(extractFencedBlock([F, 'x();', F].join('\n'), { ...JS, allowBare: true }), 'x();');
  assert.equal(extractFencedBlock([`${F}json`, '{}', F].join('\n')), '{}');
});

test('accept picks the first closing fence whose body it accepts', () => {
  const code = ['const t = `', F, '`;', 'done();'].join('\n');
  const raw = [`${F}js`, code, F].join('\n');
  assert.equal(extractFencedBlock(raw, JS), 'const t = `');
  assert.equal(extractFencedBlock(raw, { ...JS, accept: body => body.includes('done();') }), code);
  assert.equal(extractFencedBlock(raw, { ...JS, accept: () => false }), 'const t = `');
});

test('an unterminated block runs to the end of the answer', () => {
  assert.equal(extractFencedBlock([`${F}js`, 'a();', 'b();'].join('\n'), JS), 'a();\nb();');
});
