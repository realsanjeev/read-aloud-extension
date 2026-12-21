// pdf-text.js - Turns pdf.js text items into readable paragraphs, one per line.
// The player splits sentences per line, so a paragraph must never span lines.

const TERMINAL = /[.!?:;"”’)\]]$/;
const CAPTION = /^(Table|Figure|Fig\.|Algorithm)\s*\d/;

const sizeOf = (item) => Math.hypot(item.transform[2], item.transform[3]);
const letters = (s) => (s.match(/\p{L}/gu) || []).length;

/** The font size most of the document's characters use. */
function bodySize(pages) {
  const chars = new Map();
  for (const { items } of pages) {
    for (const it of items) {
      const size = Math.round(sizeOf(it) * 2) / 2;
      chars.set(size, (chars.get(size) || 0) + it.str.length);
    }
  }
  return [...chars].sort((a, b) => b[1] - a[1])[0]?.[0] || 10;
}

/**
 * pdf.js items arrive in the order the PDF draws them, which for most PDFs is reading order
 * (a whole column, then the next). Sorting them by position would interleave the columns.
 */
function pageLines(items, minSize) {
  const lines = [];
  let line = null;
  let last = null;
  for (const it of items) {
    const [a, b, c, d, x, y] = it.transform;
    if (b) continue;                         // rotated: arXiv side stamp, axis labels (c alone is the shear of synthetic italics)
    const size = Math.hypot(c, d);
    if (!it.str) {
      if (it.hasEOL) line = null;
      continue;
    }
    if (line && Math.abs(y - line.y) > line.size * 0.6) line = null; // moved to another line without an EOL mark
    if (!line) {
      if (!it.str.trim()) continue;
      line = { text: '', x, y, size, right: x };
      lines.push(line);
      last = null;
    }
    // Words drawn apart without a space item between them
    if (last && it.str.trim() && !/\s$/.test(line.text) && x - (last.x + last.width) > size * 0.15) line.text += ' ';
    line.text += it.str;
    if (it.str.trim()) {
      line.right = Math.max(line.right, x + it.width);
      if (size > line.size) line.size = size;
    }
    last = { x, width: it.width };
    if (it.hasEOL) line = null;
  }
  for (const l of lines) l.text = l.text.normalize('NFKC').replace(/\s+/g, ' ').trim();
  // Lines set smaller than body text: figure labels, tables. Small marks inside body lines stay.
  return lines.filter(l => l.text && l.size >= minSize);
}

/** Text that sits in the top or bottom margin of several pages: running headers, footers, page numbers. */
function marginRepeats(pages) {
  const seen = new Map();
  for (const { height, lines } of pages) {
    const keys = new Set(lines.filter(l => l.y > height * 0.92 || l.y < height * 0.08).map(l => l.text.replace(/\d+/g, '#')));
    for (const k of keys) seen.set(k, (seen.get(k) || 0) + 1);
  }
  return new Set([...seen].filter(([, n]) => n >= 3).map(([k]) => k));
}

const BROKEN = '\u0000'; // marks a hyphen at a line end until the whole text is known

/** Join two lines of one paragraph; a line-end hyphen is decided later by unhyphenate(). */
function join(text, next) {
  if (/\p{Ll}-$/u.test(text) && /^\p{Ll}/u.test(next)) return text + BROKEN + next;
  return `${text} ${next}`;
}

/** "algorithmi-|cally" -> "algorithmically", but "open-|source" stays when "open-source" appears elsewhere. */
function unhyphenate(text) {
  const plain = text.replaceAll(`-${BROKEN}`, ' '); // the broken words themselves don't count
  return text.replace(new RegExp(`(\\p{L}+)-${BROKEN}(\\p{L}+)`, 'gu'), (_, a, b) =>
    plain.includes(`${a}-${b}`) ? `${a}-${b}` : a + b);
}

/**
 * @param {{height: number, items: object[]}[]} pages  pdf.js getTextContent() items per page
 * @returns {string} paragraphs separated by "\n"
 */
export function pdfPagesToText(pages) {
  const minSize = bodySize(pages) * 0.8;
  const withLines = pages.map(p => ({ height: p.height, lines: pageLines(p.items, minSize) }));
  const repeats = marginRepeats(withLines);

  const paragraphs = [];
  let prev = null;
  withLines.forEach(({ height, lines }, page) => {
    for (const line of lines) {
      const inMargin = line.y > height * 0.92 || line.y < height * 0.08;
      if (inMargin && repeats.has(line.text.replace(/\d+/g, '#'))) continue;
      // Equations, table rows, page numbers: mostly digits and symbols
      if (letters(line.text) < Math.max(2, line.text.replace(/\s/g, '').length * 0.4)) continue;

      let target = -1; // paragraph this line continues
      if (prev) {
        const gap = prev.y - line.y;
        const sameColumn = prev.page === page && gap > 0 && gap < line.size * 1.6 && Math.abs(line.x - prev.x) < line.size * 3;
        if (sameColumn) {
          const newParagraph =
            Math.abs(line.size - prev.size) > 0.5 ||                          // heading, caption
            (line.x - prev.x > line.size * 0.6 && TERMINAL.test(prev.text)) || // indented first line, not a hanging indent
            (TERMINAL.test(prev.text) && prev.right - prev.x < (line.right - line.x) * 0.85); // short last line
          if (!newParagraph) target = paragraphs.length - 1;
        } else if (/^\p{Ll}/u.test(line.text)) {
          // Next column or page, mid-sentence: carry on, past a caption placed in between
          let i = paragraphs.length - 1;
          while (i > 0 && CAPTION.test(paragraphs[i])) i--;
          if (!TERMINAL.test(paragraphs[i])) target = i;
        }
      }
      if (target < 0) paragraphs.push(line.text);
      else paragraphs[target] = join(paragraphs[target], line.text);
      prev = { ...line, page };
    }
  });
  return unhyphenate(paragraphs.join('\n'));
}
