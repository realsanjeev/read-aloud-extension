// Run: node tests/piper-clauses.test.mjs
import assert from 'node:assert/strict';
import { clauses } from '../ui/piper.js';

const long = 'Large language models can be watermarked cheaply, by promoting a random set of green tokens, ' +
    'and the watermark is detectable from a short span of text; no access to the model is needed.';
const parts = clauses(long);
assert.equal(parts.join(' '), long);                     // nothing lost or reordered
assert.ok(parts.length === 3 && parts.every(p => p.length >= 40), parts);
assert.deepEqual(clauses('Yes, it works.'), ['Yes, it works.']);     // short clauses stay merged
assert.deepEqual(clauses('It costs 1,000 dollars.'), ['It costs 1,000 dollars.']); // no split inside numbers
console.log('piper clauses ok');
