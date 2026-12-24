// Editor text helpers: the line diff for the proof marks, the name-list toggles and row
// model for bundle list files, and the name rules the install and the editor share.
// Shared by web/app.js (browser) and lib/bundles.mjs, server.test.mjs (node).

/** Hunks of b against a: { start (index in b), count (lines in b), old (lines from a) }.
 * count 0 is a pure deletion before line `start`; old [] is a pure addition.
 * @param {string[]} a @param {string[]} b
 * @returns {{ start: number, count: number, old: string[] }[]} */
export function diffLines(a, b) {
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let s = 0;
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  const A = a.slice(p, a.length - s);
  const B = b.slice(p, b.length - s);
  if (!A.length && !B.length) return [];
  // ponytail: O(n*m) LCS on the changed middle; one hunk past 1M cells. Use Myers if large edits get common.
  if (A.length * B.length > 1e6) return [{ start: p, count: B.length, old: A }];
  const n = A.length, m = B.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const hunks = [];
  let i = 0, j = 0;
  /** @type {{ start: number, count: number, old: string[] } | null} */
  let cur = null;
  while (i < n || j < m) {
    if (i < n && j < m && A[i] === B[j]) { if (cur) hunks.push(cur); cur = null; i++; j++; continue; }
    cur = cur || { start: p + j, count: 0, old: [] };
    if (j < m && (i >= n || dp[i][j + 1] >= dp[i + 1][j])) { cur.count++; j++; } else { cur.old.push(A[i]); i++; }
  }
  if (cur) hunks.push(cur);
  return hunks;
}

// A bundle name list (skills.txt, plugins.txt): one name per line; `#` comments and
// blank lines. A `#` after a name is not a comment: parseNameList refuses that line,
// so the editor keeps the raw line and does not tick the name.
/** @param {string} line @returns {string} */
const listEntry = (line) => { const t = line.trim(); return t.startsWith('#') ? '' : t; };
/** @param {string} text @returns {Set<string>} */
export function listNames(text) {
  return new Set(text.split('\n').map(listEntry).filter(Boolean));
}
// Adds the name as a new last line, or drops every line that names it. Other lines,
// comments and blank lines stay as they are, so the proof marks show only this edit.
/** @param {string} text @param {string} name @param {boolean} on @returns {string} */
export function setListName(text, name, on) {
  if (listNames(text).has(name) === on) return text;
  if (on) return (text === '' || text.endsWith('\n') ? text : text + '\n') + name + '\n';
  return text.split('\n').filter((line) => listEntry(line) !== name).join('\n');
}

// The name rules of specs/bundles.md: skills follow the skill structure gate's rule;
// plugins are npm package names, one optional @scope/ prefix on the same rule, plus the
// omp installed-plugin form `name@marketplace` (the keys of installed_plugins.json); a
// marketplace name is lowercase letters, digits, dot, underscore and hyphen (omp's
// `__local__` plugin-dir form included). One source: the installer (lib/bundles.mjs)
// and the dashboard's bundle actions import them, so the editor refuses exactly the
// names the install refuses.
export const SKILL_NAME = /^[a-z0-9][a-z0-9-]*$/;
export const PLUGIN_NAME = /^(?:@[a-z0-9][a-z0-9-]*\/)?[a-z0-9][a-z0-9-]*(?:@[a-z0-9_.-]+)?$/;
const NAME_RE = { skill: SKILL_NAME, plugin: PLUGIN_NAME };
// The Checklist tab's row model for a bundle name list. `names` holds the valid names
// (a row is ticked iff listed here, and the count is names.size of known.length);
// `extra` holds valid names the snapshot does not know (checkbox rows); `refused` holds
// the raw lines the install refuses (parseNameList's rule, flagged rows without a
// checkbox, outside the count). server.test.mjs pins it against parseNameList.
/** @param {string} text @param {'skill' | 'plugin'} kind @param {string[]} knownNames
 * @returns {{ names: Set<string>, extra: string[], refused: string[] }} */
export function checklistRows(text, kind, knownNames) {
  const re = NAME_RE[kind] ?? NAME_RE.skill;
  const entries = [...listNames(text)];
  const names = new Set(entries.filter((n) => re.test(n)));
  const known = new Set(knownNames);
  return {
    names,
    extra: [...names].filter((n) => !known.has(n)),
    refused: entries.filter((n) => !re.test(n)),
  };
}
