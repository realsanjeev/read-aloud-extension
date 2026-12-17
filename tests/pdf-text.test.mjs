// Run: node tests/pdf-text.test.mjs — checks PDF text reconstruction in ui/pdf-text.js.
import assert from 'node:assert/strict';
import { pdfPagesToText } from '../ui/pdf-text.js';

// One pdf.js text item: a line of text at (x, y), 10pt unless given
const at = (str, x, y, size = 10, rotated = false) => ({
  str, width: str.length * size * 0.5, hasEOL: true,
  transform: rotated ? [0, size, -size, 0, x, y] : [size, 0, 0, size, x, y],
});
const header = (y) => at('A Paper Title', 200, y);

const page1 = [
  header(750),
  at('arXiv:2301.10226v4 [cs.LG]', 20, 300, 20, true),       // side stamp
  // Left column, drawn first, as the PDF orders it
  at('1. Introduction', 50, 700, 12),
  at('Large models can write docu-', 50, 680),
  at('ments that look human. We study', 50, 668),
  at('this problem', 50, 656),
  at('0.31 0.38 56', 50, 640),                                   // table row
  at('Figure label', 50, 620, 7),                                // figure text, small font
  // Right column, same heights as the left one
  at('in detail and propose a fix.', 320, 680),
  at('Table 1. Results on the benchmark.', 320, 662, 10),
  at('42', 300, 30),                                             // page number
];
const page2 = [
  header(750),
  at('Still continuing here. Done.', 50, 700),
  at('42', 300, 30),
];
const page3 = [header(750), at('Last page text.', 50, 700), at('43', 300, 30)];

const text = pdfPagesToText([page1, page2, page3].map(items => ({ height: 792, items })));
assert.deepEqual(text.split('\n'), [
  '1. Introduction',
  'Large models can write documents that look human. We study this problem in detail and propose a fix.',
  'Table 1. Results on the benchmark.',
  'Still continuing here. Done.',
  'Last page text.',
]);
console.log('pdf-text ok');
