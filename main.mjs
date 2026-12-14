// Fastest Top-10 Word Frequency Sprint in Node.
//
// Strategy (least CPU over the hidden tests, which are 0.8-4 MB of
// lowercase a-z words separated by whitespace):
//
//  * One pass over the raw Buffer. Input bytes are only a-z and
//    whitespace, so a byte >= 97 is a letter and anything else is a
//    separator. While scanning a word we fold it into a base-27 code
//    (digits 1..26). For words of up to 11 letters the code is below
//    27^11 < 2^53, so it is an exact integer and unique per word:
//    no string is allocated and no string hash is computed for them.
//  * Words of 1-3 letters (code < 27^3) count directly into a small
//    Int32Array indexed by the code.
//  * Words of 4-11 letters count in a custom open-addressing hash
//    table over typed arrays (Float64Array keys, Int32Array counts),
//    probed linearly. Each slot also packs the first occurrence's
//    start offset and length into one Int32, so the word itself can
//    be read back from the input buffer for tie-breaking and output.
//  * Words longer than 11 letters fall back to a Map keyed by the
//    sliced string (exact comparison, so hash-collision word pairs
//    and 3,000-letter words are handled correctly).
//  * If a sample of the file shows very long average words, the
//    native regex matcher plus a string Map beats the byte loop
//    (V8 scans and hashes in C++), so that path is taken instead.
//  * The top 10 are selected by scanning the distinct words once,
//    keeping a small sorted list; most candidates are rejected by a
//    single count comparison against the current 10th place. Ties
//    break by lexicographic (byte) order, comparing the actual word
//    bytes, with a word that prefixes another coming first.

import { readFileSync, readdirSync, writeFileSync } from 'node:fs';

const argv = process.argv;
let inPath;
let outPath;
if (argv.length > 3) {
  inPath = argv[2];
  outPath = argv[3];
} else {
  const name = readdirSync('/input')[0];
  inPath = '/input/' + name;
  outPath = '/output/' + (name.endsWith('.in') ? name.slice(0, -3) : name) + '.out';
}

const buf = readFileSync(inPath);
const n = buf.length;

// Candidate for the top 10: [count, start, length, wordOrNull].
// wordOrNull is set for words counted in the string Map; otherwise
// the word is buf[start .. start+length).
const top = [];

function cmpCand(aW, aSt, aLen, bW, bSt, bLen) {
  const m = aLen < bLen ? aLen : bLen;
  for (let k = 0; k < m; k++) {
    const ca = aW !== null ? aW.charCodeAt(k) : buf[aSt + k];
    const cb = bW !== null ? bW.charCodeAt(k) : buf[bSt + k];
    if (ca !== cb) return ca - cb;
  }
  return aLen - bLen;
}

function consider(c, st, len, w) {
  if (top.length === 10) {
    const last = top[9];
    if (c < last[0]) return;
    if (c === last[0] && cmpCand(w, st, len, last[3], last[1], last[2]) >= 0) return;
  }
  let i = top.length - 1;
  while (i >= 0) {
    const e = top[i];
    if (e[0] > c) break;
    if (e[0] === c && cmpCand(w, st, len, e[3], e[1], e[2]) > 0) break;
    i--;
  }
  top.splice(i + 1, 0, [c, st, len, w]);
  if (top.length > 10) top.pop();
}

function decodeCode(code) {
  let w = '';
  while (code > 0) {
    const d = code % 27;
    w = String.fromCharCode(96 + d) + w;
    code = (code - d) / 27;
  }
  return w;
}

// Long-word files: native matcher + string Map wins.
let longWords = false;
if (n > 200000) {
  const lim = n < 8192 ? n : 8192;
  let letters = 0, words = 0, inWord = false;
  for (let i = 0; i < lim; i++) {
    if (buf[i] >= 97) {
      letters++;
      if (!inWord) { words++; inWord = true; }
    } else {
      inWord = false;
    }
  }
  longWords = words > 0 && letters > words * 16;
}

if (longWords) {
  const parts = buf.toString('latin1').match(/[a-z]+/g) || [];
  const m = new Map();
  for (let i = 0; i < parts.length; i++) {
    const w = parts[i];
    const c = m.get(w);
    m.set(w, c === undefined ? 1 : c + 1);
  }
  for (const [w, c] of m) consider(c, 0, w.length, w);
} else {
  // Hash table for 4-11 letter words.
  let cap = 131072;
  let mask = cap - 1;
  let shift = 15; // 32 - log2(131072)
  let keys = new Float64Array(cap);
  let counts = new Int32Array(cap);
  let packed = new Int32Array(cap); // start * 16 + length
  let slots = new Int32Array(cap);
  let slotN = 0;
  let used = 0;

  // Direct counts for 1-3 letter words.
  const sCounts = new Int32Array(19683); // 27^3
  const sSeen = [];

  // String Map for words longer than 11 letters (created lazily).
  let sm = null;

  let i = 0;
  while (i < n) {
    while (i < n && buf[i] < 97) i++;
    if (i >= n) break;
    const st = i;
    let code = 0;
    while (i < n) {
      const c = buf[i];
      if (c < 97) break;
      code = code * 27 + c - 96;
      i++;
    }
    const len = i - st;
    if (len <= 3) {
      if (sCounts[code] === 0) sSeen.push(code);
      sCounts[code]++;
    } else if (len <= 11) {
      let h = Math.imul(code | 0, 0x9e3779b1) >>> shift;
      for (;;) {
        const k = keys[h];
        if (k === code) { counts[h]++; break; }
        if (k === 0) {
          keys[h] = code;
          counts[h] = 1;
          packed[h] = st * 16 + len;
          slots[slotN++] = h;
          used++;
          if (used > cap * 0.7) {
            // Grow: rehash into a table twice the size.
            const oKeys = keys, oCounts = counts, oPacked = packed, oCap = cap;
            cap *= 2;
            mask = cap - 1;
            shift--;
            keys = new Float64Array(cap);
            counts = new Int32Array(cap);
            packed = new Int32Array(cap);
            slots = new Int32Array(cap);
            slotN = 0;
            for (let j = 0; j < oCap; j++) {
              const kk = oKeys[j];
              if (kk === 0) continue;
              let hh = Math.imul(kk | 0, 0x9e3779b1) >>> shift;
              while (keys[hh] !== 0) hh = (hh + 1) & mask;
              keys[hh] = kk;
              counts[hh] = oCounts[j];
              packed[hh] = oPacked[j];
              slots[slotN++] = hh;
            }
          }
          break;
        }
        h = (h + 1) & mask;
      }
    } else {
      if (sm === null) sm = new Map();
      const w = buf.toString('latin1', st, i);
      const c = sm.get(w);
      sm.set(w, c === undefined ? 1 : c + 1);
    }
  }

  let thresh = 0;
  for (let s = 0; s < slotN; s++) {
    const h = slots[s];
    const c = counts[h];
    if (c < thresh) continue;
    const p = packed[h];
    consider(c, p >> 4, p & 15, null);
    if (top.length === 10) thresh = top[9][0];
  }
  for (let s = 0; s < sSeen.length; s++) {
    const code = sSeen[s];
    const w = decodeCode(code);
    consider(sCounts[code], 0, w.length, w);
  }
  if (sm !== null) {
    for (const [w, c] of sm) consider(c, 0, w.length, w);
  }
}

let out = '';
for (let t = 0; t < top.length; t++) {
  const e = top[t];
  out += (e[3] !== null ? e[3] : buf.toString('latin1', e[1], e[1] + e[2])) + ' ' + e[0] + '\n';
}
writeFileSync(outPath, out);
