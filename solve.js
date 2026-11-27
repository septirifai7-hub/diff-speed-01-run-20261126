// A faster drop-in for makefun-diff 1.0.0.
//
// run(input) returns, for { old, new }, exactly the patch makefun-diff 1.0.0
// returns: the same lines, the same Myers edit script (greedy search, a
// deletion preferred over an insertion when both reach the same point, no
// pruning of edge diagonals), and the same hunks (3 kept lines of context,
// runs at most 6 kept lines apart sharing a hunk, "%" after a line with no
// trailing newline).
//
// Speed comes from three places, all of them exact:
//  1. Lines are hashed to small integers once, so every comparison inside the
//     search is one integer compare instead of a string compare.
//  2. The search keeps its furthest-reaching x per diagonal in one flat
//     Int32Array (one slot per (d, k), plus a dead pad slot per d), so it
//     allocates nothing per step and never builds a path object.
//  3. A cheap greedy walk first finds a valid edit script, whose length
//     upper-bounds the true edit distance; the search then only visits
//     diagonals that can still lie on a shortest path (d + |final diagonal
//     - k| <= bound), which is safe because any path through a skipped
//     diagonal is strictly longer than the bound, hence longer than the
//     shortest script. The first path to reach both ends is unchanged.
//
// No dependencies. Written fresh for this bounty.

const KEEP = 0;
const DEL = 1;
const INS = 2;

/** How many kept lines a hunk shows before and after each change run. */
const CONTEXT = 3;

/**
 * Split a text into its lines. A line ends after every "\n" (the only
 * separator; a "\r" stays part of its line) and a final line with no "\n" is
 * a line too. The empty text has no lines.
 */
function splitLines(text) {
  const parts = text.split('\n');
  const lines = new Array(parts.length);
  let count = 0;
  for (let i = 0; i < parts.length - 1; i++) lines[count++] = parts[i] + '\n';
  const last = parts[parts.length - 1];
  if (last !== '') lines[count++] = last;
  lines.length = count;
  return lines;
}

/**
 * Give the lines of the two middle slices small integer ids, the same id for
 * the same line in either text, so the search compares integers.
 */
function lineIds(oldLines, oldAt, oldCount, newLines, newAt, newCount) {
  const table = new Map();
  let next = 0;
  const a = new Int32Array(oldCount);
  for (let i = 0; i < oldCount; i++) {
    const line = oldLines[oldAt + i];
    let id = table.get(line);
    if (id === undefined) {
      id = next++;
      table.set(line, id);
    }
    a[i] = id;
  }
  const b = new Int32Array(newCount);
  for (let j = 0; j < newCount; j++) {
    const line = newLines[newAt + j];
    let id = table.get(line);
    if (id === undefined) {
      id = next++;
      table.set(line, id);
    }
    b[j] = id;
  }
  return [a, b];
}

/**
 * A quick greedy walk over the two middle texts that returns the length of a
 * valid edit script (deletions + insertions) turning one into the other, so
 * an upper bound on the true edit distance. It walks both texts in step,
 * matching equal lines, and when they differ looks up to 64 lines ahead for
 * the line it needs (an insertion or a deletion), accepting the look-ahead
 * only when the two lines after it line up again, and treats an adjacent
 * swap as one deletion plus one insertion. Every move it makes is a real
 * edit, so the total can never be below the shortest script.
 */
function greedyBound(a, b, n, m) {
  const WINDOW = 64;
  const CONFIRM = 2;
  let i = 0;
  let j = 0;
  let cost = 0;
  // Look for x[xi] in y starting at yj + 1, up to WINDOW ahead; return the
  // distance when found and confirmed, else 0.
  const ahead = (x, xi, xn, y, yj, yn) => {
    for (let s = 1; s <= WINDOW && yj + s < yn; s++) {
      if (y[yj + s] !== x[xi]) continue;
      let ok = true;
      for (let c = 1; c <= CONFIRM; c++) {
        if (xi + c >= xn || yj + s + c >= yn) {
          ok = xi + c >= xn && yj + s + c >= yn;
          break;
        }
        if (x[xi + c] !== y[yj + s + c]) {
          ok = false;
          break;
        }
      }
      if (ok) return s;
    }
    return 0;
  };
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      i++;
      j++;
      continue;
    }
    if (i + 1 < n && j + 1 < m && a[i + 1] === b[j] && b[j + 1] === a[i]) {
      cost += 2;
      i += 2;
      j += 2;
      continue;
    }
    const ins = ahead(a, i, n, b, j, m);
    if (ins > 0) {
      cost += ins;
      j += ins;
      continue;
    }
    const del = ahead(b, j, m, a, i, n);
    if (del > 0) {
      cost += del;
      i += del;
      continue;
    }
    cost += 2;
    i++;
    j++;
  }
  return cost + (n - i) + (m - j);
}

/**
 * The edit runs of the middle texts, as [kind, count] pairs in order, with
 * kind KEEP / DEL / INS. This is Myers's greedy search exactly as
 * makefun-diff runs it, only faster: for d = 0, 1, ... and each diagonal
 * k = x - y from -d to d in steps of 2, the furthest point a path of d edits
 * reaches on k is one old line past the furthest (d-1)-point on k - 1 (a
 * deletion) or one new line past the furthest (d-1)-point on k + 1 (an
 * insertion), whichever lies further into the old text, the deletion when
 * both reach the same point; a move past the end of either text is no
 * candidate; from that point the path follows every run of equal lines as
 * far as it goes. The first path to reach both ends is the script.
 *
 * The furthest x per (d, k) lives in one flat table: diagonal d's region
 * starts at base(d) = d * (d + 3) / 2, its first slot is a pad that is never
 * written, and V_d[i] (i = (k + d) / 2) sits at base(d) + 1 + i, stored as
 * x + 1 so that 0 means "no path" and a fresh table needs no fill. The pad
 * makes the two out-of-range reads of a step (i = 0 for the deletion's
 * predecessor, i = d for the insertion's) come back dead without a branch.
 * Only diagonals with d + |(n - m) - k| <= bound are visited (see the header);
 * when bound is the true distance this is half the visits of the full
 * triangle, and the path found is the same.
 */
function searchRuns(a, b, n, m, bound, prune) {
  const km = n - m;
  let cap = 1024;
  let flat = new Int32Array(((cap + 1) * (cap + 4)) / 2);
  const base = (d) => (d * (d + 3)) / 2;

  // d = 0: the snake on diagonal 0.
  let x = 0;
  const lim = n < m ? n : m;
  while (x < lim && a[x] === b[x]) x++;
  flat[1] = x + 1;
  if (x >= n && x >= m) return x > 0 ? [[KEEP, x]] : [];

  let foundD = -1;
  let foundK = 0;
  for (let d = 1; d <= bound; d++) {
    if (d > cap) {
      const nextCap = cap * 2 + 1;
      const grown = new Int32Array(((nextCap + 1) * (nextCap + 4)) / 2);
      grown.set(flat);
      flat = grown;
      cap = nextCap;
    }
    const basePrev = base(d - 1);
    const writeAt = base(d) + 1;
    let iLo;
    let iHi;
    if (prune) {
      const slack = bound - d;
      let kLo = km - slack;
      if (kLo < -d) kLo = -d;
      let kHi = km + slack;
      if (kHi > d) kHi = d;
      iLo = (kLo + d + 1) >> 1;
      iHi = (kHi + d) >> 1;
      if (iLo < 0) iLo = 0;
      if (iHi > d) iHi = d;
    } else {
      iLo = 0;
      iHi = d;
    }
    for (let i = iLo; i <= iHi; i++) {
      const k = 2 * i - d;
      // Predecessors on d - 1, decoded from x + 1 (-1 when no path). The
      // deletion's predecessor is V[i - 1], read at basePrev + i; the
      // insertion's is V[i], read at basePrev + 1 + i. Both reads land on a
      // pad slot, hence dead, when i is out of range.
      const xDelPrev = flat[basePrev + i] - 1;
      const xInsPrev = flat[basePrev + 1 + i] - 1;
      let xd = -1;
      let xi = -1;
      if (xDelPrev >= 0 && xDelPrev < n) xd = xDelPrev + 1;
      if (xInsPrev >= 0 && xInsPrev - k - 1 < m) xi = xInsPrev;
      if (xd < 0 && xi < 0) continue;
      // Deletion wins the tie, exactly as makefun-diff does.
      let xx = xd >= xi ? xd : xi;
      while (xx < n && xx - k < m && a[xx] === b[xx - k]) xx++;
      flat[writeAt + i] = xx + 1;
      if (xx >= n && xx - k >= m) {
        foundD = d;
        foundK = k;
        break;
      }
    }
    if (foundD >= 0) break;
  }
  if (foundD < 0) return null;

  // Walk the winning path back to the start, rebuilding its runs in reverse.
  const rev = [];
  const push = (kind, count) => {
    const last = rev[rev.length - 1];
    if (last !== undefined && last[0] === kind) last[1] += count;
    else rev.push([kind, count]);
  };
  let d = foundD;
  let k = foundK;
  x = n;
  while (d > 0) {
    const i = (k + d) >> 1;
    const basePrev = base(d - 1);
    const xDelPrev = flat[basePrev + i] - 1;
    const xInsPrev = flat[basePrev + 1 + i] - 1;
    let xd = -1;
    let xi = -1;
    if (xDelPrev >= 0 && xDelPrev < n) xd = xDelPrev + 1;
    if (xInsPrev >= 0 && xInsPrev - k - 1 < m) xi = xInsPrev;
    const isDel = xd >= xi;
    const preX = isDel ? xd : xi;
    const snake = x - preX;
    if (snake > 0) push(KEEP, snake);
    push(isDel ? DEL : INS, 1);
    k = isDel ? k - 1 : k + 1;
    x = isDel ? xDelPrev : xInsPrev;
    d--;
  }
  const first = flat[1] - 1;
  if (first > 0) push(KEEP, first);
  rev.reverse();
  return rev;
}

/** The runs of the middle texts, with a full search as a safety net. */
function middleRuns(a, b, n, m) {
  if (n === 0 && m === 0) return [];
  const bound = greedyBound(a, b, n, m);
  const runs = searchRuns(a, b, n, m, bound, true);
  if (runs !== null) return runs;
  // The bound is a valid script's length, so this never runs; keep it so a
  // surprising input still gets the exact answer instead of an error.
  return searchRuns(a, b, n, m, n + m, false);
}

/** One line as the patch writes it: its op, the line, and "%" on a line of its own when the line had no newline. */
function written(op, line) {
  return line.endsWith('\n') ? op + line : op + line + '\n%\n';
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const a = splitLines(input.old);
  const b = splitLines(input.new);
  const n = a.length;
  const m = b.length;

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;
  const midOld = n - prefix - suffix;
  const midNew = m - prefix - suffix;

  const [idsOld, idsNew] = lineIds(a, prefix, midOld, b, prefix, midNew);
  const mid = middleRuns(idsOld, idsNew, midOld, midNew);

  const runs = [];
  if (prefix > 0) runs.push([KEEP, prefix]);
  for (const r of mid) runs.push(r);
  if (suffix > 0) runs.push([KEEP, suffix]);

  // The change runs: each a stretch of deletions and insertions between two
  // kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    const kind = r[0];
    const count = r[1];
    if (kind === KEEP) {
      o += count;
      p += count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (kind === DEL) {
      c.dels += count;
      o += count;
      deleted += count;
    } else {
      c.ins += count;
      p += count;
      inserted += count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }

  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written('=', a[at]));
      for (let i = 0; i < c.dels; i++) out.push(written('-', a[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written('+', b[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', a[at]));
  }
  return out.join('');
}
