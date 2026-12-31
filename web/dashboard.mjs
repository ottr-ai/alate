// Dashboard core for the alate web UI: inventory scan and data-repo import.
// HTTP serving lives in server.ts; this module is transport-free.
import { createHash } from 'node:crypto';
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { assertSourceInside, checkDestination, cloneCommand, collectSkillDirs, dataHost, descriptionText, gitAuthEnv, githubHost, isFileSpec, isGitSegment, originGlob, parseDataSpec, parseGithubHost, parseIndexExec, redactSecrets, repoSpecKind, serverGitEnv, skillRootAlias, SNAP_AGENTS_DIR } from '../lib/data.mjs';
import { isBundlesMode, mergeLineSources, mergeNamedSources, mergeToolsSources, nameListProblems, parseNameList, readBundleFolder, SKILL_NAME, PLUGIN_NAME } from '../lib/bundles.mjs';
import { composeWorkerAdd, parseWorkerItems, validateWorkerBytes, workerItemKey } from '../lib/worker-lists.mjs';

/** @typedef {import('node:sqlite').DatabaseSync} DashDb */
/** @typedef {import('../lib/data.mjs').DataSpec} DataSpec */
/** @typedef {{ name: string, description: string }} RuleInfo */
/** @typedef {{ path: string, bytes: number }} FileInfo */
/** @typedef {{ name: string, origin: string, path: string, description: string, bundles: string[], shelf: boolean }} SkillInfo */
/** @typedef {{ name: string, version?: string, origin?: string, bundles: string[], shelf: boolean }} PluginInfo */
/** @typedef {{ name: string, files: string[], skills: string[], plugins: string[], items: { apt: string[], tools: string[], env: string[], requirements: string[] } }} BundleInfo */
/** @typedef {{ path: string, bytes: number, status: string }} InventoryEntry */
/** @typedef {{ item: string, source: string }} NamedItem */
/** @typedef {{ skills: NamedItem[], plugins: NamedItem[], apt: NamedItem[], env: NamedItem[], requirements: NamedItem[], tools: NamedItem[] }} EffectiveLists */
/** @typedef {{ name: string, extras: number, files: number, live: string, bundles: string[], effective: EffectiveLists, entries: InventoryEntry[] }} NamedProject */
/** @typedef {{ contextFiles: string[], named: NamedProject[] }} ProjectsInventory */
/** @typedef {{ rules: RuleInfo[], user: { configFiles: FileInfo[], others: FileInfo[], skills: SkillInfo[], extensions: string[], plugins: PluginInfo[] }, projects: ProjectsInventory, bundles: BundleInfo[], counts: { rules: number, skills: number, plugins: number, extensions: number, projects: number, bundles: number, userFiles: number }, warnings: string[] }} Inventory */
/** @typedef {{ added: string[], removed: string[], updated: string[] }} SectionChanges */
/** @typedef {Record<string, SectionChanges>} Changes */
/** @typedef {{ kind: string, spec: string, name: string, host: string, ref: string, importedSha: string, commitLabel: string, specKind?: ('local' | 'remote') }} SourceMeta */
/** @typedef {SourceMeta & { importedAt: string }} SourceInfo */
/** @typedef {{ dir: string, temp: boolean, source: SourceMeta }} ResolvedSource */
/** @typedef {{ checkedAt: string, remoteSha: string, available: boolean, ahead: number | null }} UpdateInfo */
/** @typedef {{ source: SourceInfo, inventory: Inventory | null, previous: Inventory | null, changes: Changes | null, update?: UpdateInfo | null, provision?: unknown }} StateDef */
/** @typedef {{ name: string, extras?: number, files?: number, live?: string, entries?: InventoryEntry[] }} ProjectListItem */
/** @typedef {{ rel: string, base: string | null, bytes: Buffer | null, message: string }} EditOp */
/** @typedef {'skill' | 'plugin' | 'apt' | 'env' | 'requirements' | 'tools'} BundleKind */
/** @typedef {{ commit: string, pushed: boolean, warning?: string, state: StateDef }} EditResult */
/** @typedef {Error & { status?: number, snapshotChanged?: boolean }} StatusedError */
/** @typedef {{ path: string, bytes: number, binary: boolean, content: string | null, hash: string }} StoredFile */

// Test hook: point the dashboard's GitHub traffic at a local fixture remote (override only).
const GH_BASE = process.env.ALATE_TEST_GH_BASE ?? null;

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const NOT_RULES = new Set(['AGENTS.md', 'README.md']);

// Frontmatter description of a markdown file: '' when absent. Metadata only — the body is never rendered.
/** @param {string} file @returns {string} */
function mdDescription(file) {
  const text = readFileSync(file, 'utf8');
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  return (front && descriptionText(front[1])) ?? '';
}

// CRLF-normalized comparison basis (same as sync-projects.mjs)
/** @param {Buffer} b */
const norm = b => b.toString('latin1').replaceAll('\r\n', '\n');

// Relative '/'-separated paths of regular files under dir; symlinks are never followed; [] when missing.
/**
 * @param {string} dir
 * @returns {string[]}
 */
function listFiles(dir) {
  if (!existsSync(dir)) return [];
  /** @type {string[]} */
  const out = [];
  /** @param {string} base */
  const walk = base => {
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const full = join(base, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push(relative(dir, full).replaceAll('\\', '/'));
    }
  };
  walk(dir);
  return out;
}

const USER_CONFIGS = ['omp/agent/config.yml', 'omp/agent/mcp.json', 'omp/agent/optimizer.json', 'omp/marketplaces.json'];
// Counted under user/ but not listed elsewhere; every counted file needs a row (F2).
const USER_OTHERS = [
  'omp/plugins/package.json',
  'omp/plugins/bun.lock',
  'omp/plugins/omp-plugins.lock.json',
  'omp/plugins/installed_plugins.json',
  `${SNAP_AGENTS_DIR}/.skill-lock.json`,
];

// Read-only inventory of a data repo. Missing pieces are empty, never fatal; findings land in warnings.
/**
 * @param {string} dir
 * @param {string | null} [liveRoot=null]
 * @returns {Inventory}
 */
function scanInventory(dir, liveRoot = null) {
  const warnings = [];
  const rules = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !/\.mdc?$/.test(entry.name) || NOT_RULES.has(entry.name)) continue;
    const file = join(dir, entry.name);
    assertSourceInside(dir, file);
    rules.push({ name: entry.name, description: mdDescription(file) });
  }

  const configFiles = [];
  for (const rel of USER_CONFIGS) {
    const file = join(dir, 'user', rel);
    if (!existsSync(file)) continue;
    assertSourceInside(dir, file);
    configFiles.push({ path: rel, bytes: statSync(file).size });
  }

  // The install's skill universe (lib/data.mjs collectSkillDirs): every directory named
  // skills/ or managed-skills/ anywhere under user/, not just the canonical roots. The
  // inventory drives the bundle board's known names, so a skill in a fourth root keeps
  // installing after "Turn on bundles" pins every project to those names. The same walk
  // counts user/ files (U3), so a scan costs one traversal. The canonical roots keep
  // their origin labels; a folder that only aliases a skill root is rejected whole by
  // the install, so it is warned here and left out.
  /** @type {SkillInfo[]} */
  const skills = [];
  // Basename -> the snapshot rels of every skill directory of that name (ALAT-323):
  // the install's resolveBundlePlan refuses a per-project skill name that two or more
  // directories share, and projectEffective warns with the same refusal text.
  const skillNameDirs = new Map();
  let userFiles = 0;
  const userRoot = join(dir, 'user');
  let walkUser = existsSync(userRoot);
  if (walkUser) {
    try {
      assertSourceInside(dir, userRoot);
    } catch {
      // U3: a linked user/ warns and is skipped, count and skills both.
      warnings.push('user/: link escapes the data repo; count skipped');
      walkUser = false;
    }
  }
  if (walkUser) {
    /** @type {string[]} */
    const rootAliases = [];
    /** @type {string[]} */
    const rootDirs = [];
    const stats = { files: 0 };
    const skillDirs = collectSkillDirs(userRoot, rootAliases, rootDirs, stats);
    userFiles = stats.files;
    // A skill root that realpaths outside the data repo (a planted link) refuses the scan,
    // like the old per-entry guard did through its children reads: the walk skips links,
    // so the recorded roots carry the guard.
    for (const root of rootDirs) assertSourceInside(dir, root);
    for (const skillDir of skillDirs) {
      assertSourceInside(dir, skillDir);
      const rel = `user/${relative(userRoot, skillDir).split(sep).join('/')}`;
      const segs = rel.split('/');
      const name = segs[segs.length - 1];
      const sameName = skillNameDirs.get(name);
      if (sameName) sameName.push(rel);
      else skillNameDirs.set(name, [rel]);
      const root = segs[segs.length - 2];
      const parent = segs.slice(1, -2).join('/');
      const origin = parent === 'omp/agent' ? root
        : parent === SNAP_AGENTS_DIR && root === 'skills' ? 'agents-skills'
        : parent === '' ? root : `${parent}/${root}`;
      const skillMd = join(skillDir, 'SKILL.md');
      skills.push({ name, origin, path: `${rel}/SKILL.md`, description: existsSync(skillMd) ? mdDescription(skillMd) : '', bundles: [], shelf: false });
    }
    for (const alias of rootAliases) {
      const info = skillRootAlias(basename(alias));
      const rel = `user/${relative(userRoot, alias).split(sep).join('/')}`;
      warnings.push(`${rel}: ${info?.reason ?? 'skill root alias'} of skill root "${info?.root ?? basename(alias)}"; the install rejects the folder`);
    }
    skills.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }

  const others = [];
  for (const rel of USER_OTHERS) {
    const file = join(dir, 'user', ...rel.split('/'));
    if (!existsSync(file)) continue;
    assertSourceInside(dir, file);
    others.push({ path: rel, bytes: statSync(file).size });
  }
  others.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const extBase = join(dir, 'user', 'omp', 'agent', 'extensions');
  /** @type {string[]} */
  let extensions = [];
  if (existsSync(extBase)) {
    try {
      assertSourceInside(dir, extBase);
      extensions = readdirSync(extBase).sort();
    } catch {
      warnings.push('user/omp/agent/extensions: link escapes the data repo; skipped');
    }
  }

  /** @type {PluginInfo[]} */
  const plugins = [];
  const seen = new Set();
  /** @param {string[]} names */
  const addPlugins = names => {
    for (const name of names) {
      if (seen.has(name)) continue;
      seen.add(name);
      plugins.push({ name, bundles: [], shelf: false });
    }
  };
  /** @param {string} rel */
  const readJson = rel => {
    const file = join(dir, ...rel.split('/'));
    if (!existsSync(file)) return null;
    assertSourceInside(dir, file);
    try {
      return JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      warnings.push(`${rel}: unparseable JSON, skipped`);
      return null;
    }
  };
  const pkg = readJson('user/omp/plugins/package.json');
  for (const name of Object.keys(pkg?.dependencies ?? {})) {
    if (seen.has(name)) continue;
    seen.add(name);
    plugins.push({ name, version: pkg.dependencies[name], origin: 'package.json', bundles: [], shelf: false });
  }
  const lock = readJson('user/omp/plugins/omp-plugins.lock.json');
  const lockNames = Object.keys(lock?.plugins ?? lock ?? {});
  const lockStart = plugins.length;
  addPlugins(lockNames);
  for (let i = lockStart; i < plugins.length; i++) plugins[i].origin = 'omp-plugins.lock.json';
  const installed = readJson('user/omp/plugins/installed_plugins.json');
  const instNames = Object.keys(installed?.plugins ?? installed ?? {});
  const instStart = plugins.length;
  addPlugins(instNames);
  for (let i = instStart; i < plugins.length; i++) plugins[i].origin = 'installed_plugins.json';

  // Bundles mode (specs/bundles.md): list every bundle folder with its present
  // list files and the names in its skills.txt/plugins.txt, and scan the worker
  // lists as further naming sources (workers/_all included). The dashboard
  // warns where the install refuses; it never fails the scan.
  const bundlesMode = isBundlesMode(dir);
  /** @type {BundleInfo[]} */
  const bundles = [];
  /** @type {string[]} */
  const workerSkills = [];
  /** @type {string[]} */
  const workerPlugins = [];
  // Raw list bytes per parsed bundle folder, for the per-project effective merges.
  /** @type {Map<string, Map<string, Buffer>>} */
  const bundleBytes = new Map();
  // Directory names directly under bundles/, for the unknown-bundle warning.
  /** @type {Set<string>} */
  const bundleDirNames = new Set();
  // Parsed name lists per worker folder; a project's own effective source
  // (workers/_all is a shelf-naming source only and never merges into a project).
  /** @type {Map<string, { skills: string[], plugins: string[] }>} */
  const workerNameLists = new Map();
  if (bundlesMode) {
    const workersBase = join(dir, 'workers');
    if (existsSync(workersBase)) {
      try {
        assertSourceInside(dir, workersBase);
        for (const entry of readdirSync(workersBase, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const wdir = join(workersBase, entry.name);
          assertSourceInside(dir, wdir);
          /** Per-folder parsed lists, kept for a project's own effective source. @type {{ skills: string[], plugins: string[] }} */
          const folderLists = { skills: [], plugins: [] };
          workerNameLists.set(entry.name, folderLists);
          /** @param {'skills.txt' | 'plugins.txt'} file @param {'skill' | 'plugin'} kind @param {string[]} into @param {string[]} folderInto */
          const readWorkerNames = (file, kind, into, folderInto) => {
            const path = join(wdir, file);
            if (!existsSync(path)) return;
            assertSourceInside(dir, path);
            try {
              const parsed = parseNameList(readFileSync(path), `workers/${entry.name}/${file}`, kind);
              for (const name of parsed) if (!into.includes(name)) into.push(name);
              folderInto.push(...parsed);
            } catch (err) {
              warnings.push(/** @type {Error} */ (err).message);
            }
          };
          readWorkerNames('skills.txt', 'skill', workerSkills, folderLists.skills);
          readWorkerNames('plugins.txt', 'plugin', workerPlugins, folderLists.plugins);
        }
      } catch {
        warnings.push('workers: link escapes the data repo; lists skipped');
      }
    }
    const knownSkills = new Set(skills.map(s => s.name));
    for (const entry of readdirSync(join(dir, 'bundles'), { withFileTypes: true })) {
      // A directory symlink is a bundle-folder candidate like a real directory,
      // or the project's effective lists would omit a bundle the install merges.
      if (entry.isDirectory() || entry.isSymbolicLink()) bundleDirNames.add(entry.name);
      let files;
      try {
        files = readBundleFolder(dir, entry.name);
      } catch (err) {
        // not a folder, or a misplaced file: the message names the bundle (and the file)
        warnings.push(/** @type {Error} */ (err).message);
        continue;
      }
      /** @type {string[]} */
      const skillNames = [];
      /** @type {string[]} */
      const pluginNames = [];
      /** @param {string} list @param {'skill' | 'plugin'} kind @param {string[]} into */
      const readNames = (list, kind, into) => {
        if (!files.has(list)) return;
        try {
          into.push(...parseNameList(/** @type {Buffer} */ (files.get(list)), `bundles/${entry.name}/${list}`, kind));
        } catch (err) {
          warnings.push(/** @type {Error} */ (err).message);
        }
      };
      readNames('skills.txt', 'skill', skillNames);
      readNames('plugins.txt', 'plugin', pluginNames);
      for (const name of skillNames) if (!knownSkills.has(name)) warnings.push(`bundles/${entry.name}: unknown skill "${name}"`);
      for (const name of pluginNames) if (!seen.has(name)) warnings.push(`bundles/${entry.name}: unknown plugin "${name}"`);
      // The bundle's own list items, single source, in file order: verbatim
      // lines for the three worker lists, entry names for tools.json.
      /** Parsed lines of one worker list file. @param {string} file @returns {string[]} */
      const fileItems = file => mergeLineSources([[`bundles/${entry.name}/${file}`, /** @type {Buffer} */ (files.get(file))]]).map(r => r.item);
      /** @type {{ apt: string[], tools: string[], env: string[], requirements: string[] }} */
      const items = {
        apt: files.has('apt.txt') ? fileItems('apt.txt') : [],
        tools: [],
        env: files.has('env.txt') ? fileItems('env.txt') : [],
        requirements: files.has('requirements.txt') ? fileItems('requirements.txt') : [],
      };
      if (files.has('tools.json')) {
        try {
          items.tools = mergeToolsSources([[`bundles/${entry.name}/tools.json`, /** @type {Buffer} */ (files.get('tools.json'))]]).map(r => r.item);
        } catch (err) {
          // a malformed array or a nameless entry: the message names the file, and the file yields []
          warnings.push(/** @type {Error} */ (err).message);
        }
      }
      bundles.push({ name: entry.name, files: [...files.keys()].sort(), skills: skillNames, plugins: pluginNames, items });
      bundleBytes.set(entry.name, files);
    }
    // Sorted bundle order: the per-item bundles arrays and the section follow it,
    // and the listing stays stable across platforms' readdir orders.
    bundles.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    // Per-item naming: the bundles that name the item, in bundle scan order; the
    // shelf means no bundle and no worker list names it.
    const bundleSkills = new Map();
    const bundlePlugins = new Map();
    for (const b of bundles) {
      for (const name of b.skills) { if (!bundleSkills.has(name)) bundleSkills.set(name, []); bundleSkills.get(name)?.push(b.name); }
      for (const name of b.plugins) { if (!bundlePlugins.has(name)) bundlePlugins.set(name, []); bundlePlugins.get(name)?.push(b.name); }
    }
    /** @param {string} name @param {Map<string, string[]>} named @param {string[]} workers @returns {{ bundles: string[], shelf: boolean }} */
    const naming = (name, named, workers) => ({ bundles: named.get(name) ?? [], shelf: !named.has(name) && !workers.includes(name) });
    for (const s of skills) Object.assign(s, naming(s.name, bundleSkills, workerSkills));
    for (const p of plugins) Object.assign(p, naming(p.name, bundlePlugins, workerPlugins));
  } else {
    for (const s of skills) { s.bundles = []; s.shelf = false; }
    for (const p of plugins) { p.bundles = []; p.shelf = false; }
  }

  // The shared-name refusal (ALAT-323) for one project: parts hold [label, names]
  // pairs in merge order (the label is `core`, a bundle name, or `workers/<p>`).
  // The install's resolveBundlePlan refuses the whole run when a per-project,
  // non-core skill name matches two or more snapshot skill directories; the scan
  // carries the same refusal as a warning. A name core names installs into the
  // home roots at its own paths, so it never refuses. Returns the merged rows.
  /** @param {string} projectName @param {[string, string[]][]} parts @returns {{ item: string, source: string }[]} */
  const sharedNameWarnings = (projectName, parts) => {
    const rows = mergeNamedSources(parts);
    for (const row of rows) {
      if (row.source === 'core') continue;
      const dirs = skillNameDirs.get(row.item);
      if (!dirs || dirs.length < 2) continue;
      const carriers = parts
        .filter(([, names]) => names.includes(row.item))
        .map(([label]) => label.startsWith('workers/') ? `${label}/skills.txt` : `bundles/${label}/skills.txt`);
      warnings.push(`${carriers.join(', ')}: skill "${row.item}" matches more than one snapshot skill directory (${[...dirs].sort().join(', ')}); the per-project folder of project "${projectName}" would hold one merged copy of both, so the run refuses`);
    }
    return rows;
  };

  // Per-project effective lists (specs/bundles.md merge order): core, then the
  // project's bundles whose folder exists, then the project's own workers/<p>/
  // lists. Every item keeps its first source; env.txt restatements win and keep
  // their first position. Computed from the already-parsed bundle lists, so a
  // broken file warns once, and the scan never throws.
  /** @param {string} projectName @param {string[]} refs @returns {EffectiveLists} */
  const projectEffective = (projectName, refs) => {
    /** Sources in merge order: the label is `core`, the bundle name, or (own) `workers/<p>`. @type {[string, Map<string, Buffer>][]} */
    const sources = [];
    if (bundleBytes.has('core')) sources.push(['core', /** @type {Map<string, Buffer>} */ (bundleBytes.get('core'))]);
    for (const b of refs) {
      if (!bundleDirNames.has(b)) {
        warnings.push(`projects.json: project "${projectName}" names unknown bundle "${b}" (no folder bundles/${b}/)`);
        continue;
      }
      // A folder that exists but failed to parse already warned in the bundle scan; it contributes nothing.
      if (bundleBytes.has(b)) sources.push([b, /** @type {Map<string, Buffer>} */ (bundleBytes.get(b))]);
    }
    // The own lists ride the worker scan's guards: a folder that scan could not
    // read (its escape already warned) contributes nothing here.
    const ownDir = workerNameLists.has(projectName) ? join(dir, 'workers', projectName) : null;
    /** @param {string} file @returns {Buffer | null} */
    const ownFile = file => {
      if (!ownDir) return null;
      const path = join(ownDir, file);
      if (!existsSync(path)) return null;
      try { assertSourceInside(dir, path); } catch { return null; }
      return readFileSync(path);
    };
    /** Bundle and own bytes of one worker list file, in merge order. @param {string} file @returns {[string, Buffer][]} */
    const lineParts = file => {
      /** @type {[string, Buffer][]} */
      const parts = [];
      for (const [label, bundleFiles] of sources) if (bundleFiles.has(file)) parts.push([label, /** @type {Buffer} */ (bundleFiles.get(file))]);
      const own = ownFile(file);
      if (own !== null) parts.push([`workers/${projectName}`, own]);
      return parts;
    };
    /** @type {[string, string[]][]} */
    const skillParts = [];
    /** @type {[string, string[]][]} */
    const pluginParts = [];
    /** @type {[string, string[]][]} */
    const toolParts = [];
    for (const [label] of sources) {
      const b = bundles.find(x => x.name === label);
      if (b) { skillParts.push([label, b.skills]); pluginParts.push([label, b.plugins]); toolParts.push([label, b.items.tools]); }
    }
    const ownLists = workerNameLists.get(projectName);
    if (ownLists) {
      skillParts.push([`workers/${projectName}`, ownLists.skills]);
      pluginParts.push([`workers/${projectName}`, ownLists.plugins]);
    }
    const ownTools = ownFile('tools.json');
    if (ownTools !== null) {
      try { toolParts.push([`workers/${projectName}`, mergeToolsSources([[`workers/${projectName}/tools.json`, ownTools]]).map(r => r.item)]); }
      catch (err) { warnings.push(/** @type {Error} */ (err).message); }
    }
    const mergedSkills = sharedNameWarnings(projectName, skillParts);
    return {
      skills: mergedSkills,
      plugins: mergeNamedSources(pluginParts),
      apt: mergeLineSources(lineParts('apt.txt'), {}),
      env: mergeLineSources(lineParts('env.txt'), { lastWins: true }),
      requirements: mergeLineSources(lineParts('requirements.txt'), { keyOf: line => line.trim().split(/\s+/)[0].split('==')[0].toLowerCase() }),
      tools: mergeNamedSources(toolParts),
    };
  };
  /** @returns {EffectiveLists} */
  const emptyEffective = () => ({ skills: [], plugins: [], apt: [], env: [], requirements: [], tools: [] });

  /** @type {ProjectsInventory} */
  const projects = { contextFiles: [], named: [] };
  const manifest = readJson('projects/projects.json');
  if (manifest) {
    projects.contextFiles = Array.isArray(manifest.contextFiles) && manifest.contextFiles.every(/** @param {unknown} f */ f => typeof f === 'string')
      ? manifest.contextFiles
      : (warnings.push('projects/projects.json: contextFiles must be an array of strings; ignored'), []);
    // W3: the contract requires a non-null object — absent/null/shape-wrong all warn and skip
    let table = null;
    if (manifest.projects !== null && typeof manifest.projects === 'object' && !Array.isArray(manifest.projects)) table = manifest.projects;
    else warnings.push('projects/projects.json: projects must be an object; ignored');
    for (const [name, value] of Object.entries(table ?? {})) {
      // F1: a projects.json key is a single path segment, never a traversal
      if (!name || name === '.' || name === '..' || /[\\/]/.test(name)) {
        warnings.push(`projects/projects.json: rejected unsafe project name "${name}"`);
        continue;
      }
      // parseManifestProjects semantics with per-entry tolerance: the legacy
      // value is the extras array, the object form holds extras and bundles.
      /** @type {unknown} */
      let extras;
      /** @type {string[]} */
      let projectBundles = [];
      if (Array.isArray(value)) extras = value;
      else if (value !== null && typeof value === 'object') {
        extras = /** @type {{ extras?: unknown }} */ (value).extras === undefined ? [] : /** @type {{ extras?: unknown }} */ (value).extras;
        const rawBundles = /** @type {{ bundles?: unknown }} */ (value).bundles;
        if (Array.isArray(rawBundles) && rawBundles.every(/** @param {unknown} f */ f => typeof f === 'string')) projectBundles = /** @type {string[]} */ (rawBundles);
        else if (rawBundles !== undefined) warnings.push(`projects/projects.json: bundles for "${name}" must be an array of strings; bundles ignored`);
      } else extras = value;
      if (!Array.isArray(extras) || !extras.every(/** @param {unknown} f */ f => typeof f === 'string')) {
        warnings.push(`projects/projects.json: extras for "${name}" must be an array of strings; project skipped`);
        continue;
      }
      const projectDir = join(dir, 'projects', name);
      // a missing snapshot dir is tolerated like every other missing piece
      const snapRels = existsSync(projectDir) ? (assertSourceInside(dir, projectDir), listFiles(projectDir)) : [];
      const liveDir = /** @type {string} */ (liveRoot ? join(liveRoot, name) : null);
      let live = liveRoot ? (existsSync(liveDir) ? 'checked' : 'gone') : 'off';
      if (live === 'checked') {
        try { assertSourceInside(/** @type {string} */ (liveRoot), liveDir); } catch {
          live = 'off';
          warnings.push(`${name}: live project dir escapes the workspace; drift not checked`);
        }
      }
      const entries = [];
      for (const snapRel of snapRels) {
        const snapFile = join(projectDir, ...snapRel.split('/'));
        let status;
        if (live === 'off') status = 'unknown';
        else {
          const liveFile = join(liveDir, ...snapRel.split('/'));
          status = !existsSync(liveFile) ? 'missing' : (norm(readFileSync(snapFile)) === norm(readFileSync(liveFile)) ? 'sync' : 'changed');
        }
        entries.push({ path: snapRel, bytes: statSync(snapFile).size, status });
      }
      if (live === 'checked') {
        for (const rel of [...projects.contextFiles, ...extras]) {
          if (snapRels.includes(rel)) continue;
          // manifest paths are client-controlled data: validate before use
          const segments = rel.replaceAll('\\', '/').split('/');
          if (segments.some(s => s === '' || s === '.' || s === '..')) {
            warnings.push(`${name}: rejected unsafe snapshot path "${rel}"`);
            continue;
          }
          const liveFile = join(liveDir, ...segments);
          // assertSourceInside realpaths its target, so it is only valid for existing paths
          if (!existsSync(liveFile) || !statSync(liveFile).isFile()) continue;
          try { assertSourceInside(liveDir, liveFile); } catch {
            warnings.push(`${name}: rejected unsafe snapshot path "${rel}"`);
            continue;
          }
          entries.push({ path: rel, bytes: statSync(liveFile).size, status: 'uncaptured' });
        }
      }
      entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      const effective = bundlesMode ? projectEffective(name, projectBundles) : emptyEffective();
      projects.named.push({ name, extras: extras.length, files: snapRels.length, live, bundles: projectBundles, effective, entries });
    }
  } else if (existsSync(join(dir, 'projects'))) {
    warnings.push('projects/projects.json: missing or unparseable; showing what exists');
  }

  // Workers-only projects (specs/bundles.md): the install adds every workers/<p>/
  // folder but _all as a project even when the manifest lacks it or the entry, so
  // each such folder's own list runs the same shared-name check (ALAT-323). A
  // manifest-named project already runs the check with its own list. Core rides
  // every project, so its names keep their exemption here too. Outside bundles
  // mode no worker folder is a project, and the map stays empty.
  const manifestNames = new Set(projects.named.map(p => p.name));
  const coreBundle = bundles.find(b => b.name === 'core');
  for (const [name, lists] of workerNameLists) {
    if (name === '_all' || manifestNames.has(name)) continue;
    /** @type {[string, string[]][]} */
    const parts = [];
    if (coreBundle) parts.push(['core', coreBundle.skills]);
    parts.push([`workers/${name}`, lists.skills]);
    sharedNameWarnings(name, parts);
  }

  // U3: userFiles came off the fused user/ walk above; an absent user/ is normal
  // (rules-only repo) and a linked one already warned there.
  return {
    rules,
    user: { configFiles, others, skills, extensions, plugins },
    projects,
    bundles,
    counts: {
      rules: rules.length,
      skills: skills.length,
      plugins: plugins.length,
      extensions: extensions.length,
      projects: projects.named.length,
      bundles: bundles.length,
      userFiles,
    },
    warnings,
  };
}

// Added/removed by name between two inventories; sections absent from previous are all added.
/**
 * @param {string[]} prevNames
 * @param {string[]} nextNames
 * @returns {SectionChanges}
 */
function sectionChanges(prevNames, nextNames) {
  const prev = new Set(prevNames);
  return {
    added: nextNames.filter(n => !prev.has(n)),
    removed: [...prev].filter(n => !nextNames.includes(n)),
    updated: [], // S7: filled when both sides have the name and the metadata differs
  };
}
/**
 * @param {Inventory | null} prev
 * @param {Inventory} next
 * @returns {Changes}
 */
function computeChanges(prev, next) {
  // names in both inventories whose scanned metadata changed
  /**
   * @template {{ name: string }} T
   * @param {T[]} prevList
   * @param {T[]} nextList
   * @param {(item: T) => string} sig
   * @returns {SectionChanges}
   */
  const withUpdates = (prevList, nextList, sig) => {
    const ch = sectionChanges(prevList.map(x => x.name), nextList.map(x => x.name));
    const prevSig = new Map(prevList.map(x => [x.name, sig(x)]));
    for (const nx of nextList) {
      if (prevSig.has(nx.name) && prevSig.get(nx.name) !== sig(nx)) ch.updated.push(nx.name);
    }
    return ch;
  };
  // W1: User layer changes track the displayed records, not every file under user/.
  // ponytail: content edits to a same-path config file stay invisible — we never read file bodies, only names/sizes.
  /** @param {Inventory | null} inv */
  const userIds = inv => [...new Set([
    ...(inv?.user?.configFiles ?? []).map(f => f.path),
    ...(inv?.user?.others ?? []).map(f => f.path),
    ...(inv?.user?.extensions ?? []),
  ])];
  // W2: Projects changes cover named projects plus context files, prefixed to stay distinct
  /** @param {Inventory | null} inv @returns {ProjectListItem[]} */
  const projList = inv => [
    ...(inv?.projects?.contextFiles ?? []).map(f => ({ name: '@context/' + f })),
    ...(inv?.projects?.named ?? []),
  ];
  const changes = {
    rules: withUpdates(prev?.rules ?? [], next.rules, r => r.description),
    // A bundles/shelf change is metadata: it marks the item updated.
    skills: withUpdates(prev?.user?.skills ?? [], next.user.skills, s => s.origin + '\u0000' + s.description + '\u0000' + (s.bundles ?? []).join(',') + '\u0000' + (s.shelf ? '1' : '0')),
    plugins: withUpdates(prev?.user?.plugins ?? [], next.user.plugins, p => p.version + '\u0000' + p.origin + '\u0000' + (p.bundles ?? []).join(',') + '\u0000' + (p.shelf ? '1' : '0')),
    extensions: sectionChanges(prev?.user?.extensions ?? [], next.user.extensions),
    user: sectionChanges(userIds(prev), userIds(next)),
    projects: withUpdates(projList(prev), projList(next), p => (p.extras ?? 0) + '\u0000' + (p.files ?? 0)),
    bundles: sectionChanges((prev?.bundles ?? []).map(b => b.name), next.bundles.map(b => b.name)),
  };
  return changes;
}

/**
 * @param {DashDb} db
 * @returns {StateDef}
 */
function loadState(db) {
  const row = /** @type {{ value: string } | undefined} */ (db.prepare('SELECT value FROM state WHERE id = 1').get());
  return row ? /** @type {StateDef} */ (JSON.parse(row.value)) : /** @type {StateDef} */ (/** @type {unknown} */ ({ source: null, inventory: null, previous: null, changes: null }));
}

// Resolve a source string to { dir, temp, source }. Throws Error with a client-safe message on failure.
// kind: 'repo' clones, 'path' reads a local directory, absent prefers a local directory.
/**
 * @param {string} spec
 * @param {string | undefined} kind
 * @param {string | undefined} token
 * @param {boolean} keyed whether the op that resolves this spec carries the API key or a
 * login session. A spec git resolves locally reads this machine's filesystem like a path
 * import, so an unkeyed op must not clone one: the request-time gate's verdict can be
 * stale by the time the queued op runs, because a directory planted in the server cwd
 * flips it (ALAT-408).
 * @returns {ResolvedSource}
 */
function resolveSource(spec, kind, token, keyed) {
  const asGiven = existsSync(spec);
  if (kind !== 'repo' && (asGiven || existsSync(resolve(repoRoot, spec)))) {
    const dir = resolve(asGiven ? spec : resolve(repoRoot, spec));
    // a path-kind source stores no host; the cast documents the repo-source shape
    return { dir, temp: false, source: /** @type {SourceMeta} */ ({ kind: 'path', spec, name: dir, ref: '', importedSha: '', commitLabel: '' }) };
  }
  if (kind === 'path') {
    throw Object.assign(new Error(`no local data repo at ${spec}`), { status: 400 });
  }
  // One classification shared with the /api/import key gate (repoSpecKind): 'local'
  // clones this machine's filesystem, 'remote' fetches over https or ssh, null refuses
  // the form. The import, the dashboard writes' re-import and the boot import all
  // resolve here, so every repo-kind source passes the same verdict the gate applied.
  const verdict = repoSpecKind(spec);
  if (verdict === 'local') {
    // The gate passed this op on a remote verdict; the verdict re-read here is the op's
    // own. A 'local' one on an unkeyed op is the planted-directory race: refuse before
    // any clone, like the path imports the gate never passes unkeyed.
    if (!keyed) throw Object.assign(new Error('a repo spec that git resolves on this machine needs the API key or a login session'), { status: 401 });
    if (isFileSpec(spec)) {
      // A file: URL clone has no owner/name form and no ref form: the URL is the target.
      return cloneRepo(spec, { name: spec, ref: '', host: '' }, token);
    }
    const parsed = parseDataSpec(spec);
    // The 'local' verdict proves existsSync(spec) or existsSync(parsed.name), so parsed
    // cannot be null; keep the refusal for drift between the two reads.
    if (!parsed) throw Object.assign(new Error(`no data repo at ${spec}; pass a local path or owner/name[@ref]`), { status: 400 });
    return cloneRepo(spec, parsed, token);
  }
  if (verdict === 'remote') {
    const parsed = parseDataSpec(spec);
    if (!parsed) throw Object.assign(new Error(`no data repo at ${spec}; pass a local path or owner/name[@ref]`), { status: 400 });
    return cloneRepo(spec, parsed, token);
  }
  throw Object.assign(new Error(`no data repo at ${spec}; pass a local path or owner/name[@ref]`), { status: 400 });
}

// A local dir of that name wins over the GitHub URL (cloneRepo, remoteHead and pushes
// agree); a file: URL is itself, because git resolves it on this machine.
/** @param {string} name @param {string} [host] @returns {string} */
const remoteUrl = (name, host = '') => {
  if (existsSync(name) || isFileSpec(name)) return name;
  return `${GH_BASE ?? `https://${host || githubHost().host}`}/${name}`;
};

// Hard deadline for every server git spawn (server-git-network-children-no-deadline): a
// stalled remote, proxy or transfer must not freeze the event loop, a route or the boot.
// serverGitEnv's GIT_HTTP_LOW_SPEED_* aborts a silent https transfer at 15 s; this cap
// bounds the whole call, so a slow-dribble transfer or a non-http stall ends too.
const GIT_NET_TIMEOUT_MS = 15000;

// Local git children (add, commit with the repo's own hooks, config, rev-parse) get a
// much larger deadline with SIGTERM instead of SIGKILL: a hook-heavy commit may run for
// minutes, and SIGTERM lets git run its own lockfile cleanup first, so a deadline kill
// cannot strand .git/index.lock in the operator's work tree (SIGKILL strands it, and
// every later git call there fails on the stale lock). The deadline kill reaches the
// whole process group (spawnGitGroup) and stays a limit for the whole call: the SIGKILL
// escalation is armed at spawn, a survivor that holds git's pipes cannot starve 'close'
// past the last kill plus one reap grace, and a pre-commit hook that is still staging a
// file dies before the response instead of recreating a lock after git's own cleanup
// (ALAT-346). A push in the operator's own work tree (the path source) takes this
// deadline too: that tree's pre-push hook runs there, and the 15 s SIGKILL cap below
// would kill a hook that needs longer and fail every edit push on a test-suite hook.
// The network set (clone, ls-remote, fetch, and the repo-source push in the server's
// temp clone) keeps the cap: a stalled remote must not hold a route, and a SIGKILL
// there strands only the temp clone that the failure path deletes. The override keeps
// the SIGTERM path testable without a real long hook (ALATE_TEST_GIT_LOCAL_TIMEOUT_MS
// form).
const GIT_LOCAL_TIMEOUT_MS = 120000;
/** @returns {number} */
const gitLocalTimeoutMs = () => { const n = Number(process.env.ALATE_TEST_GIT_LOCAL_TIMEOUT_MS); return n > 0 ? n : GIT_LOCAL_TIMEOUT_MS; };
// The local deadline object: SIGTERM first, so git runs its own lockfile cleanup on a
// deadline kill instead of stranding locks in the operator's work tree.
/** @returns {{ timeout: number, killSignal: NodeJS.Signals }} */
const gitLocalDeadline = () => ({ timeout: gitLocalTimeoutMs(), killSignal: 'SIGTERM' });

// The git subcommand of runGit-style args: identity pins (-c k=v) may precede it.
/** @param {string[]} args @returns {string} */
const gitSubcommand = args => {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-c') { i++; continue; }
    return args[i];
  }
  return '';
};

// Deadline and signal of a git spawn: the network subcommands keep the short
// SIGKILL cap, every local subcommand gets the longer SIGTERM deadline. The one
// override lives at its call site: the path-source push (editPathSource) passes the
// local deadline because it runs the operator's pre-push hook in the operator's own
// work tree; the repo-source push (editRepoSource, the server's temp clone) keeps the
// cap — no operator hook runs in a fresh clone.
/** @param {string[]} args @returns {{ timeout: number, killSignal: NodeJS.Signals }} */
const gitSpawnDeadline = args => (['clone', 'ls-remote', 'fetch', 'push'].includes(gitSubcommand(args))
  ? { timeout: GIT_NET_TIMEOUT_MS, killSignal: 'SIGKILL' }
  : gitLocalDeadline());

// Host of a git URL; '' for a local path (gitAuthEnv attaches no auth there either way).
/** @param {string} url @returns {string} */
const urlHost = url => { try { return new URL(url).host; } catch { return ''; } };

// Clone a GitHub repo into a fresh temp dir; temp: true so importSource cleans it up.
/**
 * @param {string} spec
 * @param {DataSpec} parsed
 * @param {string | undefined} token
 * @returns {ResolvedSource}
 */
function cloneRepo(spec, parsed, token) {
  // A file: URL spec carries no host: the URL is the clone target, and an invalid
  // ambient ALATE_GITHUB_HOST must not refuse it.
  let host = '';
  if (!isFileSpec(spec)) {
    try {
      host = dataHost(parsed, process.env);
    } catch (err) {
      throw Object.assign(new Error(/** @type {Error} */ (err).message), { status: 400 });
    }
  }
  const url = remoteUrl(parsed.name, host);
  const active = token ?? process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN;
  const dir = mkdtempSync(join(tmpdir(), 'alate-dashboard-'));
  const { args: gitArgs, env } = cloneCommand(url, parsed.ref, gitTokenFor(active, url, undefined, parsed.name), dir, repoGitBase());
  const git = spawnSync('git', gitArgs, { env, stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8', ...gitSpawnDeadline(gitArgs) });
  if (git.status !== 0) {
    rmSync(dir, { recursive: true, force: true }); // our own fresh temp dir only
    const stderr = redactSecrets(git.stderr ?? '', active).trim();
    throw Object.assign(new Error(`git clone failed for ${parsed.name}${parsed.ref ? `@${parsed.ref}` : ''}${stderr ? `: ${stderr}` : ''}`), { status: 400 });
  }
  // HEAD sha at clone time: the baseline the periodic remote check compares against.
  const head = spawnSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { env: serverGitEnv(), stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', ...gitSpawnDeadline(['rev-parse', 'HEAD']) });
  if (head.status !== 0) {
    rmSync(dir, { recursive: true, force: true });
    throw new Error(`cannot read cloned HEAD for ${parsed.name}`);
  }
  const importedSha = head.stdout.trim();
  // The verdict the import gate and the key gates classify with (repoSpecKind, ALAT-408):
  // a clone target git resolves on this machine is 'local', everything parsed here
  // fetches over https or ssh. Stored with the source, so the periodic re-import keeps
  // the classification after the request that imported it is gone.
  const specKind = existsSync(parsed.name) || isFileSpec(parsed.name) ? 'local' : 'remote';
  return { dir, temp: true, source: { kind: 'repo', spec, name: parsed.name, host, ref: parsed.ref, importedSha, commitLabel: '', specKind } };
}

// ---- Imported-commit label (specs/imported-commit-describe.md) ----

// The source host's REST base. The test override fakes the network for every GitHub
// client (lib/updates.mjs reads the same variable). An unparseable host yields '' so no
// request is built and the count falls back to the short sha.
/** @param {string} host @returns {string} */
function countApiBase(host) {
  if (process.env.ALATE_TEST_GITHUB_API_BASE) return process.env.ALATE_TEST_GITHUB_API_BASE;
  try {
    const parsed = parseGithubHost(host);
    return 'apiBase' in parsed ? parsed.apiBase : '';
  } catch {
    return '';
  }
}

// The stored key rides only to the host it belongs to: the configured
// ALATE_GITHUB_HOST, the same rule gitAuthEnv applies to repo-source git. tokenHost is
// a withhold flag only: a foreign-host import records it (noteTokenHost in server.ts)
// because the token is then presumed to belong to that foreign host, so it must not
// ride anywhere — never to a spec-named foreign host's API, and not to github.com
// either. An invalid ambient host sends nothing.
/** @type {string | null} */
let countTokenHost = null;
// A guard setter never takes undefined: a missing value silently disables the guard
// (refuseProtectedSecret would skip its key check) instead of clearing it. An op that
// carries no value is a caller bug, so the setter throws; null stays the disable value.
/** @param {string} name @param {unknown} value @returns {void} */
function refuseUndefinedGuard(name, value) {
  if (value === undefined) throw new TypeError(`${name}: undefined fails open; pass the guard value or null`);
}
/** @param {string | null} host @returns {void} */
function setCountTokenHost(host) {
  refuseUndefinedGuard('setCountTokenHost', host);
  countTokenHost = typeof host === 'string' && host !== '' ? host : null;
}

// The one repo the stored token serves, as 'host/name' (ALAT-331): the repo the
// operator configured (server.ts config.tokenRepo), never the repo a key-free import
// stored. null: no configured repo, so the token stays home. undefined: never set, a
// direct importSource caller (the unit checks), which keeps the ride-by-default; the
// server sets it on every worker op (lib/server-worker.mjs applyGuards) and at boot.
/** @type {string | null | undefined} */
let tokenRepo;
// True for one of the operator's own imports: the token rides to its target, which the
// server then stores as the configured repo.
let tokenApproving = false;
/** @param {string | null} repo @param {boolean} [approving=false] @returns {void} */
function setTokenRepo(repo, approving = false) {
  refuseUndefinedGuard('setTokenRepo', repo);
  tokenRepo = repo;
  tokenApproving = approving;
}
/** @param {string | undefined} token @param {string} host @param {string | null} [recorded=null] @param {string | null} [repo=null] @returns {string | undefined} */
function countTokenFor(token, host, recorded = null, repo = null) {
  if (!token) return undefined;
  let ambient;
  try {
    ambient = githubHost().host;
  } catch {
    return undefined;
  }
  if (host !== ambient) return undefined;
  if (recorded !== null && recorded !== ambient) return undefined;
  // Only the configured repo (ALAT-331): the token can read private repos, so no other
  // repo on the same host may be cloned, counted, checked or pushed with it.
  if (tokenRepo !== undefined && !tokenApproving && `${host}/${repo}` !== tokenRepo) return undefined;
  return token;
}
/** @param {string | undefined} token @param {string} host @param {string | null} [repo=null] @returns {string | undefined} */
const countToken = (token, host, repo = null) => countTokenFor(token, host, countTokenHost, repo);

// The token a git child may carry, after the same rule the REST calls apply: the key
// rides only to the ambient host and to the configured repo (repo is the child's target
// name), and a tokenHost recorded for another host withholds it everywhere — the import
// clone, the tick's ls-remote and the editor push included.
/** @param {string | undefined} token @param {string} url @param {string | null} [recorded] @param {string | null} [repo=null] @returns {string | undefined} */
const gitTokenFor = (token, url, recorded, repo = null) => countTokenFor(token, urlHost(url), recorded ?? countTokenHost, repo);

// Every upstream GET carries an AbortSignal.timeout cap, mirroring lib/updates.mjs: the
// default 15 s keeps a stalled API from holding the import op for minutes, and tests
// shorten the cap through the same variable.
/** @param {string} url @param {string | undefined} token @returns {Promise<{ body: any, link: string }>} */
async function countJson(url, token) {
  /** @type {{ signal: AbortSignal, headers?: Record<string, string> }} */
  const opts = { signal: AbortSignal.timeout(Number(process.env.ALATE_TEST_FETCH_TIMEOUT_MS) > 0 ? Number(process.env.ALATE_TEST_FETCH_TIMEOUT_MS) : 15000) };
  if (token) opts.headers = { Authorization: `Bearer ${token}` };
  const res = await fetch(url, opts);
  if (!res.ok) throw new Error(`GET ${url} failed: HTTP ${res.status}`);
  return { body: await res.json(), link: res.headers.get('link') ?? '' };
}

/** @param {string} sha @returns {string} */
const shortSha = sha => (/^[0-9a-f]{40}$/.test(sha) ? sha.slice(0, 7) : '');

// Label for a repo source: `<count>-<hash>` where count is the number of commits
// reachable from the imported commit. The clone is shallow (no history to count), so the
// count comes from the source host's REST API in one request: the commits list with
// per_page=1 names the last page in its link header, and that page number is the exact
// count; a response without a link header is a single page, so the count is the item
// count. Any lookup failure stores the short hash alone and only logs: the import
// itself never fails on the label.
/**
 * @param {{ name: string, host: string, importedSha: string }} src
 * @param {string | undefined} token
 * @returns {Promise<string>}
 */
async function repoCommitLabel(src, token) {
  const short = shortSha(src.importedSha);
  if (!short) return '';
  const base = countApiBase(src.host);
  if (!base) return short;
  try {
    const { body, link } = await countJson(`${base}/repos/${src.name}/commits?sha=${src.importedSha}&per_page=1`, countToken(token, src.host, src.name));
    const last = link.split(',').find(p => /rel="last"/.test(p));
    const m = last ? /[?&]page=(\d+)/.exec(last) : null;
    if (m) return `${Number(m[1])}-${short}`;
    if (Array.isArray(body) && body.length === 1) return `1-${short}`;
    throw new Error(`no count in the commits response for ${src.name}`);
  } catch (err) {
    console.error(`commit count lookup failed: ${String(/** @type {Error} */ (err).message ?? err)}`);
    return short;
  }
}

// Label for a path source: `git rev-list --count HEAD` with the checkout's short hash,
// '' when the folder is not a git work tree or has no commits. runGit adds
// safe.directory for the operator-configured source dir, so a work tree another user
// owns (the compose /data bind mount) counts like it does for /health's git flag.
/** @param {string} dir @returns {Promise<string>} */
async function pathCommitLabel(dir) {
  const count = await runGit(dir, ['rev-list', '--count', 'HEAD']);
  const short = await runGit(dir, ['rev-parse', '--short', 'HEAD']);
  return count.status === 0 && short.status === 0 && /^\d+$/.test(count.stdout.trim()) ? `${count.stdout.trim()}-${short.stdout.trim()}` : '';
}

// Commits the remote is ahead of the imported commit: the compare endpoint's ahead_by
// of `<base>...<head>`, null when either sha is missing or the lookup fails (client-safe).
/**
 * @param {string} name
 * @param {string} base
 * @param {string} head
 * @param {string | undefined} token
 * @param {string} host
 * @param {string | null} [tokenHost=null]
 * @returns {Promise<number | null>}
 */
export async function remoteAhead(name, base, head, token, host, tokenHost = null) {
  const tok = countTokenFor(token, host, tokenHost, name);
  const api = countApiBase(host);
  if (!shortSha(base) || !shortSha(head) || base === head || !api) return null;
  try {
    const { body } = await countJson(`${api}/repos/${name}/compare/${base}...${head}`, tok);
    return body && Number.isInteger(body.ahead_by) ? body.ahead_by : null;
  } catch (err) {
    console.error(`behind lookup failed: ${String(/** @type {Error} */ (err).message ?? err)}`);
    return null;
  }
}

// Server-owned directories a path import must never read into the snapshot: the config
// directory holds server-config.json with the provision key and the stored token, and by
// default the snapshot database sits beside it. The server sets them per op; this module
// runs in the worker thread, which holds its own copy, and one worker runs one op at a
// time, so the per-op set cannot race.
/** @type {string[] | null} */
let protectedImportDirs = null;
/** @param {string[] | null} dirs @returns {void} */
function setProtectedImportDirs(dirs) {
  refuseUndefinedGuard('setProtectedImportDirs', dirs);
  protectedImportDirs = dirs;
}

// The server's own config and database files ride the op like the directories: a hard
// link to either inside a source directory carries no link of its own, so the walk's
// realpath containment passes (the link's own path sits inside the source) and the read
// would store the linked bytes. The walk reads each identity (dev+ino) from disk right
// before the walk, never cached from boot, because saveConfig renames a fresh config
// over the old file on every save. The set names the -wal and -shm sidecars of the
// database too: they hold database pages, and a link to one would store them. Identity
// alone cannot close every shape: a link planted before a save keeps the old inode,
// which the set no longer names, and its bytes still show the config that inode held.
// The secret match below refuses those bytes, and a copy or a rename of the config
// with them. The walk refuses no file for its link count alone: a multi-link source
// file can be ordinary content (a tree copied with `cp -al`).
/** @type {string[] | null} */
let protectedImportFiles = null;
/** @param {string[] | null} files @returns {void} */
function setProtectedImportFiles(files) {
  refuseUndefinedGuard('setProtectedImportFiles', files);
  protectedImportFiles = files;
}

// The server's own API key rides the op like the files do; the shared
// refuseProtectedSecret rule above applies it. The stored GitHub token rides every op
// already as token, and the rule matches it too: bytes captured before a key rotation
// hold the previous key, which no needle names any more, while the token stays live.
// null disables the key check.
/** @type {string | null} */
let protectedImportSecret = null;
/** @param {string | null} secret @returns {void} */
function setProtectedImportSecret(secret) {
  refuseUndefinedGuard('setProtectedImportSecret', secret);
  protectedImportSecret = secret;
}

// Minimum length of a value the secret match takes for a real credential: below it the
// byte match fires on ordinary prose (GH_TOKEN=dummy matches "a dummy file"), so a
// shorter value never refuses a source. The README names the floor.
const MIN_SECRET_LENGTH = 20;
/**
 * The one secret rule the import walk and the write path share: refuse when the bytes
 * hold the server's API key or its stored token, and only when the value is long
 * enough to be a real credential (MIN_SECRET_LENGTH). rel names the file in the
 * message; the message never carries the secret itself.
 * @param {string} rel @param {Buffer} content @param {string | undefined} token @returns {void}
 */
function refuseProtectedSecret(rel, content, token) {
  const secret = protectedImportSecret;
  if ((!!secret && secret.length >= MIN_SECRET_LENGTH && content.includes(secret)) ||
      (!!token && token.length >= MIN_SECRET_LENGTH && content.includes(token))) {
    throw Object.assign(new Error(`refusing a source file that contains the server's own API key or token: ${rel}`), { status: 403 });
  }
}

// The contains test for the walk's per-entry escape check: relative(), not a
// `walkRoot + sep` prefix compare. A prefix compare cannot match a walk root at the
// filesystem root ('/' + sep is '//' and no real path starts with '//'), while
// relative() reads the child's position under the fixed approved root: an escape
// carries '..', and a Windows cross-drive child carries an absolute path.
/** @param {string} parent @param {string} child @returns {boolean} */
function insideRoot(parent, child) {
  const rel = relative(parent, child);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

// resolvedIn: an already-resolved { dir, temp, source } to import directly (the editor's
// clone), so a write never clones twice. Absent: resolveSource resolves spec as usual.
// keyed rides to resolveSource: only an op that carries the key or a login session may
// clone a spec git resolves locally (ALAT-408).
/**
 * @param {StateDef} state
 * @param {string} spec
 * @param {string | undefined} kind
 * @param {string | undefined} token
 * @param {DashDb} db
 * @param {ResolvedSource | null} [resolvedIn=null]
 * @param {boolean} [keyed=false]
 * @returns {Promise<StateDef>}
 */
async function importSource(state, spec, kind, token, db, resolvedIn = null, keyed = false) {
  const resolved = resolvedIn ?? resolveSource(spec, kind, token, keyed);
  // Containment runs here in the worker on the resolved dir, not at the request route:
  // resolveSource also accepts a spec that exists only under the checkout dir
  // (resolve(repoRoot, spec)), while a request-side realpath would resolve the raw spec
  // against the process cwd, and a request-time check races every queued import ahead of
  // this one — a source swapped for a symlink to a protected directory while the worker
  // is busy would be walked unchecked. walkRoot names the exact tree every read below
  // uses, so the walked bytes are the checked bytes. A protected directory that is not
  // on disk has nothing stored to leak yet, and a source under one stays importable: its
  // walk cannot reach the protected files (ALAT-319 review).
  const walkRoot = realpathSync(resolved.dir);
  if (protectedImportDirs !== null) {
    // Identity, not spelling: realpathSync keeps the input's case and rewrites only
    // symlink components, so on a case-insensitive filesystem a case variant or an
    // 8.3 short name of a protected directory passes every string compare. statSync
    // resolves every path component, and dev+ino names the directory itself. Each
    // protected directory climbs its own ancestors: a walk root that is the directory
    // or holds it (a parent, the filesystem root) refuses, and a directory that is not
    // on disk stays a skip with nothing stored to leak yet (ALAT-319 review).
    /** @type {[number, number] | null} */
    let rootId = null;
    try {
      const st = statSync(walkRoot);
      rootId = [st.dev, st.ino];
    } catch { /* a vanished walk root fails the walk below */ }
    if (rootId !== null) {
      for (const dir of protectedImportDirs) {
        // Resolve before the climb: the raw dir can sit relative to the server's cwd or
        // reach the config directory through a symlink, and neither spelling's lexical
        // ancestors are the directory's real ancestors. A dir that does not resolve is
        // the skip (ALAT-319 review): nothing stored can leak through it.
        let cur;
        try { cur = realpathSync(dir); } catch { continue; }
        for (;;) {
          let matched = false;
          try {
            const st = statSync(cur);
            matched = st.dev === rootId[0] && st.ino === rootId[1];
          } catch { break; }
          if (matched) {
            throw Object.assign(new Error('refusing a path import over the server config or database directory'), { status: 403 });
          }
          const parent = dirname(cur);
          if (parent === cur) break;
          cur = parent;
        }
      }
    }
  }
  // Identity of the protected files, read now: saveConfig replaces the config inode on
  // every save, so an identity cached at boot would miss the current file. A missing
  // file matches nothing.
  /** @type {[number, number][] | null} */
  const protectedFileIds = protectedImportFiles === null ? null : protectedImportFiles.flatMap(file => {
    try {
      const st = statSync(file);
      return /** @type {[number, number][]} */ ([[st.dev, st.ino]]);
    } catch { return []; }
  });
  // resolved.dir stays the resolved (possibly symlinked) source path: the inventory's
  // live project root derives from its dirname, and a symlinked last component must keep
  // the link's parent, not the target's parent. walkRoot is only the checked and walked
  // tree (ALAT-319 review).
  // A repo clone is shallow (no history to count), so its label reads the source host's
  // API; a path source counts its own checkout. Both store the display string next to
  // importedSha.
  resolved.source.commitLabel = resolved.source.kind === 'repo'
    ? await repoCommitLabel(resolved.source, token)
    : await pathCommitLabel(resolved.dir);
  try {
    const inventory = scanInventory(resolved.dir, resolved.temp ? null : dirname(resolved.dir));
    const previous = state.inventory;
    const changes = previous ? computeChanges(previous, inventory) : null;
    const next = { source: { ...resolved.source, importedAt: new Date().toISOString() }, inventory, previous, changes };
    // One transaction keeps the previous snapshot intact if any source read fails.
    // The snapshot the server provisions from has no .git, so the import records the
    // source's git-index exec list here (specs/canonical-form.md): the provision hands
    // the list to the scripts (ALATE_EXEC_PATHS). The read goes through runGit, so the
    // scoped safe.directory trust for the operator-configured source applies — a
    // foreign-owned repo records its list, an untrusted, untracked, or index-less one
    // records nothing, and the provision then never changes an existing file's mode.
    // serverGitEnv applies, like every other git child of the server.
    const lsExec = await runGit(resolved.dir, ['ls-files', '--stage', '-z']);
    const execPaths = lsExec.status === 0 ? parseIndexExec(lsExec.stdout) : null;
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec('DELETE FROM files');
      db.exec('DELETE FROM exec_index');
      if (execPaths) db.prepare('INSERT INTO exec_index (id, paths) VALUES (1, ?)').run(JSON.stringify([...execPaths].sort()));
      const insert = db.prepare('INSERT INTO files (path, content) VALUES (?, ?)');
      /** @param {string} dir @param {string} [sub] */
      const walk = (dir, sub = '') => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const rel = sub ? `${sub}/${entry.name}` : entry.name;
          // Only the exact .git name skips. Every repo clone carries one, and the skip
          // keeps its hooks and config out of the stored snapshot. Every other segment
          // that isGitSegment matches is an alias form ('.GIT', '.git.', '.git ',
          // 'git~<n>'): an alias of .git on NTFS or a case-insensitive volume, ordinary
          // content elsewhere. safeRelPath refuses the same set for writes. The walk
          // refuses it with the path named (ALAT-410): a silent skip would drop ordinary
          // files from the snapshot and the provision without a note. On Windows,
          // readdirSync returns long names, so the short name GIT~1 of .git never shows.
          if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === '__pycache__') continue;
          if (isGitSegment(entry.name)) throw Object.assign(new Error(`refusing a .git alias segment: ${rel}`), { status: 400 });
          if (entry.isSymbolicLink() || /[\\:\0]/.test(rel)) throw Object.assign(new Error(`unsafe snapshot path: ${rel}`), { status: 400 });
          const file = join(dir, entry.name);
          // assertSourceInside re-realpaths the root per call, so a top-level symlink
          // swap during the walk would pass it — both realpaths then name the swapped
          // target. walkRoot is the realpath the containment check approved: every
          // stored file must still realpath under that exact tree.
          const fileReal = realpathSync(file);
          if (!insideRoot(walkRoot, fileReal)) throw Object.assign(new Error(`snapshot path escapes the checked source: ${rel}`), { status: 400 });
          if (entry.isDirectory()) walk(file, rel);
          else if (entry.isFile()) {
            // A hard link to the config, the database or a database sidecar realpaths to
            // its own path inside walkRoot, so the containment check above passes for it.
            // Identity catches a link planted after the last save; saveConfig renames a
            // fresh config over the old file on every save, so a link planted before a
            // save keeps an inode this set no longer names — the planted link still shows
            // the bytes that inode holds, and the secret check below refuses them. The
            // walk refuses no file for its link count alone: a multi-link source file can
            // be ordinary content (see protectedImportFiles).
            const st = statSync(file);
            if (protectedFileIds !== null && protectedFileIds.some(([dev, ino]) => st.dev === dev && st.ino === ino)) {
              throw Object.assign(new Error(`refusing a source file that is the server config or database file: ${rel}`), { status: 403 });
            }
            const content = readFileSync(file);
            refuseProtectedSecret(rel, content, token);
            insert.run(rel, content);
          }
          else throw Object.assign(new Error(`snapshot path is not a regular file: ${rel}`), { status: 400 });
        }
      };
      walk(walkRoot);
      db.prepare('INSERT OR REPLACE INTO state (id, value) VALUES (1, ?)').run(JSON.stringify(next));
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    return next;
  } finally {
    if (resolved.temp) rmSync(resolved.dir, { recursive: true, force: true });
  }
}

// Existing installers read a directory. It contains only the stored database bytes.
/**
 * @param {DashDb} db
 * @returns {{ dir: string, temp: boolean }}
 */
function snapshotData(db) {
  const dir = mkdtempSync(join(tmpdir(), 'alate-snapshot-'));
  try {
    for (const { path, content } of /** @type {Iterable<{ path: string, content: Buffer }>} */ (db.prepare('SELECT path, content FROM files').iterate())) {
      if (/[\\:\0]/.test(path) || path.split('/').some(p => !p || p === '.' || p === '..')) throw new Error(`unsafe snapshot path: ${path}`);
      const dest = join(dir, path);
      checkDestination(dir, dest);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, content);
    }
    return { dir, temp: true };
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

// ---- File editor: verify a base hash, write or delete in a source tree, commit and push. ----

/** @param {Buffer} b @returns {string} */
const sha256 = b => createHash('sha256').update(b).digest('hex');
/** @param {number} status @param {string} message @returns {never} */
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };

// Editor paths are relative '/'-separated snapshot paths. Reject everything the snapshot
// itself rejects (backslash, colon, NUL) plus traversal and every segment that reaches a
// .git directory: the plain name, and the NTFS alias forms isGitSegment names ('.git.',
// '.git ', 'GIT~1'), so a Windows write cannot land in the source tree's .git/config.
/** @param {unknown} path @returns {string} */
function safeRelPath(path) {
  const shown = typeof path === 'string' ? path.slice(0, 100) : '';
  if (typeof path !== 'string' || path === '' || /[\\:\0]/.test(path) || path.startsWith('/')) fail(400, `unsafe file path: ${shown}`);
  const rel = /** @type {string} */ (path);
  if (rel.split('/').some(s => !s || s === '.' || s === '..' || isGitSegment(s))) fail(400, `unsafe file path: ${shown}`);
  return rel;
}

// One stored snapshot file for the editor: null when absent. binary when the bytes are not
// valid UTF-8 or hold NUL, so content is then null; hash covers the stored bytes.
/**
 * @param {DashDb} db
 * @param {string} rel
 * @returns {StoredFile | null}
 */
function readStoredFile(db, rel) {
  safeRelPath(rel);
  const row = /** @type {{ content: Buffer } | undefined} */ (db.prepare('SELECT content FROM files WHERE path = ?').get(rel));
  if (!row) return null;
  const bytes = Buffer.from(row.content);
  let text = null;
  try { text = bytes.includes(0) ? null : new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { /* invalid UTF-8 */ }
  return { path: rel, bytes: bytes.length, binary: text === null, content: text, hash: sha256(bytes) };
}

/** @param {DashDb} db @returns {Array<{ path: string, bytes: number }>} */
function listStoredFiles(db) {
  return /** @type {Array<{ path: string, bytes: number }>} */ (db.prepare('SELECT path, LENGTH(content) AS bytes FROM files ORDER BY path').all());
}

// Commit message: default per action; a caller message is one line of at most 500 characters.
/** @param {unknown} raw @param {string} rel @param {boolean} adding @param {boolean} del */
function editMessage(raw, rel, adding, del) {
  const fallback = `alate: ${del ? 'delete' : adding ? 'add' : 'edit'} ${rel}`;
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (typeof raw !== 'string') fail(400, 'invalid message');
  const line = /** @type {string} */ (raw).replaceAll(/\r\n?|\n/g, ' ').trim() || fallback;
  if (line.length > 500) fail(400, 'message must be 500 characters or fewer');
  return line;
}

// Verify base against the tree's file bytes, then write or delete there. bytes null = delete.
// base null = create, the file must not exist; otherwise the sha256 hex the editor loaded.
/**
 * @param {string} dir
 * @param {string} rel
 * @param {string | null} base
 * @param {Buffer | null} bytes
 */
function applyToTree(dir, rel, base, bytes) {
  const file = join(dir, ...rel.split('/'));
  const current = existsSync(file) && statSync(file).isFile() ? readFileSync(file) : null;
  if (bytes === null) {
    if (current === null) fail(404, `${rel} not found`);
    if (sha256(/** @type {Buffer} */ (current)) !== base) fail(409, `${rel} changed since it was loaded; reload it and retry`);
    try { assertSourceInside(dir, file); checkDestination(dir, file); } catch (err) { fail(400, /** @type {Error} */ (err).message); }
    rmSync(file, { force: true });
    // git tracks no folders: drop the ones the delete emptied, so the inventory loses the skill dir too.
    for (let d = dirname(file); d !== dir && d.startsWith(dir) && readdirSync(d).length === 0; d = dirname(d)) rmSync(d, { recursive: true });
  } else {
    if (base === null) { if (current !== null) fail(409, `${rel} changed since it was loaded; reload it and retry`); }
    else if (current === null || sha256(current) !== base) fail(409, `${rel} changed since it was loaded; reload it and retry`);
    try { checkDestination(dir, file); } catch (err) { fail(400, /** @type {Error} */ (err).message); }
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, bytes);
  }
}

// The one directory whose git children may cross a uid boundary: the operator-configured
// path source, marked once at startup (server.ts passes the --data flag, or a config or
// database path that no request stored). Dashboard requests can switch the source at
// runtime (POST /config, POST /api/import), so a runtime-chosen directory never gains
// this trust, not even after a restart: git keeps refusing a foreign-owned repo there,
// and its hooks can never run with the server's privileges. To move the trust, the
// operator restarts the server with --data or a hand-edited config. The worker thread
// receives the directory with each edit op (one worker, one op at a time, so no call can race it).
/** @type {string | null} */
let trustedSourceDir = null;
/** @param {string | null} dir @returns {void} */
function setTrustedPathSource(dir) {
  refuseUndefinedGuard('setTrustedPathSource', dir);
  try { trustedSourceDir = dir === null ? null : realpathSync(dir); } catch { trustedSourceDir = null; }
}
/** @returns {string | null} */
function getTrustedPathSource() {
  return trustedSourceDir;
}
// The resolved trusted dir when dir is the operator-configured source folder (a path
// source): the one tree whose hooks and repo config the server deliberately runs. A
// missing dir is git's own error, so the check reports null instead of throwing.
/** @param {string} dir @returns {string | null} */
const trustedPathDirFor = dir => {
  try { return trustedSourceDir !== null && realpathSync(dir) === trustedSourceDir ? trustedSourceDir : null; } catch { return null; }
};

// git in dir; env carries auth through per-process config, never argv or URL. A
// foreign-owned work tree needs safe.directory for git to run in it at all, and git
// reads that setting only from system, global or command-line config — the -c argument
// is the only supported channel, and GIT_CONFIG_* env stays out because it can carry
// helpers. The trust is scoped to the operator-configured source directory: for any
// other directory the ownership check stays on, so a foreign-owned repo that a
// dashboard request names at runtime keeps failing every git call, and its hooks and
// repo config never execute. Resolved, because git compares the entry against the
// resolved path. For the server's own temp clones the argument never applies: they are
// server-owned, so their ownership check already passes. The spawn deadline defaults to
// gitSpawnDeadline(args); the path-source push overrides it at its call site (the
// operator's pre-push hook runs there and needs the local SIGTERM deadline).
// spawnSync's default output cap: an overflowing runGit child dies the way spawnSync
// kills an overflow (with the deadline's signal), so the exec-index read of a huge repo
// keeps yielding no list instead of growing without bound.
const GIT_MAX_BUFFER = 1024 * 1024;
// Grace between the deadline SIGTERM and the SIGKILL escalation armed beside it: git and
// its children run their own lockfile cleanup on SIGTERM, and a hook that traps the
// signal (its children inherit the ignore) dies at the escalation instead.
const GROUP_TERM_GRACE_MS = 1000;
// Reap grace after the last kill: the result resolves at last kill plus this grace even
// when a survivor still holds the pipes, and the post-resolution group wait gets the
// same budget.
const GROUP_KILL_GRACE_MS = 1000;
const GROUP_GONE_POLL_MS = 25;

// True while any process of the group still exists: kill(-pgid, 0) is the probe, ESRCH
// means the group is gone, EPERM means it exists but is not ours to signal. Windows has
// no negative-pid kill, so the group wait is skipped there and killGitGroup falls back
// to the child-only kill (the spawnSync behavior).
/** @param {number} pgid @returns {boolean} */
function groupAlive(pgid) {
  if (process.platform === 'win32') return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return /** @type {{ code?: string }} */ (err).code !== 'ESRCH';
  }
}

/** @param {number} pgid @param {number} budgetMs @returns {Promise<boolean>} */
async function waitGroupGone(pgid, budgetMs) {
  const end = Date.now() + budgetMs;
  while (groupAlive(pgid)) {
    if (Date.now() >= end) return false;
    await new Promise(resolve => setTimeout(resolve, GROUP_GONE_POLL_MS));
  }
  return true;
}

// Signal the spawned git child and its whole process group: the detached spawn made the
// child its group leader, so the negative pid reaches a hook and the hook's own git
// children too. The child-only kill of a plain spawnSync left a staging pre-commit hook
// alive, and its orphaned `git add` recreated a lock after git's own cleanup (ALAT-346).
// The child.kill fallback covers Windows (no negative-pid kill) and a group that already
// exited (ESRCH).
/** @param {{ pid?: number, kill: (signal?: NodeJS.Signals) => boolean }} child @param {NodeJS.Signals} sig @returns {void} */
function killGitGroup(child, sig) {
  if (process.platform === 'win32') { child.kill(sig); return; }
  try {
    process.kill(-/** @type {number} */ (child.pid), sig);
  } catch {
    child.kill(sig);
  }
}

// spawnSync-shaped git run whose child leads its own process group. Every kill the
// deadline can demand is armed at spawn — the killSignal at the deadline and, for the
// SIGTERM path, the SIGKILL escalation one grace later — never sequenced behind
// 'close': a hook that traps SIGTERM (its children inherit the ignore) or daemonizes out
// of the group holds git's stdio pipes and can starve 'close' past any deadline. The
// result resolves at 'close' or at the last kill plus one reap grace, whichever first,
// after destroying the pipe ends a survivor still holds (spawnSync closes its pipe ends
// at the kill). A killed run then waits, bounded, for the group to exit, so no killable
// group member can recreate .git/index.lock after the call answers (ALAT-346); a member
// that outlives even the SIGKILL (only EPERM) degrades the guarantee instead of hanging
// the call. Detached daemons left the group and are not signalled: only processes the
// platform API proves (ALAT-225).
/**
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} env
 * @param {{ timeout: number, killSignal: NodeJS.Signals }} deadline
 * @returns {Promise<{ status: number | null, signal: NodeJS.Signals | null, stdout: string, stderr: string }>}
 */
async function spawnGitGroup(args, env, deadline) {
  const startedAt = Date.now();
  const child = spawn('git', args, { env, detached: process.platform !== 'win32' });
  let stdout = '';
  let stderr = '';
  let capped = false;
  let killed = false;
  const cap = () => {
    if (capped || stdout.length + stderr.length <= GIT_MAX_BUFFER) return;
    capped = true;
    killed = true;
    killGitGroup(child, deadline.killSignal);
  };
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', chunk => { stdout += chunk; cap(); });
  child.stderr?.on('data', chunk => { stderr += chunk; cap(); });
  const sigterm = deadline.killSignal === 'SIGTERM';
  const lastKill = deadline.timeout + (sigterm ? GROUP_TERM_GRACE_MS : 0);
  /** @type {NodeJS.Timeout[]} */
  const timers = [];
  if (deadline.timeout > 0) {
    timers.push(setTimeout(() => { killed = true; killGitGroup(child, deadline.killSignal); }, deadline.timeout));
    if (sigterm) timers.push(setTimeout(() => { killed = true; killGitGroup(child, 'SIGKILL'); }, lastKill));
  }
  const [code, signal] = await /** @type {Promise<[number | null, NodeJS.Signals | null]>} */ (new Promise(resolve => {
    let settled = false;
    /** @type {number | null} */
    let exitCode = null;
    /** @type {NodeJS.Signals | null} */
    let exitSignal = null;
    /** @param {number | null} c @param {NodeJS.Signals | null} s */
    const done = (c, s) => {
      if (settled) return;
      settled = true;
      resolve([c, s]);
    };
    child.once('exit', (c, s) => { exitCode = c; exitSignal = s; });
    child.once('close', done);
    child.once('error', () => done(null, null));
    if (deadline.timeout > 0) {
      // The deadline bounds the call even when no kill can reach the last pipe holder (a
      // SIGTERM-trapping hook under the child-only kill, a detached daemon): close the
      // pipe ends spawnSync closes at its kill and resolve with the captured exit.
      timers.push(setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        done(exitCode, exitSignal);
      }, lastKill + GROUP_KILL_GRACE_MS));
    }
  }));
  // The armed SIGKILL stays live through this wait: the escalation timer is cleared only
  // after the group has settled, so a member that ignored the SIGTERM dies here.
  if ((killed || signal !== null) && typeof child.pid === 'number' && groupAlive(child.pid)) {
    await waitGroupGone(child.pid, Math.max(0, lastKill + GROUP_KILL_GRACE_MS - (Date.now() - startedAt)));
  }
  for (const t of timers) clearTimeout(t);
  return { status: code, signal, stdout, stderr };
}

/**
 * @param {string} dir @param {string[]} args @param {NodeJS.ProcessEnv} [env] @param {{ timeout: number, killSignal: NodeJS.Signals }} [deadline]
 * @returns {Promise<{ status: number | null, signal: NodeJS.Signals | null, stdout: string, stderr: string }>}
 */
async function runGit(dir, args, env = serverGitEnv(), deadline = gitSpawnDeadline(args)) {
  const trusted = trustedPathDirFor(dir);
  const safe = trusted === null ? [] : ['-c', `safe.directory=${trusted}`];
  return spawnGitGroup(['-C', dir, ...safe, ...args], env, deadline);
}

// Repo-source git (alate's own temp clone, ls-remote, push with the token): the isolated
// server env over https or a local path only (local paths serve the test fixtures).
const repoGitBase = () => ({ ...serverGitEnv(), GIT_ALLOW_PROTOCOL: 'https:file' });

// True when dir sits inside a git work tree — the gate editPathSource uses before it
// commits, and the `git` flag GET /health reports for a path source (specs/source-write-flags.md).
// rev-parse never writes to the folder.
/** @param {string} dir @returns {Promise<boolean>} */
async function isGitWorkTree(dir) {
  return (await runGit(dir, ['rev-parse', '--is-inside-work-tree'])).status === 0;
}

// Read-only write signal for a path source (the `writable` flag GET /health reports).
// accessSync(W_OK) never writes, but it can over-report: some kernels pass W_OK on a
// read-only bind mount, and a root process passes W_OK on any existing folder. So
// `false` is reliable; `true` means the PUT can still fail with a raw fs error.
/** @param {string} dir @returns {boolean} */
function isWritableDir(dir) {
  try { accessSync(dir, constants.W_OK); return true; } catch { return false; }
}

// -c identity only when the tree has none: a commit must always be possible.
/** @param {string} dir @param {NodeJS.ProcessEnv} env @returns {Promise<string[]>} */
async function identArgs(dir, env) {
  const id = await runGit(dir, ['config', 'user.email'], env);
  return id.status !== 0 || !id.stdout.trim() ? ['-c', 'user.name=alate', '-c', 'user.email=alate@localhost'] : [];
}

// Stage every path of the save, commit only those paths (never other staged work),
// return the new sha. A failure is a client-safe 400.
/**
 * @param {string} dir
 * @param {string[]} rels
 * @param {string} message
 * @param {NodeJS.ProcessEnv} env
 * @param {string | undefined} token
 * @returns {Promise<string>}
 */
async function commitEdit(dir, rels, message, env, token) {
  // `:(literal)` makes git match each rel as that one path only: a glob-like rel
  // (safeRelPath allows `*`, `?`, `[`, `]`) cannot pull other files into the add, the
  // commit or the push that follows it. safeRelPath refuses `:`, so the prefix cannot
  // collide with a rel.
  const paths = rels.map(rel => `:(literal)${rel}`);
  const add = await runGit(dir, ['add', '-A', '--', ...paths], env);
  if (add.status !== 0) fail(400, `git add failed: ${redactSecrets(add.stderr.trim(), token)}`);
  // The pathspecs keep a path-kind edit from sweeping the operator's unrelated staged index
  // into this commit and the push that follows it.
  const commit = await runGit(dir, [...await identArgs(dir, env), 'commit', '-m', message, '--', ...paths], env);
  if (commit.status !== 0) fail(400, `git commit failed: ${redactSecrets(commit.stderr.trim(), token)}`);
  const head = await runGit(dir, ['rev-parse', 'HEAD'], env);
  if (head.status !== 0) fail(400, `cannot read the new commit for ${rels[0]}`);
  return head.stdout.trim();
}

// Repo source: fresh clone, verify each op against the clone, commit every path of the
// save once, push HEAD:<branch>, then import the snapshot from that same clone so
// importedSha is the new commit. Temp dir always cleaned.
/**
 * @param {StateDef} state
 * @param {DashDb} db
 * @param {SourceInfo} src
 * @param {EditOp[]} ops
 * @param {string | undefined} token
 * @param {boolean} keyed
 * @returns {Promise<EditResult>}
 */
async function editRepoSource(state, db, src, ops, token, keyed) {
  // The write's clone target comes from remoteUrl, whose existsSync check decides local
  // versus remote: a stored repo spec that resolves locally now edits a local tree. An
  // unkeyed write must not reach one — the request-time gate read the spec before this
  // write queued on the chain, and the name can be planted while the op waits
  // (ALAT-408, the import race one surface of the same class).
  if (!keyed && repoSpecKind(src.spec) === 'local') {
    throw Object.assign(new Error('a repo spec that git resolves on this machine needs the API key or a login session'), { status: 401 });
  }
  const resolved = cloneRepo(src.spec, { name: src.name, ref: src.ref, host: src.host }, token);
  try {
    for (const op of ops) applyToTree(resolved.dir, op.rel, op.base, op.bytes);
    const url = remoteUrl(src.name, src.host);
    const env = gitAuthEnv(url, gitTokenFor(token, url, undefined, src.name), repoGitBase());
    const commit = await commitEdit(resolved.dir, ops.map(op => op.rel), ops[0].message, env, token);
    const branch = src.ref || (await runGit(resolved.dir, ['rev-parse', '--abbrev-ref', 'HEAD'], env)).stdout.trim();
    const push = await runGit(resolved.dir, ['push', 'origin', `HEAD:${branch}`], env);
    if (push.status !== 0) fail(502, `git push failed: ${redactSecrets(push.stderr.trim(), token)}`);
    resolved.source.importedSha = commit;
    const next = await importSource(state, src.spec, src.kind, token, db, resolved, keyed);
    return { commit, pushed: true, warning: undefined, state: next };
  } finally {
    if (existsSync(resolved.dir)) rmSync(resolved.dir, { recursive: true, force: true }); // importSource already removed it on success
  }
}

// Path source: verify each op against disk, write, then commit every path of the save and
// push in the user's own work tree (its own hooks and repo config run untouched, never
// --no-verify). Global and system git
// config stay off (serverGitEnv), so a global credential helper or identity does not apply.
// The disk stays the truth: a failed commit or push still re-imports the snapshot before
// the error is rethrown.
/**
 * @param {StateDef} state
 * @param {DashDb} db
 * @param {SourceInfo} src
 * @param {EditOp[]} ops
 * @param {string | undefined} token
 * @param {boolean} keyed
 * @returns {Promise<EditResult>}
 */
async function editPathSource(state, db, src, ops, token, keyed) {
  const dir = src.name;
  if (!existsSync(dir)) fail(400, `no local data repo at ${src.spec}`);
  let applied = 0;
  try {
    for (const op of ops) { applyToTree(dir, op.rel, op.base, op.bytes); applied++; }
  } catch (err) {
    if (applied > 0) {
      // A later op refused after an earlier one already wrote: the disk changed while
      // the save fails, so the stored snapshot follows the disk before the throw.
      await importSource(state, src.spec, src.kind, token, db, null, keyed);
    }
    throw err;
  }
  let commit = '', pushed = false, warning;
  /** @type {StatusedError | null} */
  let failure = null;
  if (await isGitWorkTree(dir)) {
    try {
      commit = await commitEdit(dir, ops.map(op => op.rel), ops[0].message, serverGitEnv(), token);
      if ((await runGit(dir, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'])).status !== 0) {
        warning = 'no upstream configured; the commit stayed local';
      } else {
        // The push runs this tree's pre-push hook (its own hooks apply untouched), so it
        // takes the local SIGTERM deadline; the temp-clone push keeps the network cap.
        const push = await runGit(dir, ['push'], undefined, gitLocalDeadline());
        if (push.status !== 0) failure = Object.assign(new Error(`git push failed: ${redactSecrets(push.stderr.trim(), token)}`), { status: 502 });
        else pushed = true;
      }
    } catch (err) { failure = /** @type {StatusedError} */ (err); }
  }
  const next = await importSource(state, src.spec, src.kind, token, db, null, keyed);
  if (failure) {
    // The disk write and the snapshot re-import both happened, so the stored
    // snapshot changed even though the edit fails: fileEdit re-runs the update
    // check on this flag. Repo-source failures throw before their import and
    // stay unflagged.
    failure.snapshotChanged = true;
    throw failure;
  }
  return { commit, pushed, warning, state: next };
}

// One editor operation end to end. edit: { path, base, content?, message?, delete }.
// Throws Error with a client-safe .status and a token-free message.
/**
 * @param {StateDef} state
 * @param {DashDb} db
 * @param {{ path?: unknown, base?: unknown, content?: unknown, message?: unknown, delete: boolean }} edit
 * @param {string | undefined} token
 * @param {boolean} keyed
 * @returns {Promise<EditResult>}
 */
async function applyFileEdit(state, db, edit, token, keyed) {
  const rel = safeRelPath(edit.path);
  if (!state.source) fail(400, 'no data source configured');
  if (edit.delete && edit.content !== undefined) fail(400, 'delete takes no content');
  if (!edit.delete && typeof edit.content !== 'string') fail(400, 'content must be a string');
  if (edit.base !== null && typeof edit.base !== 'string') fail(400, 'base must be the loaded hash or null');
  const op = {
    rel,
    base: /** @type {string | null} */ (edit.base),
    bytes: edit.delete ? null : Buffer.from(/** @type {string} */ (edit.content), 'utf8'),
    message: editMessage(edit.message, rel, !edit.delete && edit.base === null, edit.delete),
  };
  return dispatchSave(state, db, [op], token, keyed);
}

// The editor's source dispatch, shared by the single-op file editor and the bundle
// actions: a repo source edits a fresh clone and pushes, a path source edits the
// operator's tree in place. ops is one save: every op applies, one commit carries all
// the paths, one push follows.
/**
 * @param {StateDef} state
 * @param {DashDb} db
 * @param {EditOp[]} ops
 * @param {string | undefined} token
 * @param {boolean} keyed
 * @returns {Promise<EditResult>}
 */
async function dispatchSave(state, db, ops, token, keyed) {
  // The secret rule runs on the new content before anything is applied, committed or
  // pushed: a refused write leaves no commit, no push and a clean checkout (ALAT-371,
  // finding 28). DELETE ops carry no content and skip the check.
  for (const op of ops) if (op.bytes !== null) refuseProtectedSecret(op.rel, op.bytes, token);
  return state.source.kind === 'repo'
    ? editRepoSource(state, db, state.source, ops, token, keyed)
    : editPathSource(state, db, state.source, ops, token, keyed);
}

// ---- Bundle actions (specs/bundles.md "Editing (ALAT-180)"): the bundle board's
// ---- create/add/remove/move/assign/unassign writes through the editor's save path. ----

// The name rules come from lib/bundles.mjs (re-exported from web/diff.mjs, the one
// source), so a refused name is exactly the one the installer refuses; the folder rule
// is the skill rule.
const bundleFolderName = SKILL_NAME;
/** @param {'skill' | 'plugin'} kind @returns {RegExp} */
const bundleItemName = kind => (kind === 'skill' ? SKILL_NAME : PLUGIN_NAME);
/** @param {'skill' | 'plugin'} kind @returns {string} */
const bundleListFile = kind => (kind === 'skill' ? 'skills.txt' : 'plugins.txt');
// The six singular kinds the structured bundle actions accept (specs/bundles.md, Editing).
/** @type {BundleKind[]} */
const ACTION_KINDS = ['skill', 'plugin', 'apt', 'env', 'requirements', 'tools'];
// The four worker kinds: list file, refusal noun, and the one-line comment header a new
// file starts with. tools.json starts as a JSON array and takes no header.
/** @typedef {{ file: string, noun: string, header: (bundle: string) => string | null }} WorkerKindInfo */
/** @type {Record<'apt' | 'env' | 'requirements' | 'tools', WorkerKindInfo>} */
const workerKinds = {
  apt: { file: 'apt.txt', noun: 'package', header: b => `# apt packages of bundle ${b}\n` },
  env: { file: 'env.txt', noun: 'name', header: b => `# env names of bundle ${b}\n` },
  requirements: { file: 'requirements.txt', noun: 'package', header: b => `# requirement pins of bundle ${b}\n` },
  tools: { file: 'tools.json', noun: 'tool', header: () => null },
};
// Two-line comment header every created list file starts with.
/** @param {'skill' | 'plugin'} kind @param {string} bundle @returns {string} */
const bundleListHeader = (kind, bundle) => `# ${kind === 'skill' ? 'skills' : 'plugins'} of bundle ${bundle}\n# one name per line; # comments and blank lines are ignored\n`;
// The unknown-name refusal, word for word what the install throws for the same list.
/** @param {string} rel @param {'skill' | 'plugin'} kind @param {string} name @returns {string} */
const unknownItemMessage = (rel, kind, name) => `${rel}: unknown ${kind} "${name}" (the data repo holds no ${kind === 'skill' ? 'skill folder' : 'plugin'} of that name)`;

// Stored snapshot bytes of one path: the same row readStoredFile hashes, kept raw so the
// bundle actions can parse and recompose list files. null when the snapshot lacks it.
/** @param {DashDb} db @param {string} rel @returns {Buffer | null} */
function storedBytes(db, rel) {
  const row = /** @type {{ content: Buffer } | undefined} */ (db.prepare('SELECT content FROM files WHERE path = ?').get(rel));
  return row ? Buffer.from(row.content) : null;
}

// Stored snapshot paths under bundles/<name>/ — the stored stand-in for the bundle folder
// (git tracks no folders, so "the folder exists" means any of its files is stored).
/** @param {DashDb} db @param {string} name @returns {string[]} */
function storedBundleFiles(db, name) {
  const prefix = `bundles/${name}/`;
  return listStoredFiles(db).map(f => f.path).filter(p => p.startsWith(prefix));
}

// Dedup key of a worker-kind item body: the key parseWorkerItems computes for a stored
// line, with the tools entry pre-checked so every add refusal fires before any compose.
// `rel` names the list in the refusal messages.
/** @param {'apt' | 'env' | 'requirements' | 'tools'} kind @param {string} item @param {string} rel @returns {string} */
function workerItemBodyKey(kind, item, rel) {
  if (kind !== 'tools') return workerItemKey(kind, item);
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(item);
  } catch {
    fail(400, `${rel}: the item is not a JSON object`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) fail(400, `${rel}: the item is not a JSON object`);
  return toolNameOf(parsed);
}

/** @param {unknown} entry @returns {string} */
const toolNameOf = entry => (entry !== null && typeof entry === 'object' && typeof /** @type {{ name?: unknown }} */ (entry).name === 'string')
  ? /** @type {{ name: string }} */ (entry).name
  : '';

// Stored items of one worker list, parsed with the list's path so a malformed stored
// tools.json refuses as a client-safe 400. The three line lists never throw here.
/** @param {'apt' | 'env' | 'requirements' | 'tools'} kind @param {Buffer | null} bytes @param {string} rel @returns {{ key: string, text: string }[]} */
function workerItems(kind, bytes, rel) {
  try {
    return parseWorkerItems(kind, bytes ?? Buffer.alloc(0), rel);
  } catch (err) {
    return fail(400, /** @type {Error} */ (err).message);
  }
}

// Bytes of a worker list with the first item whose dedup key is key dropped. The line
// lists keep every other byte: split on \n, splice the one matching line, rejoin.
// tools.json re-serializes the remaining entries as the canonical 2-space JSON array.
// The caller has already parsed the list and found the key, so a lost match here is a
// broken invariant, not a client error.
/** @param {'apt' | 'env' | 'requirements' | 'tools'} kind @param {Buffer} bytes @param {string} key @returns {Buffer} */
function dropWorkerItem(kind, bytes, key) {
  if (kind === 'tools') {
    const entries = parseWorkerItems('tools', bytes, 'tools.json').map(it => JSON.parse(it.text));
    const at = entries.findIndex(entry => toolNameOf(entry) === key);
    if (at === -1) throw new Error('tools.json lost its entry between parse and drop');
    entries.splice(at, 1);
    return Buffer.from(`${JSON.stringify(entries, null, 2)}\n`, 'utf8');
  }
  const lines = bytes.toString('utf8').split('\n');
  const at = lines.findIndex(line => line.replace(/#.*/, '').trim() !== '' && workerItemKey(kind, line) === key);
  if (at === -1) throw new Error('worker list lost its line between parse and drop');
  lines.splice(at, 1);
  return Buffer.from(lines.join('\n'), 'utf8');
}

// Text of a name list after appending name as its last non-empty line: existing lines
// (comments and blanks included) keep their places, the trailing blank run stays at the
// end, and the new line takes the file's dominant EOL. null text means the file does not
// exist yet: the caller composes the header-and-name body instead.
/** @param {string | null} text @param {string} name @returns {string} */
function appendBundleName(text, name) {
  if (text === null) return name;
  const crlf = (text.match(/\r\n/g) ?? []).length;
  const loneLf = (text.match(/(?<!\r)\n/g) ?? []).length;
  const lines = text.split('\n');
  let at = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].replace(/\r$/, '').trim() !== '') { at = i + 1; break; }
  }
  lines.splice(at, 0, crlf > loneLf ? `${name}\r` : name);
  return lines.join('\n');
}

// Text of a name list with the first line naming name dropped. Nothing else is
// normalized: split on \n, match on the parse rule's trimmed form, rejoin the original
// line contents, so every surviving line keeps its exact bytes.
/** @param {Buffer} bytes @param {string} name @returns {string} */
function dropBundleName(bytes, name) {
  const lines = bytes.toString('utf8').split('\n');
  lines.splice(lines.findIndex(line => line.replace(/\r$/, '').trim() === name), 1);
  return lines.join('\n');
}

// One bundle-board action end to end: validate the body against the stored snapshot,
// compose the one save's ops, then run the editor dispatch (one commit, one push, the
// editor's result shape). Every refusal throws Error with a client-safe .status and the
// exact message below, before any write.
/**
 * @param {StateDef} state
 * @param {DashDb} db
 * @param {{ action?: unknown, name?: unknown, bundle?: unknown, kind?: unknown, item?: unknown, from?: unknown, to?: unknown, project?: unknown }} body
 * @param {string | undefined} token
 * @param {{ skills: Set<string>, plugins: Set<string> }} known
 * @param {boolean} keyed
 * @returns {Promise<EditResult>}
 */
async function applyBundleAction(state, db, body, token, known, keyed) {
  if (!state.source) fail(400, 'no data source configured');
  /** @type {EditOp[]} */
  const ops = [];
  let message = '';
  /** @param {string} rel @param {string | null} base @param {Buffer} bytes */
  const stage = (rel, base, bytes) => ops.push({ rel, base, bytes, message });
  /** @param {unknown} kind @returns {BundleKind} */
  const listKind = kind => (ACTION_KINDS.includes(/** @type {BundleKind} */ (kind)) ? /** @type {BundleKind} */ (kind) : fail(400, 'kind must be one of: skill, plugin, apt, env, requirements, tools'));
  const action = body.action;
  if (action === 'create') {
    const name = typeof body.name === 'string' ? body.name : '';
    if (!bundleFolderName.test(name)) fail(400, `bundles: "${name}" is not a valid bundle folder name`);
    // "The folder exists" means any of its list files is stored, so a folder that only
    // apt.txt (or any other single list) holds refuses create too.
    if (storedBundleFiles(db, name).length > 0) fail(409, `bundles/${name}: bundle already exists`);
    message = `alate: add bundle ${name}`;
    stage(`bundles/${name}/skills.txt`, null, Buffer.from(bundleListHeader('skill', name), 'utf8'));
  } else if (action === 'add' || action === 'remove') {
    const kind = listKind(body.kind);
    const bundle = typeof body.bundle === 'string' ? body.bundle : '';
    const workerInfo = kind === 'skill' || kind === 'plugin' ? null : workerKinds[kind];
    const rel = `bundles/${bundle}/${workerInfo ? workerInfo.file : bundleListFile(/** @type {'skill' | 'plugin'} */ (kind))}`;
    if (!bundleFolderName.test(bundle)) fail(400, `bundles: "${bundle}" is not a valid bundle folder name`);
    const bytes = storedBytes(db, rel);
    if (bytes === null && storedBundleFiles(db, bundle).length === 0) fail(404, `bundles: bundle "${bundle}" has no folder under bundles/`);
    if (workerInfo) {
      // The four worker lists carry the whole line (or the tool entry as JSON text) in
      // `item`; the dedup key decides the add refusals and the remove target, and the
      // composed bytes must pass the rules the install applies to the file.
      const workerKind = /** @type {'apt' | 'env' | 'requirements' | 'tools'} */ (kind);
      const item = typeof body.item === 'string' ? body.item.trim() : '';
      if (!item) fail(400, `${rel}: the item is empty`);
      // An add carries the tool entry as JSON text; a remove names the entry and keys on
      // its name, because the inventory rows hold names, not entries.
      const key = action === 'add' ? workerItemBodyKey(workerKind, item, rel) : (workerKind === 'tools' ? item : workerItemKey(workerKind, item));
      if (action === 'add') {
        // A list file that does not exist yet lists nothing (and an absent tools.json
        // must not reach the tools parser as empty bytes).
        if (bytes !== null && workerItems(workerKind, bytes, rel).some(it => it.key === key)) fail(409, `${rel}: already lists ${workerInfo.noun} "${key}"`);
        message = `alate: add ${kind} ${key} to bundle ${bundle}`;
        const composed = composeWorkerAdd(workerKind, bytes, item, bytes === null ? workerInfo.header(bundle) : null);
        try { validateWorkerBytes(workerKind, composed, rel); } catch (err) { fail(400, /** @type {Error} */ (err).message); }
        stage(rel, bytes === null ? null : sha256(bytes), composed);
      } else {
        const hit = bytes === null ? undefined : workerItems(workerKind, bytes, rel).find(it => it.key === key);
        if (!hit) fail(404, `${rel}: no ${workerInfo.noun} "${key}"`);
        message = `alate: remove ${kind} ${key} from bundle ${bundle}`;
        stage(rel, sha256(/** @type {Buffer} */ (bytes)), dropWorkerItem(workerKind, /** @type {Buffer} */ (bytes), key));
      }
    } else {
      // The two name lists keep their body shape and messages; kind is a name kind here.
      const nameKind = /** @type {'skill' | 'plugin'} */ (kind);
      const name = typeof body.name === 'string' ? body.name : '';
      // Format and known-ness gate an add; a remove only asks whether the list holds the name.
      if (action === 'add') {
        if (!bundleItemName(nameKind).test(name)) fail(400, `${rel}: "${name}" is not a valid ${kind} name`);
        const knownSet = nameKind === 'skill' ? known.skills : known.plugins;
        if (!knownSet.has(name)) fail(400, unknownItemMessage(rel, nameKind, name));
      }
      const listed = parseNameList(bytes ?? Buffer.alloc(0), rel, nameKind);
      if (!listed.includes(name)) {
        if (action === 'remove') fail(404, `${rel}: no ${kind} "${name}"`);
        message = `alate: add ${kind} ${name} to bundle ${bundle}`;
        // A list file that does not exist yet starts with the comment header; an existing
        // one keeps its lines and takes the name as its last non-empty line.
        stage(rel, bytes === null ? null : sha256(bytes), bytes === null
          ? Buffer.from(`${bundleListHeader(nameKind, bundle)}${name}\n`, 'utf8')
          : Buffer.from(appendBundleName(bytes.toString('utf8'), name), 'utf8'));
      } else {
        if (action === 'add') fail(409, `${rel}: already names ${kind} "${name}"`);
        message = `alate: remove ${kind} ${name} from bundle ${bundle}`;
        stage(rel, sha256(/** @type {Buffer} */ (bytes)), Buffer.from(dropBundleName(/** @type {Buffer} */ (bytes), name), 'utf8'));
      }
    }
  } else if (action === 'move') {
    const kind = listKind(body.kind);
    const from = typeof body.from === 'string' ? body.from : '';
    const workerInfo = kind === 'skill' || kind === 'plugin' ? null : workerKinds[kind];
    const file = workerInfo ? workerInfo.file : bundleListFile(/** @type {'skill' | 'plugin'} */ (kind));
    const fromRel = `bundles/${from}/${file}`;
    if (workerInfo) {
      // Same semantics as the name lists, keyed on the item's dedup key; the add side
      // against `to` runs the full worker-kind add gates, and the whole move is one save.
      const workerKind = /** @type {'apt' | 'env' | 'requirements' | 'tools'} */ (kind);
      const item = typeof body.item === 'string' ? body.item.trim() : '';
      if (!item) fail(400, `${fromRel}: the item is empty`);
      // A move names the entry (the tool name for tools.json) and the stored entry travels
      // to the target file, so the body never needs the full entry.
      const key = workerKind === 'tools' ? item : workerItemKey(workerKind, item);
      const fromBytes = storedBytes(db, fromRel);
      // An absent list file names nothing; an absent tools.json must not reach the tools parser as empty bytes.
      const fromHit = fromBytes === null ? undefined : workerItems(workerKind, fromBytes, fromRel).find(it => it.key === key);
      if (!fromHit) fail(409, `${fromRel}: does not name ${kind} "${key}"`);
      const label = kind === 'tools' ? key : item;
      if (body.to === 'shelf') {
        // The shelf: drop the key from every stored list of this kind that lists it,
        // wherever it sits; `from` only names the refusal when nothing lists the key.
        const rels = listStoredFiles(db).map(f => f.path).filter(p => p.endsWith(`/${file}`) && p.startsWith('bundles/') && p.split('/').length === 3);
        const hits = rels.filter(rel => workerItems(workerKind, storedBytes(db, rel), rel).some(it => it.key === key));
        if (hits.length === 0) fail(404, `${fromRel}: no ${workerInfo.noun} "${key}"`);
        message = `alate: move ${kind} ${label} from ${from} to shelf`;
        for (const rel of hits) {
          const bytes = /** @type {Buffer} */ (storedBytes(db, rel));
          stage(rel, sha256(bytes), dropWorkerItem(workerKind, bytes, key));
        }
      } else {
        const to = typeof body.to === 'string' ? body.to : '';
        const toRel = `bundles/${to}/${file}`;
        const toBytes = storedBytes(db, toRel);
        if (!bundleFolderName.test(to)) fail(400, `bundles: "${to}" is not a valid bundle folder name`);
        if (toBytes === null && storedBundleFiles(db, to).length === 0) fail(404, `bundles: bundle "${to}" has no folder under bundles/`);
        if (toBytes !== null && workerItems(workerKind, toBytes, toRel).some(it => it.key === key)) fail(409, `${toRel}: already lists ${workerInfo.noun} "${key}"`);
        message = `alate: move ${kind} ${label} from ${from} to ${to}`;
        const composed = composeWorkerAdd(workerKind, toBytes, /** @type {{ key: string, text: string }} */ (fromHit).text, toBytes === null ? workerInfo.header(to) : null);
        try { validateWorkerBytes(workerKind, composed, toRel); } catch (err) { fail(400, /** @type {Error} */ (err).message); }
        stage(fromRel, sha256(/** @type {Buffer} */ (fromBytes)), dropWorkerItem(workerKind, /** @type {Buffer} */ (fromBytes), key));
        stage(toRel, toBytes === null ? null : sha256(toBytes), composed);
      }
    } else {
      const nameKind = /** @type {'skill' | 'plugin'} */ (kind);
      const name = typeof body.name === 'string' ? body.name : '';
      const fromBytes = storedBytes(db, fromRel);
      if (!parseNameList(fromBytes ?? Buffer.alloc(0), fromRel, nameKind).includes(name)) fail(409, `${fromRel}: does not name ${kind} "${name}"`);
      if (body.to === 'shelf') {
        // The shelf: drop the name from every stored list of this kind that names it,
        // wherever it sits; `from` only names the refusal when nothing lists the name.
        const rels = listStoredFiles(db).map(f => f.path).filter(p => p.endsWith(`/${file}`) && p.startsWith('bundles/') && p.split('/').length === 3);
        const hits = rels.filter(rel => parseNameList(/** @type {Buffer} */ (storedBytes(db, rel)), rel, nameKind).includes(name));
        if (hits.length === 0) fail(404, `${fromRel}: no ${kind} "${name}"`);
        message = `alate: move ${kind} ${name} from ${from} to shelf`;
        for (const rel of hits) {
          const bytes = /** @type {Buffer} */ (storedBytes(db, rel));
          stage(rel, sha256(bytes), Buffer.from(dropBundleName(bytes, name), 'utf8'));
        }
      } else {
        const to = typeof body.to === 'string' ? body.to : '';
        const toRel = `bundles/${to}/${file}`;
        const toBytes = storedBytes(db, toRel);
        if (!bundleFolderName.test(to)) fail(400, `bundles: "${to}" is not a valid bundle folder name`);
        if (toBytes === null && storedBundleFiles(db, to).length === 0) fail(404, `bundles: bundle "${to}" has no folder under bundles/`);
        const knownSet = nameKind === 'skill' ? known.skills : known.plugins;
        if (parseNameList(toBytes ?? Buffer.alloc(0), toRel, nameKind).includes(name)) fail(409, `${toRel}: already names ${kind} "${name}"`);
        if (!knownSet.has(name)) fail(400, unknownItemMessage(toRel, nameKind, name));
        message = `alate: move ${kind} ${name} from ${from} to ${to}`;
        stage(fromRel, sha256(/** @type {Buffer} */ (fromBytes)), Buffer.from(dropBundleName(/** @type {Buffer} */ (fromBytes), name), 'utf8'));
        stage(toRel, toBytes === null ? null : sha256(toBytes), toBytes === null
          ? Buffer.from(`${bundleListHeader(nameKind, to)}${name}\n`, 'utf8')
          : Buffer.from(appendBundleName(toBytes.toString('utf8'), name), 'utf8'));
      }
    }
  } else if (action === 'assign' || action === 'unassign') {
    const project = typeof body.project === 'string' ? body.project : '';
    const bundle = typeof body.bundle === 'string' ? body.bundle : '';
    const manifestRel = 'projects/projects.json';
    const manifestBytes = storedBytes(db, manifestRel);
    if (manifestBytes === null) fail(404, 'projects/projects.json not found');
    let manifest;
    try { manifest = JSON.parse(/** @type {Buffer} */ (manifestBytes).toString('utf8')); } catch { fail(400, 'projects/projects.json: unparseable JSON'); }
    const table = manifest !== null && typeof manifest === 'object' && !Array.isArray(manifest) ? manifest.projects : null;
    if (table === null || typeof table !== 'object' || Array.isArray(table)) fail(400, 'projects.json: projects must be an object');
    if (!Object.hasOwn(table, project)) fail(404, `projects.json: no project "${project}"`);
    if (storedBundleFiles(db, bundle).length === 0) fail(400, `projects.json: project "${project}" names unknown bundle "${bundle}" (no folder bundles/${bundle}/)`);
    // Legacy array values become the object form; every other key and the parsed key
    // order of both levels survive, because only the bundles array changes.
    const value = table[project];
    const entry = Array.isArray(value) ? { extras: [...value], bundles: [] } : (value !== null && typeof value === 'object' ? value : { extras: [], bundles: [] });
    if (!Array.isArray(entry.bundles)) entry.bundles = [];
    if (action === 'assign') {
      if (entry.bundles.includes(bundle)) fail(409, `projects.json: project "${project}" already names bundle "${bundle}"`);
      entry.bundles.push(bundle);
      message = `alate: assign bundle ${bundle} to project ${project}`;
    } else {
      const current = /** @type {string[]} */ (entry.bundles);
      if (!current.includes(bundle)) fail(409, `projects.json: project "${project}" does not name bundle "${bundle}"`);
      entry.bundles = current.filter(b => b !== bundle);
      message = `alate: unassign bundle ${bundle} from project ${project}`;
    }
    table[project] = entry;
    stage(manifestRel, sha256(/** @type {Buffer} */ (manifestBytes)), Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8'));
  } else if (action === 'turn-on') {
    // The migration action of specs/bundles.md "Turn on bundles" (ALAT-192): on a
    // repo with no bundles content it creates bundles/core/ holding every skill
    // and plugin that installs today, so the effective item list of every project
    // stays the list before. Any stored bundles/ path refuses, so a second click
    // does nothing.
    if (listStoredFiles(db).some(f => f.path.startsWith('bundles/'))) fail(409, 'bundles: the data repo already holds bundles content');
    const turnSkills = [...known.skills].sort();
    const turnPlugins = [...known.plugins].sort();
    // The install refuses any known name its own parse rule rejects (a skill folder name
    // outside the rule — the structure gate checks only the frontmatter name — or an
    // installed-plugin key the plugin rule misses), and the turn-on promises that nothing
    // changes. parseNameList stops at the first broken line, so the turn-on validates
    // each name through nameListProblems and refuses with every offender, over both
    // lists, before any stage or write.
    const turnLists = [
      { rel: 'bundles/core/skills.txt', kind: /** @type {'skill' | 'plugin'} */ ('skill'), names: turnSkills },
      { rel: 'bundles/core/plugins.txt', kind: /** @type {'skill' | 'plugin'} */ ('plugin'), names: turnPlugins },
    ].map(t => ({ ...t, bytes: Buffer.from(`${bundleListHeader(t.kind, 'core')}${t.names.map(n => `${n}\n`).join('')}`, 'utf8') }));
    const broken = turnLists.flatMap(t => nameListProblems(t.rel, t.kind, t.names, 2));
    if (broken.length) fail(400, broken.join('; '));
    message = 'alate: turn on bundles with core';
    for (const t of turnLists) stage(t.rel, null, t.bytes);
    // No worker list is copied: core merges first for every project and the first
    // pin or tool wins, so a fleet copy would let a fleet entry beat a project's
    // own entry (today the project wins: mergeRequirements reads
    // [...project, ...all], the tools readers put the project's tools before _all),
    // and workers/_all/apt.txt has no consumer today, so its copy would add
    // installs that never happened. With no worker files in core the merged
    // per-project lists are the project's own, workers/_all/ keeps its verbatim
    // install, and the turn-time merge keeps today's precedence.
  } else {
    fail(400, 'unknown bundle action');
  }
  return dispatchSave(state, db, ops, token, keyed);
}

// ---- Index create and delete (specs/index-create-delete.md): a rule, a skill or a
// ---- project with its references, as one save through the editor's dispatch. ----

/** @type {RegExp} */
const entryName = /^[a-z0-9][a-z0-9-]*$/;
const SKILL_ROOT = 'user/omp/agent/skills';

// True when an `own` pattern or an item `paths` pattern of upstreams.json covers rel:
// the origin gate's own test (lib/data.mjs originGate), on the parsed object.
/** @param {{ own?: unknown, items?: unknown }} up @param {string} rel @returns {boolean} */
function originCovers(up, rel) {
  const own = Array.isArray(up.own) ? up.own.filter(g => typeof g === 'string') : [];
  const items = Array.isArray(up.items) ? up.items : [];
  return own.some(g => originGlob(g).test(rel))
    || items.some(it => (Array.isArray(it?.paths) ? it.paths : []).some(/** @param {unknown} g */ g => typeof g === 'string' && originGlob(g).test(rel)));
}

// upstreams.json after dropping one skill folder: its exact `own` entry and its path in
// each item's `paths`; an item that loses its last path goes. Patterns stay untouched.
/** @param {{ own?: unknown, items?: unknown }} up @param {string} folder @returns {{ own?: unknown, items?: unknown }} */
function withoutOrigin(up, folder) {
  const next = { ...up };
  if (Array.isArray(up.own)) next.own = up.own.filter(g => g !== folder);
  if (Array.isArray(up.items)) {
    next.items = up.items.flatMap(it => {
      if (!Array.isArray(it?.paths) || !it.paths.includes(folder)) return [it];
      const paths = it.paths.filter(/** @param {unknown} p */ p => p !== folder);
      return paths.length ? [{ ...it, paths }] : [];
    });
  }
  return next;
}

// upstreams.json text with its `own` array replaced by own, every other byte kept: a
// one-line array stays one line, a multi-line array keeps its indents, and a file without
// `own` gets the key as its first member. null text means no file: a new two-key object.
// shortcut: assumes no "]" inside own strings (true for paths and globs) and one "own" key.
/** @param {string | null} text @param {string[]} own @returns {string} */
function withOwnText(text, own) {
  if (text === null) return `${JSON.stringify({ own }, null, 2)}\n`;
  const m = /("own"\s*:\s*)\[[^\]]*\]/.exec(text);
  if (!m) return text.replace(/^\s*\{/, (open) => `${open}\n  "own": [${own.map(g => JSON.stringify(g)).join(', ')}],`);
  let arr = `[${own.map(g => JSON.stringify(g)).join(', ')}]`;
  if (m[0].includes('\n')) {
    const ind = /\n([ \t]*)"/.exec(m[0])?.[1] ?? '    ';
    const close = /\n([ \t]*)\]$/.exec(m[0])?.[1] ?? '  ';
    arr = own.length ? `[\n${own.map(g => ind + JSON.stringify(g)).join(',\n')}\n${close}]` : '[]';
  }
  return text.slice(0, m.index) + m[1] + arr + text.slice(m.index + m[0].length);
}

/**
 * @param {StateDef} state
 * @param {DashDb} db
 * @param {{ action?: unknown, kind?: unknown, name?: unknown, content?: unknown, bundle?: unknown, message?: unknown }} body
 * @param {string | undefined} token
 * @param {{ skills: Set<string>, plugins: Set<string> }} known
 * @param {boolean} keyed
 * @returns {Promise<EditResult>}
 */
async function applyEntryAction(state, db, body, token, known, keyed) {
  if (!state.source) fail(400, 'no data source configured');
  const kind = body.kind;
  if (kind !== 'rule' && kind !== 'skill' && kind !== 'project') fail(400, 'kind must be one of: rule, skill, project');
  const name = typeof body.name === 'string' ? body.name : '';
  if (!entryName.test(name)) fail(400, `"${name}" is not a valid ${kind} name (use a-z, 0-9 and -)`);
  /** @type {EditOp[]} */
  const ops = [];
  let message = '';
  /** @param {string} rel @param {string | null} base @param {Buffer | null} bytes */
  const stage = (rel, base, bytes) => ops.push({ rel, base, bytes, message });
  const json = (/** @type {unknown} */ v) => Buffer.from(`${JSON.stringify(v, null, 2)}\n`, 'utf8');
  const upBytes = storedBytes(db, 'upstreams.json');
  const readUp = () => {
    if (upBytes === null) return {};
    /** @type {unknown} */
    let up;
    try { up = JSON.parse(upBytes.toString('utf8')); } catch { fail(400, 'upstreams.json: unparseable JSON'); }
    if (up === null || typeof up !== 'object' || Array.isArray(up)) fail(400, 'upstreams.json: the top level must be an object');
    return /** @type {{ own?: unknown, items?: unknown }} */ (up);
  };
  const stageUp = (/** @type {object} */ up) => stage('upstreams.json', upBytes === null ? null : sha256(upBytes), json(up));
  // A change to `own` alone edits that array in place, so the commit diff is one line.
  const stageOwn = (/** @type {string[]} */ own) => stage('upstreams.json', upBytes === null ? null : sha256(upBytes),
    Buffer.from(withOwnText(upBytes === null ? null : upBytes.toString('utf8'), own), 'utf8'));
  const manifestRel = 'projects/projects.json';
  const readManifest = () => {
    const bytes = storedBytes(db, manifestRel);
    if (bytes === null) fail(400, 'projects/projects.json not found; capture the projects first (sync-projects.mjs --first)');
    /** @type {any} */
    let manifest;
    try { manifest = JSON.parse(/** @type {Buffer} */ (bytes).toString('utf8')); } catch { fail(400, 'projects/projects.json: unparseable JSON'); }
    const table = manifest !== null && typeof manifest === 'object' && !Array.isArray(manifest) ? manifest.projects : null;
    if (table === null || typeof table !== 'object' || Array.isArray(table)) fail(400, 'projects.json: projects must be an object');
    return { bytes: /** @type {Buffer} */ (bytes), manifest, table };
  };
  const filesUnder = (/** @type {string} */ folder) => listStoredFiles(db).map(f => f.path).filter(p => p.startsWith(`${folder}/`));

  if (body.action === 'create') {
    if (typeof body.content !== 'string') fail(400, 'content must be a string');
    const content = Buffer.from(/** @type {string} */ (body.content), 'utf8');
    message = editMessage(body.message, `${kind} ${name}`, true, false);
    if (kind === 'rule') {
      const rel = `${name}.md`;
      if (storedBytes(db, rel) !== null) fail(409, `${rel} already exists`);
      stage(rel, null, content);
      const up = readUp();
      if (!originCovers(up, rel)) stageOwn([...(Array.isArray(up.own) ? up.own : []), rel]);
    } else if (kind === 'skill') {
      const folder = `${SKILL_ROOT}/${name}`;
      if (known.skills.has(name) || filesUnder(folder).length) fail(409, `skill "${name}" already exists`);
      const bundle = typeof body.bundle === 'string' ? body.bundle : '';
      // The bundle refusal fires before any op is staged, so an unknown bundle writes nothing.
      if (bundle && (!bundleFolderName.test(bundle) || storedBundleFiles(db, bundle).length === 0)) fail(400, `bundles: unknown bundle "${bundle}"`);
      stage(`${folder}/SKILL.md`, null, content);
      const up = readUp();
      const own = Array.isArray(up.own) ? up.own : [];
      if (!own.includes(folder)) stageOwn([...own, folder]);
      if (bundle) {
        const rel = `bundles/${bundle}/skills.txt`;
        const bytes = storedBytes(db, rel);
        stage(rel, bytes === null ? null : sha256(bytes), Buffer.from(bytes === null
          ? `${bundleListHeader('skill', bundle)}${name}\n`
          : appendBundleName(bytes.toString('utf8'), name), 'utf8'));
      }
    } else {
      const folder = `projects/${name}`;
      const { bytes, manifest, table } = readManifest();
      if (Object.hasOwn(table, name) || filesUnder(folder).length) fail(409, `project "${name}" already exists`);
      table[name] = { extras: [], bundles: [] };
      stage(manifestRel, sha256(bytes), json(manifest));
      stage(`${folder}/AGENTS.md`, null, content);
    }
  } else if (body.action === 'delete') {
    message = `alate: delete ${kind} ${name}`;
    if (kind === 'skill') {
      // The inventory names the skill's folder in whichever root holds it.
      const skill = (state.inventory?.user?.skills ?? []).find(s => s.name === name);
      if (!skill) fail(404, `no skill "${name}"`);
      const found = /** @type {{ path: string }} */ (skill);
      const folder = found.path.slice(0, found.path.lastIndexOf('/'));
      for (const rel of filesUnder(folder)) stage(rel, sha256(/** @type {Buffer} */ (storedBytes(db, rel))), null);
      if (upBytes !== null) {
        const up = readUp();
        const next = withoutOrigin(up, folder);
        // Only `own` changed: edit it in place. An item path changed too: rewrite the file.
        if (JSON.stringify(next.items) !== JSON.stringify(up.items)) stageUp(next);
        else if (JSON.stringify(next.own) !== JSON.stringify(up.own)) stageOwn(/** @type {string[]} */ (next.own));
      }
      for (const rel of listStoredFiles(db).map(f => f.path).filter(p => /^bundles\/[^/]+\/skills\.txt$/.test(p))) {
        const bytes = /** @type {Buffer} */ (storedBytes(db, rel));
        if (bytes.toString('utf8').split('\n').some(line => line.replace(/\r$/, '').trim() === name)) stage(rel, sha256(bytes), Buffer.from(dropBundleName(bytes, name), 'utf8'));
      }
    } else if (kind === 'project') {
      const folder = `projects/${name}`;
      const { bytes, manifest, table } = readManifest();
      const files = filesUnder(folder);
      if (!Object.hasOwn(table, name) && !files.length) fail(404, `no project "${name}"`);
      if (Object.hasOwn(table, name)) {
        delete table[name];
        stage(manifestRel, sha256(bytes), json(manifest));
      }
      for (const rel of files) stage(rel, sha256(/** @type {Buffer} */ (storedBytes(db, rel))), null);
    } else {
      fail(400, 'a rule is one file: delete it in the file view');
    }
  } else {
    fail(400, 'unknown entry action');
  }
  return dispatchSave(state, db, ops, token, keyed);
}

// First sha of `git ls-remote` for a dashboard repo source; '' when the check fails (client-safe).
// Async spawn: a stalled remote must not block the event loop, so the server's routes and
// boot keep answering while the check runs. The spawn timeout kills a stalled git; the
// low-speed env (repoGitBase) aborts a silent https transfer on git's own clock.
// recorded is the tokenHost a foreign-host import stored (dashCheck passes config.tokenHost);
// it withholds the key here the way it does on the REST lookups.
/**
 * @param {string} name
 * @param {string} ref
 * @param {string | undefined} token
 * @param {string} [host='']
 * @param {string | null} [recorded=null]
 * @returns {Promise<string>}
 */
async function remoteHead(name, ref, token, host = '', recorded = null) {
  const url = remoteUrl(name, host);
  return await new Promise(resolve => {
    const git = spawn('git', ['ls-remote', url, ref || 'HEAD'], {
      env: gitAuthEnv(url, gitTokenFor(token ?? process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN, url, recorded, name), repoGitBase()),
      stdio: ['ignore', 'pipe', 'ignore'],
      ...gitSpawnDeadline(['ls-remote']),
    });
    let out = '';
    git.stdout.on('data', chunk => { out += chunk; });
    // A spawn failure (git missing from PATH) and a timed-out kill both land here: ''.
    git.on('error', () => resolve(''));
    git.on('close', code => resolve(code === 0 && out ? out.split('\n')[0].trim().split(/\s+/)[0] : ''));
  });
}

export { scanInventory, importSource, insideRoot, isGitWorkTree, isWritableDir, loadState, remoteHead, refuseProtectedSecret, setCountTokenHost, setTokenRepo, setProtectedImportDirs, setProtectedImportFiles, setProtectedImportSecret, snapshotData, readStoredFile, listStoredFiles, applyFileEdit, applyBundleAction, applyEntryAction, originCovers, withoutOrigin, withOwnText, setTrustedPathSource, getTrustedPathSource, gitSpawnDeadline, groupAlive, killGitGroup, GROUP_KILL_GRACE_MS, GROUP_TERM_GRACE_MS };
