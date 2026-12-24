// Bundle resolution for per-project skills, plugins and worker lists
// (specs/bundles.md). Pure reads and validation: every problem throws a
// whole-run refusal message that names its source, and no function writes.
// The data repo layout: bundles/<name>/ holds any of the six list files;
// projects/projects.json maps each project to the bundles it uses. A bundle
// named core applies to every project. Merge order is core, then the
// project's bundles in array order, then the project's own workers/<p>/
// lists; an item named twice counts once, at its first name.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { assertSourceInside } from './data.mjs';


/** The list files a bundle folder may hold: the four worker files plus the two bundle-only name lists. */
export const BUNDLE_FILES = ['apt.txt', 'tools.json', 'env.txt', 'requirements.txt', 'skills.txt', 'plugins.txt'];

// The name rules of specs/bundles.md: skills follow the skill structure gate's
// rule; plugins are npm package names, one optional @scope/ prefix on the same
// rule, plus the omp installed-plugin form `name@marketplace` (the keys of
// installed_plugins.json); a marketplace name is lowercase letters, digits,
// dot, underscore and hyphen (omp's `__local__` plugin-dir form included).
const SKILL_NAME = /^[a-z0-9][a-z0-9-]*$/;
const PLUGIN_NAME = /^(?:@[a-z0-9][a-z0-9-]*\/)?[a-z0-9][a-z0-9-]*(?:@[a-z0-9_.-]+)?$/;

/** @param {string} dataDir @returns {boolean} True when bundles/ exists as a directory. */
export function isBundlesMode(dataDir) {
  const dir = join(dataDir, 'bundles');
  try { return statSync(dir).isDirectory(); } catch { return false; }
}

/**
 * Parses the projects table of projects.json. A project value is the legacy
 * extras array or an object with optional `extras` and `bundles` arrays.
 * Throws with a `projects.json: ...` message on any malformed entry.
 * @param {unknown} table @returns {{ name: string, extras: string[], bundles: string[] }[]}
 */
export function parseManifestProjects(table) {
  if (typeof table !== 'object' || table === null || Array.isArray(table)) throw new Error('projects.json: projects must be an object');
  return Object.entries(table).map(([name, value]) => {
    /** @param {string} label @param {unknown} v @returns {string[]} */
    const stringArray = (label, v) => {
      if (!Array.isArray(v) || v.some(f => typeof f !== 'string')) throw new Error(`projects.json: ${label} for "${name}" must be an array of strings`);
      return v;
    };
    if (Array.isArray(value)) return { name, extras: stringArray('extras', value), bundles: [] };
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`projects.json: project "${name}" must be an extras array or an object with extras and bundles`);
    return {
      name,
      extras: value.extras === undefined ? [] : stringArray('extras', value.extras),
      bundles: value.bundles === undefined ? [] : stringArray('bundles', value.bundles),
    };
  });
}

/**
 * Reads one bundle folder into file -> bytes for the known list files.
 * Throws when the folder is missing, is not a directory, or holds a file
 * outside BUNDLE_FILES.
 * @param {string} dataDir @param {string} name @returns {Map<string, Buffer>}
 */
export function readBundleFolder(dataDir, name) {
  if (!SKILL_NAME.test(name)) throw new Error(`bundles: "${name}" is not a valid bundle folder name`);
  const dir = join(dataDir, 'bundles', name);
  let st;
  try { st = statSync(dir); } catch { throw new Error(`bundles: bundle "${name}" has no folder under bundles/`); }
  if (!st.isDirectory()) throw new Error(`bundles: bundle "${name}" is not a folder under bundles/`);
  // statSync follows a directory symlink, so the containment check must fire
  // before the first read of the folder (specs/bundles.md, "Refusals before any
  // write"): a folder planted as a symlink that resolves outside the data repo
  // refuses whole-run, and no entry of it is ever read or quoted. A folder
  // symlink resolving inside the data repo is a bundle folder like a real one.
  assertSourceInside(dataDir, dir);
  const files = new Map();
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!BUNDLE_FILES.includes(entry.name)) throw new Error(`bundles/${name}: unexpected file "${entry.name}" (allowed: ${BUNDLE_FILES.join(', ')})`);
    if (entry.isFile()) files.set(entry.name, readFileSync(join(dir, entry.name)));
    else throw new Error(`bundles/${name}: "${entry.name}" must be a regular file`);
  }
  return files;
}

/**
 * Parses a name list (skills.txt or plugins.txt): one name per line, `#`
 * comments and blank lines. Throws with the path and the first broken rule.
 * @param {Buffer} bytes @param {string} path @param {'skill' | 'plugin'} kind @returns {string[]}
 */
export function parseNameList(bytes, path, kind) {
  const re = kind === 'skill' ? SKILL_NAME : PLUGIN_NAME;
  const names = [];
  for (const [i, raw] of bytes.toString('utf8').split('\n').entries()) {
    const line = raw.replace(/\r$/, '').trim();
    if (!line || line.startsWith('#')) continue;
    if (!re.test(line)) throw new Error(`${path}:${i + 1}: "${line}" is not a valid ${kind} name`);
    names.push(line);
  }
  return names;
}

/**
 * Every name of a name list that the install's rule refuses, one
 * parseNameList-shaped message each. parseNameList itself stops at the first
 * broken line, so a caller that must report every offender (the dashboard's
 * turn-on) validates the names here; `headerLines` counts the comment header
 * into the reported line numbers.
 * @param {string} rel @param {'skill' | 'plugin'} kind @param {string[]} names @param {number} headerLines @returns {string[]}
 */
export function nameListProblems(rel, kind, names, headerLines) {
  const re = kind === 'skill' ? SKILL_NAME : PLUGIN_NAME;
  const problems = [];
  for (const [i, name] of names.entries()) {
    if (!re.test(name)) problems.push(`${rel}:${i + headerLines + 1}: "${name}" is not a valid ${kind} name`);
  }
  return problems;
}

/**
 * Merges name lists in order; an item named twice counts once, at its first
 * name. @param {string[][]} lists @returns {string[]}
 */
export function mergeNameLists(...lists) {
  const seen = new Set();
  for (const list of lists) for (const name of list) if (!seen.has(name)) seen.add(name);
  return [...seen];
}

/**
 * Non-name list lines (apt.txt, env.txt, requirements.txt): `#` comments and
 * blank lines out, everything else kept verbatim. @param {Buffer} bytes @returns {string[]}
 */
const listLines = bytes => bytes.toString('utf8').split('\n')
  .map(l => l.replace(/\r$/, ''))
  .filter(l => l.trim() && !l.trim().startsWith('#'));

/** First token of a list line: the dedup key for apt and env lines. @param {string} line */
const firstToken = line => line.trim().split(/\s+/)[0];

/**
 * Merges line lists in order, keeping the first line of every item. With
 * `lastWins`, a later line of an already-merged item replaces the earlier
 * line, keeping the earlier line's position: env.txt lines carry an optional
 * `plain` modifier, so a name seen again in a later list re-states the form.
 * `keyOf` overrides the dedup key: requirements.txt lines spell
 * `name==version --hash=...`, so the key is the package name before `==`.
 * The merged file drops comments and blank lines (derived state; the sources
 * keep them). @param {Buffer[]} parts @param {{ lastWins?: boolean, keyOf?: (line: string) => string }} [opts] @returns {Buffer | null}
 */
function mergeLineFiles(parts, { lastWins = false, keyOf = firstToken } = {}) {
  if (!parts.length) return null;
  /** @type {Map<string, string>} */
  const byKey = new Map();
  for (const part of parts) for (const line of listLines(part)) {
    const key = keyOf(line);
    if (byKey.has(key) && !lastWins) continue;
    byKey.set(key, line);
  }
  return byKey.size ? Buffer.from(`${[...byKey.values()].join('\n')}\n`) : null;
}

// The platforms a tools.json entry may name in its optional `os` filter or in a per-OS
// value object (specs/canonical-form.md, "Per-OS differences as data"): install
// resolves both for the target and drops the resolved wrapper, so no file is ever
// duplicated per OS. An entry whose `os` misses the target drops; a plain object value
// is per-OS only when every own key names one of these platforms.
const PLATFORMS = ['linux', 'win32', 'darwin'];

// resolveToolsEntries(path, bytes, platform): parses one tools.json buffer into the
// entries resolved for `platform`. Per entry: the name rule holds; the optional `os`
// filter must be an array of known platforms or the run refuses, and an entry it
// excludes from the target drops; the `os` field itself never survives (resolved
// capture-side data); a plain object value resolves to the target platform's value.
// Throws with the path and the entry name on any broken rule. One walker for
// mergeToolsFiles and renderToolsJson, so the two cannot drift.
/**
 * @param {string} path @param {Buffer} bytes @param {string} platform @returns {Record<string, unknown>[]}
 */
function resolveToolsEntries(path, bytes, platform) {
  let arr;
  try { arr = JSON.parse(bytes.toString('utf8')); } catch (err) { throw new Error(`${path}: ${(/** @type {Error} */ (err)).message}`); }
  if (!Array.isArray(arr)) throw new Error(`${path}: tools.json must be a JSON array`);
  /** @type {Record<string, unknown>[]} */
  const out = [];
  for (const entry of arr) {
    const rec = /** @type {Record<string, unknown>} */ (entry);
    const name = rec?.name;
    if (typeof name !== 'string' || !name) throw new Error(`${path}: every tools.json entry needs a string name`);
    if (rec.os !== undefined) {
      const os = rec.os;
      if (!Array.isArray(os)) {
        throw new Error(`${path}: entry "${name}": os must be an array of platform names (${PLATFORMS.join(', ')})`);
      }
      const bad = os.find(p => !PLATFORMS.includes(/** @type {string} */ (p)));
      if (bad !== undefined) {
        throw new Error(`${path}: entry "${name}": os must be an array of platform names (${PLATFORMS.join(', ')}); got "${String(bad)}"`);
      }
      if (!os.includes(platform)) continue;
    }
    /** @type {Record<string, unknown>} */
    const resolved = { ...rec };
    delete resolved.os;
    for (const [key, value] of Object.entries(resolved)) {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) continue;
      const keys = Object.keys(value);
      const unknown = keys.find(k => !PLATFORMS.includes(k));
      if (unknown !== undefined) throw new Error(`${path}: entry "${name}": unknown platform "${unknown}" in "${key}" (${PLATFORMS.join(', ')})`);
      if (!keys.length) continue;
      if (!Object.hasOwn(value, platform)) throw new Error(`${path}: entry "${name}": "${key}" has no value for platform "${platform}" (keys: ${keys.join(', ')})`);
      resolved[key] = /** @type {Record<string, unknown>} */ (value)[platform];
    }
    out.push(resolved);
  }
  return out;
}

/**
 * Merges tools.json arrays in order, resolving every entry for `platform` first, so
 * the name dedup, first wins, applies to the resolved entries. Throws with the path
 * when a part is not a JSON array or an entry breaks a per-OS rule.
 * @param {[string, Buffer][]} parts @param {string} platform @returns {Buffer | null}
 */
function mergeToolsFiles(parts, platform) {
  if (!parts.length) return null;
  const seen = new Set();
  /** @type {Record<string, unknown>[]} */
  const out = [];
  for (const [path, bytes] of parts) {
    for (const entry of resolveToolsEntries(path, bytes, platform)) {
      const name = /** @type {string} */ (entry.name);
      if (seen.has(name)) continue;
      seen.add(name);
      out.push(entry);
    }
  }
  return out.length ? Buffer.from(`${JSON.stringify(out, null, 2)}\n`) : null;
}

/**
 * Renders one tools.json file's bytes for `platform` (specs/canonical-form.md): the
 * same per-OS entry rules as the merge, then the merged serialization. Null when
 * every entry drops for the platform. Refusals name the bare file, not a bundle or
 * workers path; the caller owns the fuller label. Serves the verbatim non-bundles
 * install path; resolveBundlePlan serves the bundles path through mergeToolsFiles.
 * @param {Buffer} bytes @param {string} platform @returns {Buffer | null}
 */
export function renderToolsJson(bytes, platform) {
  const out = resolveToolsEntries('tools.json', bytes, platform);
  return out.length ? Buffer.from(`${JSON.stringify(out, null, 2)}\n`) : null;
}

/**
 * Merges named sources in order with per-item source labels, mirroring
 * mergeNameLists: the first occurrence of a name wins, at its first source,
 * in first-seen order. The dashboard's per-project effective lists label
 * every item with the bundle or worker folder that names it.
 * @param {[string, string[]][]} parts @returns {{ item: string, source: string }[]}
 */
export function mergeNamedSources(parts) {
  /** @type {Map<string, string>} */
  const byItem = new Map();
  for (const [source, names] of parts) for (const name of names) if (!byItem.has(name)) byItem.set(name, source);
  return [...byItem].map(([item, source]) => ({ item, source }));
}

/**
 * Merges line-list sources in order with per-item source labels, mirroring
 * mergeLineFiles: comments and blank lines out, the first line of an item
 * wins, and with `lastWins` a later line of an already-merged item replaces
 * it, keeping the earlier line's position but carrying the later source
 * (env.txt re-states a name with its later form). `keyOf` overrides the
 * dedup key (requirements.txt: the package name before `==`, lowercased).
 * Items are the surviving lines verbatim.
 * @param {[string, Buffer][]} parts @param {{ lastWins?: boolean, keyOf?: (line: string) => string }} [opts] @returns {{ item: string, source: string }[]}
 */
export function mergeLineSources(parts, { lastWins = false, keyOf = firstToken } = {}) {
  /** @type {Map<string, { item: string, source: string }>} */
  const byKey = new Map();
  for (const [source, bytes] of parts) for (const line of listLines(bytes)) {
    const key = keyOf(line);
    if (byKey.has(key) && !lastWins) continue;
    byKey.set(key, { item: line, source });
  }
  return [...byKey.values()];
}

/**
 * Merges tools.json sources in order with per-item source labels, mirroring
 * mergeToolsFiles: JSON arrays, dedup on the entry name, first wins whole;
 * the item is the entry name. Throws with the same `${path}: ...` messages
 * as mergeToolsFiles.
 * @param {[string, Buffer][]} parts @returns {{ item: string, source: string }[]}
 */
export function mergeToolsSources(parts) {
  const seen = new Set();
  /** @type {{ item: string, source: string }[]} */
  const out = [];
  for (const [path, bytes] of parts) {
    let arr;
    try { arr = JSON.parse(bytes.toString('utf8')); } catch (err) { throw new Error(`${path}: ${(/** @type {Error} */ (err)).message}`); }
    if (!Array.isArray(arr)) throw new Error(`${path}: tools.json must be a JSON array`);
    for (const entry of arr) {
      const name = /** @type {{ name?: unknown }} */ (entry)?.name;
      if (typeof name !== 'string' || !name) throw new Error(`${path}: every tools.json entry needs a string name`);
      if (seen.has(name)) continue;
      seen.add(name);
      out.push({ item: name, source: path });
    }
  }
  return out;
}

// Reads one worker list file of a folder, null when absent. A link that
// escapes the data repo refuses instead of being followed (snapshot
// containment), before any byte is read.
/** @param {string} dataDir @param {string} dir @param {string} file @returns {Buffer | null} */
const readWorkerFile = (dataDir, dir, file) => {
  const p = join(dir, file);
  if (!existsSync(p)) return null;
  assertSourceInside(dataDir, p);
  return readFileSync(p);
};

/**
 * A name that two snapshot skill directories share must never reach an install
 * (ALAT-323): bundles mode keys every per-project skill folder by the snapshot
 * folder's basename, so one carried name would install one folder from both
 * copies, and the record, the scan verdict, and the relSource cleanup would
 * point at one arbitrary source. The plan refuses such a name and names every
 * matching directory. A caller that passes no `skillNameDirs` (a unit test
 * without a snapshot tree) plans no shared name, and a name with one directory
 * or none holds no ambiguity.
 * @param {string} source
 * @param {string} name
 * @param {Map<string, string[]> | undefined} skillNameDirs
 * @returns {void}
 */
const refuseSharedSkillDirs = (source, name, skillNameDirs) => {
  const dirs = skillNameDirs?.get(name);
  if (!dirs || dirs.length < 2) return;
  throw new Error(`${source}: skill "${name}" matches more than one snapshot skill directory (${dirs.join(', ')}); a per-project folder of that name would hold one merged copy of both, so the run refuses`);
};

/**
 * Resolves the full bundle plan for a data repo (specs/bundles.md). Throws a
 * whole-run refusal message on any unknown name, unknown bundle, misplaced
 * file, or malformed manifest, so a caller can refuse before its first write.
 *
 * @param {{
 *   dataDir: string,
 *   projects: { name: string, extras: string[], bundles: string[] }[],
 *   knownSkills: Set<string>,
 *   knownPlugins: Set<string>,
 *   skillNameDirs?: Map<string, string[]>,
 *   platform?: string,
 * }} input
 * `platform` is the target OS for the per-OS tools.json rules; it defaults to
 * `process.platform` for today's callers (the install host is the target).
 * `skillNameDirs` maps every snapshot skill folder's basename to the snapshot
 * rels of all directories of that name; the caller passes it when a snapshot
 * tree exists, and the plan then refuses a carried name that two or more
 * directories share (ALAT-323).
 * @returns {{ core: { lists: Map<string, string[]>, workerFiles: Map<string, Buffer> }, projects: { name: string, lists: Map<string, string[]>, workerFiles: Map<string, Buffer> }[] }}
 * `lists` holds the merged `skills` and `plugins` name lists. `workerFiles`
 * holds the merged worker-list bytes per file (absent files omitted); an
 * empty map means the project plans no worker file.
 */
export function resolveBundlePlan({ dataDir, projects, knownSkills, knownPlugins, skillNameDirs, platform = process.platform }) {
  const bundleNames = existsSync(join(dataDir, 'bundles'))
    // A directory symlink is a bundle-folder candidate like a real directory:
    // readBundleFolder reads it and refuses when it resolves outside the data
    // repo. Skipping symlinks here would leave a planted folder unread-but-present
    // and misreport a referenced one as an unknown bundle.
    ? readdirSync(join(dataDir, 'bundles'), { withFileTypes: true }).filter(e => e.isDirectory() || e.isSymbolicLink()).map(e => e.name)
    : [];
  // A bundle folder's name lists are validated once, against the repo's known
  // items, so every later reference is already proven known.
  /** @type {Map<string, { lists: Map<string, string[]>, workerFiles: Map<string, Buffer> }>} */
  const bundles = new Map();
  for (const name of bundleNames) {
    const files = readBundleFolder(dataDir, name);
    const lists = new Map();
    const skills = files.get('skills.txt');
    if (skills !== undefined) {
      const parsed = parseNameList(skills, `bundles/${name}/skills.txt`, 'skill');
      for (const item of parsed) {
        if (!knownSkills.has(item)) throw new Error(`bundles/${name}/skills.txt: unknown skill "${item}" (the data repo holds no skill folder of that name)`);
        refuseSharedSkillDirs(`bundles/${name}/skills.txt`, item, skillNameDirs);
      }
      lists.set('skills', parsed);
    }
    const plugins = files.get('plugins.txt');
    if (plugins !== undefined) {
      const parsed = parseNameList(plugins, `bundles/${name}/plugins.txt`, 'plugin');
      for (const item of parsed) if (!knownPlugins.has(item)) throw new Error(`bundles/${name}/plugins.txt: unknown plugin "${item}" (the data repo holds no plugin of that name)`);
      lists.set('plugins', parsed);
    }
    /** @type {Map<string, Buffer>} */
    const workerFiles = new Map();
    for (const file of ['apt.txt', 'tools.json', 'env.txt', 'requirements.txt']) {
      const bytes = files.get(file);
      if (bytes !== undefined) workerFiles.set(file, bytes);
    }
    bundles.set(name, { lists, workerFiles });
  }
  // The core bundle rides on every project; its worker files also merge into
  // every project's lists.
  const core = bundles.get('core') ?? { lists: new Map(), workerFiles: new Map() };
  /** @typedef {{ lists: Map<string, string[]>, workerFiles: Map<string, Buffer> }} Bundle */
  /** @param {{ name: string, bundles: string[] }} project @param {string} dir @param {[string, Bundle][]} refs Name/bundle pairs, each bundle proven to exist by the caller. */
  const forProject = (project, dir, refs) => {
    /** @type {Map<string, string[]>} */
    const lists = new Map();
    /** @type {{ kind: 'skill' | 'plugin', path: string, known: Set<string> }[]} */
    const kinds = [
      { kind: 'skill', path: 'skills.txt', known: knownSkills },
      { kind: 'plugin', path: 'plugins.txt', known: knownPlugins },
    ];
    for (const { kind, path, known } of kinds) {
      const ownBytes = readWorkerFile(dataDir, dir, path);
      const bundleLists = refs.map(([, bundle]) => bundle.lists.get(`${kind}s`) ?? []);
      const coreNames = core.lists.get(`${kind}s`) ?? [];
      // No own file and no names from core or the bundles: no per-project
      // skill list at all (an empty set plans no folder). The plugins list
      // must always exist, though: the consumer scopes a project's plugins
      // only when the file exists, so an empty set still writes an empty
      // file — a missing one would fall back to every plugin of the home.
      const pluginsKind = kind === 'plugin';
      if (!pluginsKind && ownBytes === null && !coreNames.length && !bundleLists.some(l => l.length)) continue;
      const parsed = ownBytes === null ? [] : parseNameList(ownBytes, `workers/${project.name}/${path}`, kind);
      for (const item of parsed) {
        if (!known.has(item)) throw new Error(`workers/${project.name}/${path}: unknown ${kind} "${item}" (the data repo holds no ${kind} of that name)`);
        if (kind === 'skill') refuseSharedSkillDirs(`workers/${project.name}/${path}`, item, skillNameDirs);
      }
      const merged = mergeNameLists(coreNames, ...bundleLists, parsed);
      // Skills named by core install into the home roots for every project, so
      // they never ride the per-project folder; the plugins list stays the
      // complete per-project set, because it replaces the unscoped fallback.
      const coreSet = new Set(coreNames);
      const final = kind === 'skill' ? merged.filter(name => !coreSet.has(name)) : merged;
      if (final.length || pluginsKind) lists.set(`${kind}s`, final);
    }
    // Worker files merge core, then the project's bundles in array order, then
    // the project's own list. A bundle reference is proven to exist above.
    /** @type {Map<string, Buffer>} */
    const workerFiles = new Map();
    for (const file of ['apt.txt', 'tools.json', 'env.txt', 'requirements.txt']) {
      const own = readWorkerFile(dataDir, dir, file);
      const parts = [
        ...(core.workerFiles.has(file) ? [[`bundles/core/${file}`, core.workerFiles.get(file)]] : []),
        ...refs.filter(([, bundle]) => bundle.workerFiles.has(file)).map(([name, bundle]) => /** @type {[string, Buffer]} */ ([`bundles/${name}/${file}`, /** @type {Buffer} */ (bundle.workerFiles.get(file))])),
        ...(own !== null ? [[`workers/${project.name}/${file}`, own]] : []),
      ];
      if (!parts.length) continue;
      const merged = file === 'tools.json'
        ? mergeToolsFiles(/** @type {[string, Buffer][]} */ (parts), platform)
        : file === 'requirements.txt'
          // The key mirrors validateRequirements' duplicate rule: the package
          // name before `==`, lowercased, so `PyYAML` and `pyyaml` count as
          // one package and the merged bytes never carry a duplicate.
          ? mergeLineFiles(/** @type {Buffer[]} */ (parts.map(([, bytes]) => bytes)), { keyOf: line => firstToken(line).split('==')[0].toLowerCase() })
          : mergeLineFiles(/** @type {Buffer[]} */ (parts.map(([, bytes]) => bytes)), { lastWins: file === 'env.txt' });
      if (merged !== null) workerFiles.set(file, merged);
    }
    return { lists, workerFiles };
  };
  return {
    core,
    projects: projects.map(project => {
      // Validate the bundle references before any merge, so a typo refuses the
      // run naming the project and the bundle.
      for (const b of project.bundles) if (!bundles.has(b)) throw new Error(`projects.json: project "${project.name}" names unknown bundle "${b}" (no folder bundles/${b}/)`);
      const refs = /** @type {[string, Bundle][]} */ (project.bundles.map(b => [b, bundles.get(b)]));
      return { name: project.name, ...forProject(project, join(dataDir, 'workers', project.name), refs) };
    }),
  };
}
