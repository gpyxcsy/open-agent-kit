// VM135 reply.js caps the *sum* of text segments at 1500 UTF-16 units.
// Leave 300 units for host-added whitespace/metadata; this is not a QQ byte limit.
export const QQ_TEXT_CHARS = 500;
const HOST_MAX = 1200;

// Keep protocol atoms and complete citation rows intact. An oversized atom is
// rejected rather than silently corrupted or sent into the host's truncator.
export function splitLongText(text, max = QQ_TEXT_CHARS) {
  if (!Number.isInteger(max) || max < 2 || max > HOST_MAX) throw new RangeError('Invalid text limit');
  if (text.length <= max) return [text];
  const atoms = [...text.matchAll(/<(?:at|reply):[0-9]+>|\[E[1-9]\d*\]|^E[1-9]\d* +—— +[^\r\n]+/gmu)]
    .map(match => ({ start: match.index, end: match.index + match[0].length }));
  if (atoms.some(atom => atom.end - atom.start > HOST_MAX)) throw new RangeError('Citation or control exceeds host limit');
  const parts = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + max, text.length);
    if (end < text.length) {
      if (/[\uD800-\uDBFF]/u.test(text[end - 1]) && /[\uDC00-\uDFFF]/u.test(text[end])) end--;
      const atom = atoms.find(atom => atom.start < end && atom.end > end);
      if (atom) end = atom.start === start ? atom.end : atom.start;
      const window = text.slice(start, end);
      // Prefer natural boundaries, without emitting tiny fragments just because
      // the first paragraph is a salutation. Never trim: join('') is lossless.
      const floor = Math.floor(window.length / 2);
      for (const boundary of [/\r?\n\r?\n/gu, /\r?\n/gu, /[。！？]/gu, /[，、]/gu]) {
        const choices = [...window.matchAll(boundary)].map(match => start + match.index + match[0].length)
          .filter(pos => pos - start >= floor && !atoms.some(atom => atom.start < pos && atom.end > pos));
        if (choices.length) { end = choices.at(-1); break; }
      }
    }
    if (end <= start) throw new RangeError('Unsplittable text');
    parts.push(text.slice(start, end));
    start = end;
  }
  return parts;
}

// items is a list of *messages*, unlike send's array of OneBot *segments*.
// Run after the host's 3-message group merge, using its existing serial send and
// bubbleDelay. No recursive hub calls, extra OneBot API, retry or ||| injection.
export function splitLongItems(items) {
  let changed = false;
  const result = items.flatMap(item => {
    if (item.kind !== 'text' || typeof item.value !== 'string') return [item];
    const parts = splitLongText(item.value);
    if (parts.length === 1) return [item];
    changed = true;
    return parts.map((value, index) => {
      const part = { ...item, value };
      if (index) delete part.replyTo;
      return part;
    });
  });
  return changed ? result : items;
}
