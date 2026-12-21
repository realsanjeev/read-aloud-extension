// Run: node tests/pdf-text.test.mjs — checks PDF text reconstruction in ui/pdf-text.js.
import assert from 'node:assert/strict';
import { createPdfTextStream } from '../ui/pdf-text.js';

// The whole document in one batch
function pdfPagesToText(pages) {
  const stream = createPdfTextStream();
  return [stream.push(pages), stream.end()].filter(Boolean).join('\n');
}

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
// Synthetic italic: a sheared matrix (c set, b zero) is text to read, not a rotated stamp
const slanted = (str, x, y) => ({ ...at(str, x, y), transform: [10, 0, 2, 10, x, y] });
const page3 = [header(750), at('Last page text.', 50, 700), slanted('Slanted words here.', 50, 670), at('43', 300, 30)];

const text = pdfPagesToText([page1, page2, page3].map(items => ({ height: 792, items })));
assert.deepEqual(text.split('\n'), [
  '1. Introduction',
  'Large models can write documents that look human. We study this problem in detail and propose a fix.',
  'Table 1. Results on the benchmark.',
  'Still continuing here. Done.',
  'Last page text.',
  'Slanted words here.',
]);

// Page by page, as the PDF viewer reads a document: the same text. The running header is
// dropped from page 1 too (the 2-page lookahead sees it repeat), and the paragraph that
// continues on page 2 isn't handed out before page 2 is known.
const stream = createPdfTextStream();
const parts = [page1, page2, page3].map(items => stream.push([{ height: 792, items }]));
assert.deepEqual(parts, ['', '', '1. Introduction']);
assert.equal([...parts, stream.end()].filter(Boolean).join('\n'), text);

console.log('pdf-text ok');
