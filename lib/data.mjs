// Shared arg parsing + data-dir resolution for the provisioning scripts.
// The tool repo ships no data: rules, user/ and projects/ live in a separate data repo
// (default: ../agent-data beside this checkout).
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, existsSync, fchmodSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs as nodeParseArgs } from 'node:util';

const toolRoot = dirname(dirname(fileURLToPath(import.meta.url))); // lib/../ = tool checkout

/** @typedef {{ values: Record<string, string | undefined>, flags: Set<string>, positional: string[] }} ParsedArgs */
/** @typedef {{ dir: string, temp: boolean }} DataDir */
/** @typedef {{ host: string, isDefault: boolean, apiBase: string, webBase: string, error?: undefined } | { error: string, host?: undefined }} GithubHost */
/** @typedef {{ name: string, ref: string, host: string }} DataSpec */

// Snapshot layout: the home dot-dir ~/.agents is stored under user/ without the leading dot
// (user/agents/...). sync.mjs, the update checker and the dashboard inventory all read this
// one name, so a reader can never drift back to the dotted home form.
export const SNAP_AGENTS_DIR = 'agents';

/**
 * @param {string} message
 * @returns {never}
 */
export const die = message => {
  console.error(message);
  process.exit(1);
};

// ALATE_KEEP_TEMP keeps every temp fixture for strict no-delete runs.
export const keepTemp = () => !!process.env.ALATE_KEEP_TEMP;

// Property-test driver for the self-checks: gate tier is 200 runs at the fixed seed 42,
// so every run and every mutant sees the same inputs; PROP_RUNS=<n> re-seeds from the
// clock for the review deep tier. A failure reports the seed and the failing input.
// ponytail: no shrinking; inputs grow slowly, so the first failure stays small. Upgrade: fast-check.
/**
 * @param {(rand: () => number, run: number) => unknown} gen
 * @param {(input: unknown) => void} prop
 */
export function forAll(gen, prop) {
  const runs = Number(process.env.PROP_RUNS ?? 200);
  if (!Number.isSafeInteger(runs) || runs < 1) throw new Error(`bad PROP_RUNS: ${process.env.PROP_RUNS}`);
  const seed = process.env.PROP_RUNS === undefined ? 42 : Date.now() >>> 0;
  let s = seed;
  const rand = () => {
    // mulberry32
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = 0; i < runs; i++) {
    const input = gen(rand, 1 + Math.floor(i / 10));
    try {
      prop(input);
    } catch (e) {
      throw new Error(`property failed: seed=${seed} run=${i} input=${JSON.stringify(input)}: ${/** @type {Error} */ (e).message}`);
    }
  }
}

// Snapshots are captured on Windows; Docker workers and CI run Linux. JSON config is adapted
// to its target first, in both directions: an absolute path of the captured platform into the
// captured layer (a segment in `roots`, e.g. .omp) is re-rooted at the target home — a Windows
// path on a Linux target, a POSIX absolute path (a Linux worker capture) on a Windows target.
// Only strings that pass through a known root move; everything else installs as captured. In
// omp's mcp.json, a `cmd /c <program>` wrapper
// exists only because Windows cannot spawn npx's .cmd shim directly, so the program runs as the
// command; an environment variable that still holds a Windows path is dropped, so the server's
// own default applies; a server that still needs Windows (an .exe/.cmd/.bat/.ps1 command, a
// Windows path left in its command or args) goes on omp's own disabledServers list. The Linux
// targets are containers that run as root, without a display, with parallel sessions in one home,
// so chrome-devtools-mcp gets --headless, --isolated (a fixed profile dir would collide) and
// Chrome's --no-sandbox (the sandbox refuses root). Returns the input bytes when nothing applies,
// plus one note per change.
// ponytail: both capture platforms (Windows, Linux worker) port to the one target shape used
// today (a home); a target option for a Linux desktop would need its own direction.
const WIN_PATH = /^[A-Za-z]:[\\/]/;
const CMD = /^cmd(\.exe)?$/i;
const WIN_ONLY_COMMAND = /^cmd(\.exe)?$|\.(exe|cmd|bat|ps1)$/i;
const CHROME_DEVTOOLS = /^chrome-devtools-mcp(@|$)/;
const CHROME_FLAGS = ['--headless', '--isolated', '--chrome-arg=--no-sandbox'];

// unwrapCmd(server): drop a Windows `cmd /c <program>` wrapper from an MCP server config.
// cmd's own switches (/d, /s, /q) may precede /c; a program with spaces stays wrapped (cmd
// parses it). Returns { command, args } with the wrapper removed, or null when the server is
// not wrapped. forTarget() ports a capture to its target's platform; sync.mjs's origin gate reads
// through the wrapper to the real program.
/**
 * One mcp.json server entry, as alate reads it. Values are untrusted JSON.
 * @typedef {{ command?: string, args?: string[], env?: Record<string, string>, [name: string]: unknown }} McpServerEntry
 */

/**
 * @param {McpServerEntry | null | undefined} server
 * @returns {{ command: string, args: string[] } | null}
 */
export function unwrapCmd(server) {
  const args = Array.isArray(server?.args) ? server.args : [];
  const c = args.findIndex(a => /^\/c$/i.test(a));
  if (!CMD.test(String(server?.command ?? '')) || c < 0 || !args.slice(0, c).every(a => /^\/[a-z]$/i.test(a))
    || typeof args[c + 1] !== 'string' || !/^\S+$/.test(args[c + 1])) return null;
  return { command: args[c + 1], args: args.slice(c + 2) };
}

// The POSIX home every captured absolute path is stored under: the workers' own home,
// the home placeholder of the canonical form. forTarget re-roots it at the target home
// on every platform (a /root install is an identity), so the two directions stay
// inverse over one form.
export const SNAP_HOME = '/root';

// The capture roots, the first segments of sync-user.mjs's ITEMS allowlist; one list for
// both directions — capture re-roots absolute JSON paths at SNAP_HOME under these segments,
// forTarget re-roots them at the target home under the same segments. Install uses the full
// list, never the top-level dirs present in one snapshot: a home can reference ~/.pi
// through another captured file, so a stored /root/.pi/... path moves back even when the
// snapshot holds no pi/ item. A new top-level capture item needs its segment added here,
// the same way ITEMS needs a line.
export const CAPTURE_ROOTS = new Set(['.omp', '.pi', '.agents']);

// rootedParts(v, roots): the segments of an absolute path from its first known capture
// root on, or null. The split covers both separators, so either platform form decodes;
// the caller decides whether the path is absolute and what to join the parts onto.
/**
 * @param {string} v
 * @param {Set<string>} roots
 * @returns {string[] | null}
 */
function rootedParts(v, roots) {
  const parts = v.split(/[\\/]+/);
  const i = parts.findIndex(p => roots.has(p));
  return i < 0 ? null : parts.slice(i);
}

/**
 * @param {string} rel
 * @param {Buffer} bytes
 * @param {{ home: string, platform: string, roots: Set<string> }} target
 * @returns {{ bytes: Buffer, notes: string[] }}
 */
export function forTarget(rel, bytes, { home, platform, roots }) {
  if (!rel.endsWith('.json')) return { bytes, notes: [] };
  const winTarget = platform === 'win32';
  /** @type {{ mcpServers?: Record<string, McpServerEntry>, disabledServers?: string[] }} */
  let doc;
  try {
    doc = JSON.parse(bytes.toString('utf8'));
  } catch {
    return { bytes, notes: [] }; // not JSON after all: installed as captured
  }
  const notes = [];
  let moved = 0;
  // An absolute path of either platform form moves when it passes through a known layer
  // root; any other string has no target home, so it stays as captured. The stored form
  // is POSIX, so a Linux target moves it too (ALAT-184): the placeholder becomes the
  // target home, and an install into the workers' home /root is an identity. The target
  // decides the join, so the port lands with the target's separators.
  /** @type {(v: string) => boolean} */
  const capturedPath = winTarget
    ? (v => v.startsWith('/'))
    : (v => WIN_PATH.test(v) || v.startsWith('/'));
  const joinPath = winTarget ? win32.join : posix.join;
  // Arbitrary parsed JSON in and out, so the recursive walk stays one type.
  /** @type {(v: any) => any} */
  const rebase = v => {
    if (typeof v === 'string') {
      if (!capturedPath(v)) return v;
      const parts = rootedParts(v, roots);
      if (!parts) return v;
      const next = joinPath(home, ...parts);
      if (next === v) return v; // an identity move (a /root install) never counts
      moved++;
      return next;
    }
    if (Array.isArray(v)) return v.map(rebase);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, rebase(x)]));
    return v;
  };
  doc = rebase(doc);
  if (moved) notes.push(`${rel}: ${moved} path(s) now point into ${home}`);
  // The rest is Linux-container adaptation only: a Windows target runs the capture as is.
  if (!winTarget && rel === 'omp/agent/mcp.json' && doc?.mcpServers && typeof doc.mcpServers === 'object') {
    /** @type {(v: unknown) => boolean} */
    const winPath = v => (typeof v === 'string' ? WIN_PATH.test(v) : !!v && typeof v === 'object' && Object.values(v).some(winPath));
    const disabled = new Set(Array.isArray(doc.disabledServers) ? doc.disabledServers : []);
    let added = 0;
    for (const [name, server] of Object.entries(doc.mcpServers)) {
      if (disabled.has(name) || !server || typeof server !== 'object') continue;
      const bare = unwrapCmd(server);
      if (bare) {
        server.command = bare.command;
        server.args = bare.args;
        notes.push(`${rel}: MCP server ${name} runs ${bare.command} directly, without cmd /c`);
      }
      for (const [key, value] of Object.entries(server.env && typeof server.env === 'object' ? server.env : {})) {
        if (!winPath(value)) continue;
        delete /** @type {Record<string, string>} */ (server.env)[key];
        notes.push(`${rel}: MCP server ${name}: ${key} held a Windows path, so it is dropped here`);
      }
      const argv = Array.isArray(server.args) ? server.args : [];
      const flags = CHROME_FLAGS.filter(f => !argv.includes(f));
      if (flags.length && [server.command, ...argv].some(a => CHROME_DEVTOOLS.test(String(a)))) {
        server.args = [...argv, ...flags];
        notes.push(`${rel}: MCP server ${name} runs Chrome headless and isolated, without its sandbox`);
      }
      const why = WIN_ONLY_COMMAND.test(String(server.command ?? '')) ? `runs through ${server.command}`
        : winPath(server) ? 'points at a Windows path' : null;
      if (!why) continue;
      disabled.add(name);
      added++;
      notes.push(`${rel}: MCP server ${name} ${why}, so it is disabled here`);
    }
    if (added) doc.disabledServers = [...disabled].sort();
  }
  return notes.length ? { bytes: Buffer.from(`${JSON.stringify(doc, null, 2)}\n`), notes } : { bytes, notes };
}

// toStoredForm(rel, bytes, { roots }): the capture-side inverse of forTarget's path move.
// Every string value that is absolute in either platform form and passes through a known
// capture root re-roots at SNAP_HOME, so a capture from Windows and one from a Linux
// worker store equal bytes. Values move, keys never. A move re-serializes exactly the
// bytes forTarget writes on install (JSON.stringify(doc, null, 2) plus a newline), so the
// round trip stays byte-stable; unparsable JSON or no move returns the input untouched.
/**
 * @param {string} rel
 * @param {Buffer} bytes
 * @param {{ roots: Set<string> }} targets
 * @returns {{ bytes: Buffer, notes: string[] }}
 */
export function toStoredForm(rel, bytes, { roots }) {
  if (!rel.endsWith('.json')) return { bytes, notes: [] };
  let doc;
  try {
    doc = JSON.parse(bytes.toString('utf8'));
  } catch {
    return { bytes, notes: [] }; // not JSON after all: stored as captured
  }
  let moved = 0;
  // Arbitrary parsed JSON in and out, so the recursive walk stays one type.
  /** @type {(v: any) => any} */
  const store = v => {
    if (typeof v === 'string') {
      if (!(WIN_PATH.test(v) || v.startsWith('/'))) return v;
      const parts = rootedParts(v, roots);
      if (!parts) return v;
      const next = posix.join(SNAP_HOME, ...parts);
      if (next === v) return v; // an identity move (a /root capture) never counts
      moved++;
      return next;
    }
    if (Array.isArray(v)) return v.map(store);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, store(x)]));
    return v;
  };
  doc = store(doc);
  if (moved) return { bytes: Buffer.from(`${JSON.stringify(doc, null, 2)}\n`), notes: [`${rel}: ${moved} path(s) stored under ${SNAP_HOME}`] };
  return { bytes, notes: [] };
}

// Repos use autocrlf; compare modulo CRLF so a checked-out copy and a machine copy never
// look different. latin1 maps bytes one-to-one, so non-UTF-8 files compare byte for byte.
/** @param {Buffer} bytes @returns {string} */
export const normText = bytes => bytes.toString('latin1').replaceAll('\r\n', '\n');

// omp stamps updatedAt in its marketplace registry on every catalog refresh, so a live
// registry drifts from the snapshot without a change of content; that drift is no conflict.
// install-user.mjs records these fingerprints of what it installed, so the same rules decide
// whether a machine file still holds that content.
/**
 * @param {string} rel
 * @param {Buffer} bytes
 * @returns {string}
 */
export function fingerprint(rel, bytes) {
  let text = normText(bytes);
  if (rel === 'omp/marketplaces.json') {
    try {
      text = JSON.stringify(JSON.parse(bytes.toString('utf8')), (k, v) => (k === 'updatedAt' ? undefined : v));
    } catch {
      // unparsable: its raw text is the content, so it differs from any parsable registry
    }
  }
  return createHash('sha256').update(text).digest('hex');
}

/** @param {string} rel @param {Buffer} machine @param {Buffer} snapshot @returns {boolean} */
export const sameContent = (rel, machine, snapshot) => fingerprint(rel, machine) === fingerprint(rel, snapshot);

// ---- Capture baselines (specs/capture-baseline.md) ----
// The capture scripts (sync-user.mjs, sync-projects.mjs) record, per machine, a fingerprint
// of the snapshot bytes each capture last wrote or adopted — the idea behind install-user's
// ~/.alate/installed.json. The next capture reads the record to separate a machine edit
// (captures) from a snapshot that changed elsewhere (projects: refresh the machine copy;
// user: keep the snapshot) and to refuse a two-sided change as a conflict instead of
// picking a side silently. The file lives outside the data repo (the workspace root's or
// the home's .alate dir), so a capture never dirties the repo it feeds. Values are
// fingerprint() hex strings keyed by the snapshot-relative path with '/' separators.
/** @param {string} root @param {string} rel @returns {Record<string, string> | null} Absent file: null. */
export function readBaselines(root, rel) {
  let raw;
  const path = join(root, rel); // the guarded helpers take paths absolute under root
  try {
    raw = readMachineFile(root, path);
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT') return null; // absent: no baseline yet
    throw err; // a link, a hard link, a moved file: the caller names the file and runs without baselines
  }
  if (raw === null) return null;
  // Corrupt content throws: the caller names the file and runs without baselines.
  const map = JSON.parse(raw.toString('utf8'));
  if (!map || typeof map !== 'object' || Array.isArray(map)) throw new Error('not a JSON object');
  return map;
}

// The record's key format: '<name>/<rel>' — a project name (captured-projects.json) or a
// capture item (captured-user.json) plus the file's snapshot-relative path, both safeRel
// shaped: at least one '/', and no empty, '.', '..' or '\' segment (safeRel normalizes
// backslashes away, so a stored key never holds one). A key outside the format can never
// be looked up by a reader (every reader keys on '<name>/<rel>'), so a write drops it
// instead of persisting content a planted record smuggled in (a linked-in server config
// holds apiKey/token keys).
/** @param {string} key @returns {boolean} */
const isBaselineKey = key => {
  const parts = key.split('/');
  return parts.length >= 2 && parts.every(p => p !== '' && p !== '.' && p !== '..' && !p.includes('\\'));
};

/** @param {string} root @param {string} rel @param {Record<string, string>} map @returns {void} */
export function writeBaselines(root, rel, map) {
  const sorted = Object.fromEntries(Object.entries(map).filter(([key]) => isBaselineKey(key)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  const path = join(root, rel); // the guarded helpers take paths absolute under root
  // Same-dir exclusive temp through the guarded writer, then rename: an in-place write
  // truncates the record when it fails (full disk, kill mid-write), and a truncated record
  // makes every later capture refuse genuine machine edits until a person deletes the file.
  // The guarded write refuses a link on the whole path below root; rename never follows a
  // link, so a record path swapped to a link in between is replaced, never written through.
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileInside(root, tmp, `${JSON.stringify(sorted, null, 2)}\n`, true);
  // Node has no renameat: re-check the dir identity right before the rename, so a swap
  // between the guarded write and the rename refuses instead of resolving through a
  // swapped-in link. The residual window is the two stats the check itself spans.
  const dir = dirname(path);
  assertDirIdentity(dir, dirIdentity(dir));
  renameSync(tmp, path);
}

// The top-level `hindsight` and `alate` blocks of .omp/agent/config.yml are deployment
// settings: the target's endpoints and credentials, never part of the portable user layer.
// sync-user.mjs drops them on capture; install-user.mjs re-appends the target's own. A block
// starts at a top-level hindsight:/alate: key (bare or quoted) and runs until the next
// top-level key; the BOM goes with it. Returns the lines outside those blocks (kept) and the
// dropped lines, both byte for byte; [...kept, ...dropped].join('\n') rebuilds the input.
// `tail` is true when the text ends inside a dropped block: the block then took the text's
// final line, and a terminator must go back on when the blocks are stripped off. Never log
// `dropped`: it holds credentials.
/**
 * @param {string} text
 * @returns {{ kept: string[], dropped: string[], tail: boolean }}
 */
export function splitDeploymentBlocks(text) {
  let excluded = false;
  /** @type {string[]} */
  const kept = [], dropped = /** @type {string[]} */ ([]);
  for (const line of text.replace(/^\uFEFF/, '').split('\n')) {
    if (/^\S/.test(line) && !line.startsWith('#'))
      excluded = /^(?:hindsight|alate|"(?:hindsight|alate)"|'(?:hindsight|alate)')[ \t]*:/.test(line);
    (excluded ? dropped : kept).push(line);
  }
  return { kept, dropped, tail: excluded };
}

// The text of a config without its deployment blocks, per the rule above: the kept lines,
// and the line end of the last kept line when a trailing block took it (`tail`). Capture and
// install-user both compare through this text, so they cannot disagree by one terminator.
// A file that holds only deployment blocks gives an empty text.
/**
 * @param {string} text
 * @returns {string}
 */
export function withoutDeploymentBlocks(text) {
  const { kept, tail } = splitDeploymentBlocks(text);
  const base = kept.join('\n');
  return base && tail ? `${base}\n` : base;
}

// The top-level `memory:` key's direct `backend:` entry of .omp/agent/config.yml is a
// deployment choice, not agent-layer content: the board derives the backend from the
// deployment (HINDSIGHT_API_URL or a saved Settings URL, mnemopi otherwise) and injects it
// into every omp spawn with a --config overlay. sync-user.mjs drops the entry on capture;
// install-user.mjs drops it from the snapshot before install, so a snapshot captured by an
// older alate still installs clean and the provisioned config.yml never carries the choice.
// The entry is the `backend:` line (bare or quoted key) at the mapping's child indent; a
// `backend:` deeper under `memory:` is other content and stays. When nothing else sits under
// `memory:`, the whole mapping goes, its interior comment and blank lines with it. A file can
// hold several top-level `memory:` keys (capture refuses that YAML, but install strips
// ungated snapshot bytes): every one is treated the same, so the strip is idempotent.
// Everything else stays byte for byte: `kept` and `dropped` hold the original lines in file
// order. `tail` is true when the text's end sits inside a block that had a drop;
// withoutMemoryBackend adds the terminator back only when the kept lines do not already end
// with one. Returns null when there is nothing to drop.
/**
 * @param {string} text
 * @returns {{ kept: string[], dropped: string[], tail: boolean } | null}
 */
export function splitMemoryBackend(text) {
  const MEMORY = /^(?:memory|"(?:memory)"|'(?:memory)')[ \t]*:/;
  const BACKEND = /^(?:backend|"(?:backend)"|'(?:backend)')[ \t]*:/;
  const lines = text.split('\n');
  const kept = [], dropped = [];
  let tail = false;
  for (let i = 0; i < lines.length;) {
    // A BOM can only sit on the text's first line, ahead of the key.
    if (!MEMORY.test(i === 0 ? lines[i].replace(/^\uFEFF/, '') : lines[i])) { kept.push(lines[i++]); continue; }
    let end = lines.length; // exclusive: the next top-level key, or the text's end
    for (let j = i + 1; j < lines.length; j++)
      if (/^\S/.test(lines[j]) && !lines[j].startsWith('#')) { end = j; break; }
    const block = lines.slice(i + 1, end);
    const first = block.find(line => line.trim() && !line.trimStart().startsWith('#'));
    const indent = first === undefined ? -1 : first.length - first.trimStart().length;
    /** @type {number[]} */
    const at = [];
    block.forEach((line, k) => {
      if (line.length - line.trimStart().length === indent && BACKEND.test(line.trimStart())) at.push(k);
    });
    if (!at.length) { kept.push(lines[i++]); continue; } // a childless memory:, or no direct backend entry
    if (block.some((line, k) => !at.includes(k) && line.trim() && !line.trimStart().startsWith('#'))) {
      kept.push(lines[i]); // the memory: key stays over its other children
      for (let k = i + 1; k < end; k++) (at.includes(k - i - 1) ? dropped : kept).push(lines[k]);
    } else {
      for (let k = i; k < end; k++) dropped.push(lines[k]); // the emptied mapping goes whole
    }
    tail = end === lines.length;
    i = end;
  }
  if (!dropped.length) return null;
  return { kept, dropped, tail };
}

// The text of a config without its top-level memory backend entry, per the rule above. A
// text that holds nothing else gives an empty text.
/**
 * @param {string} text
 * @returns {string}
 */
export function withoutMemoryBackend(text) {
  const split = splitMemoryBackend(text);
  if (split === null) return text;
  const base = split.kept.join('\n');
  if (!base || base.endsWith('\n')) return base;
  return split.tail ? `${base}\n` : base;
}

// The top-level `shellPath:` key and the direct `customDirectories:` entries under a
// top-level `skills:` key of .omp/agent/config.yml name the capture machine's own shell
// setup: an absolute path of that host (C:\...\pwsh.exe, C:/Users/<user>/...). Another
// platform's worker cannot use them, so sync-user.mjs drops both on capture, the same way
// the memory backend entry is dropped. `shellPath:` is machine content whole: the entry
// (key line and everything under it until the next top-level key) goes. A
// `customDirectories:` entry is the key line plus its value's region: the lines after it
// up to the first non-blank, non-comment line at or above the entry's indent that is not
// a `- ` sequence item (a block sequence may sit at the parent key's indent). A trailing
// comment is no value, so `customDirectories: # note` opens a block value like a bare key,
// and a comment inside the region goes with the entry. A value on the key line (a flow
// list, a tag, an anchor) still owns the deeper lines and items that follow it, so a flow
// list's continuation lines and a tagged sequence's items go too, but the blanks and
// comments after its last such line stay. A `customDirectories:` deeper under `skills:` is
// other content and stays. The `skills:` key line may carry a trailing comment. When
// nothing else sits under `skills:`, the whole mapping goes, its interior comment and
// blank lines with it. A file can hold several top-level `skills:` keys (capture refuses
// that YAML, but a reader strips ungated snapshot bytes): every one is treated the same,
// so the strip is idempotent. Flow-mapping forms (`skills: {...}`, `shellPath: {...}` with
// the value on the key line) and escaped key spellings are not omp's shape and stay: the
// fail-closed yamlProblems gate that capture and install run on the strip's result
// refuses them.
// Everything else stays byte for byte: `kept` and `dropped` hold the original lines in
// file order. `tail` is true when the text's end sits inside a region that had a drop;
// withoutHostPaths adds the terminator back only when the kept lines do not already end
// with one. Returns null when there is nothing to drop. With `shellPath: false` only the
// customDirectories entries go: install-user.mjs strips them from every snapshot, because
// the skill gates judge only the `skills`/`managed-skills` folders, so a directory that a
// hand-written snapshot names there would load skills that no gate saw.
/**
 * @param {string} text
 * @param {{ shellPath?: boolean }} [opts]
 * @returns {{ kept: string[], dropped: string[], tail: boolean } | null}
 */
export function splitHostPaths(text, { shellPath = true } = {}) {
  const SHELL = shellPath ? /^(?:shellPath|"(?:shellPath)"|'(?:shellPath)')[ \t]*:/ : /(?!)/;
  // Lines are '\n'-split, so a CRLF file's lines end in '\r'. The prefix anchors above and
  // below tolerate that, but this end-anchored one must too, or a CRLF config's skills
  // entry survives the strip whole.
  const SKILLS = /^(?:skills|"(?:skills)"|'(?:skills)')[ \t]*:(?:[ \t]+#.*)?[ \t]*\r?$/;
  const CUSTOM = /^(?:customDirectories|"(?:customDirectories)"|'(?:customDirectories)')[ \t]*:/;
  const lines = text.split('\n');
  const kept = [], dropped = [];
  let tail = false;
  for (let i = 0; i < lines.length;) {
    // A BOM can only sit on the text's first line, ahead of the key.
    const key = i === 0 ? lines[i].replace(/^\uFEFF/, '') : lines[i];
    const host = /^\S/.test(key) && !key.startsWith('#') && (SHELL.test(key) || SKILLS.test(key));
    if (!host) { kept.push(lines[i++]); continue; }
    let end = lines.length; // exclusive: the next top-level key, or the text's end
    for (let j = i + 1; j < lines.length; j++)
      if (/^\S/.test(lines[j]) && !lines[j].startsWith('#')) { end = j; break; }
    if (SHELL.test(key)) {
      for (let k = i; k < end; k++) dropped.push(lines[k]); // the whole entry is machine content
      tail = end === lines.length;
      i = end;
      continue;
    }
    const block = lines.slice(i + 1, end);
    const first = block.find(line => line.trim() && !line.trimStart().startsWith('#'));
    const indent = first === undefined ? -1 : first.length - first.trimStart().length;
    /** @type {number[]} */
    const at = [];
    block.forEach((line, k) => {
      if (line.length - line.trimStart().length === indent && CUSTOM.test(line.trimStart())) at.push(k);
    });
    if (!at.length) { kept.push(lines[i++]); continue; } // a skills mapping without a direct customDirectories entry
    const gone = new Set();
    for (const k of at) {
      gone.add(k);
      const rest = block[k].trimStart();
      const inline = rest.slice(rest.indexOf(':') + 1).replace(/(?:^|[ \t])#.*$/, '').trim();
      let stop = k + 1, lastNode = k; // the region's end (exclusive) and its last non-comment line
      for (; stop < block.length; stop++) {
        const l = block[stop];
        const t = l.trim();
        if (!t || t.startsWith('#')) continue;
        const ind = l.length - l.trimStart().length;
        if (ind > indent || (ind === indent && /^-([ \t]|$)/.test(l.trimStart()))) { lastNode = stop; continue; }
        break;
      }
      for (let e = k + 1; e < (inline ? lastNode + 1 : stop); e++) gone.add(e);
    }
    if (block.some((line, k) => !gone.has(k) && line.trim() && !line.trimStart().startsWith('#'))) {
      kept.push(lines[i]); // the skills: key stays over its other children
      for (let k = i + 1; k < end; k++) (gone.has(k - i - 1) ? dropped : kept).push(lines[k]);
    } else {
      for (let k = i; k < end; k++) dropped.push(lines[k]); // the emptied mapping goes whole
    }
    tail = end === lines.length;
    i = end;
  }
  if (!dropped.length) return null;
  return { kept, dropped, tail };
}

// The text of a config without the host shell keys, per the rule above. A text that holds
// nothing else gives an empty text.
/**
 * @param {string} text
 * @param {{ shellPath?: boolean }} [opts]
 * @returns {string}
 */
export function withoutHostPaths(text, opts) {
  const split = splitHostPaths(text, opts);
  if (split === null) return text;
  const base = split.kept.join('\n');
  if (!base || base.endsWith('\n')) return base;
  return split.tail ? `${base}\n` : base;
}

// Captured config can hold absolute paths into the capture home: catalogPath in
// .omp/marketplaces.json, MCP args, plugin paths. Layer mode re-roots every occurrence of
// `<home>/` to `<layer>/` while installing, so a turn pinned to a layer resolves the file
// under the path it expects. The rewrite fires only behind a boundary — a JSON string start
// (`"`), whitespace, or `:` — so a path fragment inside a longer word never changes.
// Byte-precise: a text without a boundary occurrence returns unchanged.
/**
 * @param {string} text
 * @param {string} home
 * @param {string} layer
 * @param {boolean} json True for JSON bytes: the inserted layer path takes the
 * JSON-escaped spelling, because a quote in the canonical layer name would
 * terminate the JSON string the occurrence sits in. A raw insertion stays
 * correct for YAML, where a quote inside a plain scalar is legal.
 * @returns {string}
 */
export function remapHomePaths(text, home, layer, json = false) {
  // The bytes can hold the JSON-escaped spelling of the home (a quote or a backslash
  // in the path escapes inside a JSON string — a quote-free `--home` alias can resolve
  // to a canonical directory whose name holds a quote), so both spellings remap, and
  // the inserted layer path takes the spelling of the occurrence it replaces. The
  // escaped pass runs first; a raw occurrence is never a substring of an escaped one.
  const raw = `${home.replace(/\/$/, '')}/`;
  const rawTo = `${layer.replace(/\/$/, '')}/`;
  const esc = raw.replace(/["\\]/g, '\\$&');
  const escTo = rawTo.replace(/["\\]/g, '\\$&');
  /** @param {string} text @param {string} from @param {string} to */
  const remap = (text, from, to) => {
    let out = '';
    let at = 0;
    for (;;) {
      const hit = text.indexOf(from, at);
      if (hit === -1) return out + text.slice(at);
      const before = hit === 0 ? '"' : text[hit - 1];
      if (before === '"' || /\s/.test(before) || before === ':') {
        out += text.slice(at, hit) + to;
        at = hit + from.length;
      } else {
        // Not a boundary: keep the occurrence verbatim and scan on behind it.
        out += text.slice(at, hit + from.length);
        at = hit + from.length;
      }
    }
  };
  // When the two spellings are the same (the common home without a quote or a
  // backslash) one pass must run: the layer directory lives under the home, so a
  // second pass would find the raw home again inside the just-inserted layer path
  // and double the layer prefix. With distinct spellings the escaped pass runs
  // first; its inserted text holds the escaped quote, so the raw pass cannot
  // re-match inside it.
  const to = json ? escTo : rawTo;
  return remap(esc === raw ? text : remap(text, esc, escTo), raw, to);
}

// Layer dirs are named `<commit>-<n>`; the next install continues the highest counter
// already on disk for its commit, starting at 1. BigInt, never Number: a planted
// `<commit>-9007199254740992` made Number + 1 round back onto the planted name.
/**
 * @param {string[]} names
 * @param {string} commit
 * @returns {bigint}
 */
export function nextLayerCounter(names, commit) {
  let next = 1n;
  for (const name of names) {
    const match = new RegExp(`^${commit}-(\\d+)$`).exec(name);
    if (match && BigInt(match[1]) >= next) next = BigInt(match[1]) + 1n;
  }
  return next;
}

// parseArgs(['--data','x','--force','pos'], ['--data','--home'], ['--force'], true)
//   -> { values: {'--data':'x'}, flags: Set(['--force']), positional: ['pos'] }
// Option names are dashed ('--data'); node:util keys strip the leading dashes.
/**
 * @param {string[]} argv
 * @param {string[]} [valued=[]]
 * @param {string[]} [flagged=[]]
 * @param {boolean} [allowPositionals=false]
 * @returns {ParsedArgs}
 */
export function parseArgs(argv, valued = [], flagged = [], allowPositionals = false) {
  /** @type {Record<string, { type: import('node:util').ParseArgsOptionsType, multiple?: false }>} */
  const options = {};
  for (const o of [...valued, ...flagged]) options[o.slice(2)] = { type: valued.includes(o) ? 'string' : 'boolean' };
  /** @type {{ values: Record<string, string | boolean | undefined>, positionals: string[] }} */
  let parsed;
  try {
    parsed = nodeParseArgs({ args: argv, options, strict: true, allowPositionals });
  } catch (err) {
    return die(`Usage error: ${/** @type {Error} */ (err).message}`);
  }
  /** @type {Record<string, string | undefined>} */
  const values = {};
  for (const o of valued) {
    if (parsed.values[o.slice(2)] !== undefined) {
      if (parsed.values[o.slice(2)] === '') die(`Usage error: ${o} needs a value`);
      values[o] = /** @type {string} */ (parsed.values[o.slice(2)]);
    }
  }
  const flags = new Set(flagged.filter(o => parsed.values[o.slice(2)]));
  return { values, flags, positional: parsed.positionals };
}

// checkDestination(root, dest): side-effect-free preflight for a file we are about to write.
// Throws when dest lexically escapes root, when a component below the explicitly chosen root
// is an existing symbolic link (root itself may be a chosen symlink), when dest exists as a
// directory or special file, when an ancestor is not a directory, or when dest is a
// multiply-linked file. ponytail: preflight is not a transaction — a race after the check
// can still mutate a swapped path (reads use readMachineFile below); add O_PATH/reopen-by-fd
// for writes if that threat becomes real.
/**
 * @param {string} root
 * @param {string} dest
 * @returns {void}
 */
export function checkDestination(root, dest) {
  const r = resolve(root);
  const d = resolve(dest);
  const rel = relative(r, d);
  // Only a parent traversal escapes; a child literally named '..notes.md' is fine.
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error(`Destination ${dest} is outside ${root}`);
  let cur = r;
  const parts = rel.split(sep);
  for (let i = 0; i < parts.length; i++) {
    cur = join(cur, parts[i]);
    const st = lstatSync(cur, { throwIfNoEntry: false });
    if (!st) continue;
    if (i < parts.length - 1) {
      if (st.isSymbolicLink()) throw new Error(`${cur} is a symbolic link below the chosen root ${root}`);
      if (!st.isDirectory()) throw new Error(`${cur} is not a directory`);
    } else if (!st.isFile()) {
      throw new Error(`${dest} exists and is not a regular file`);
    } else if (st.nlink > 1) {
      throw new Error(`${dest} has ${st.nlink} hard links; refusing to write it`);
    }
  }
}

// readMachineFile(root, path): checkDestination, then one read through a no-follow fd.
// Layer mode reads machine state out of the turn-writable live layer, and a check followed
// by a read by path lets a turn swap in a symlink in between. So the bytes come from the
// one fd whose fstat passed, and callers reuse them for every later use. O_NONBLOCK keeps a
// swapped-in FIFO from blocking the open. Returns null when path does not exist.
/**
 * @param {string} root
 * @param {string} path
 * @returns {Buffer | null}
 */
export function readMachineFile(root, path) {
  checkDestination(root, path);
  /** @type {number} */
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (err) {
    const code = /** @type {NodeJS.ErrnoException} */ (err).code;
    if (code === 'ENOENT') return null;
    if (code === 'ELOOP') throw Object.assign(new Error(`${path} is a symbolic link; the install refuses to follow it`), { code: 'ELOOP' });
    throw err;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error(`${path} exists and is not a regular file`);
    if (st.nlink !== 1) throw new Error(`${path} has ${st.nlink} hard links; refusing to read it`);
    // checkDestination's walk checked names; a parent directory swapped after it still
    // resolves the open elsewhere, so the fd's real path must be the checked one.
    if (process.platform === 'linux') {
      let opened = null;
      try { opened = readlinkSync(`/proc/self/fd/${fd}`); } catch { /* no /proc: skip this check */ }
      if (opened !== null && opened !== join(realpathSync(root), relative(resolve(root), resolve(path)))) {
        throw new Error(`${path} moved out of ${root} while it was read`);
      }
    }
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

// makeDirInside(root, dir, exclusive): create dir below root one component at a time. A
// recursive mkdir adopts an existing symlink to a directory and writes through it; this
// never adopts a symlink or a non-directory below root (root itself may be a chosen symlink).
// With exclusive, the last component must not exist yet, not even as a dangling link.
// shortcut: lstat after mkdir still leaves a swap race; Node has no openat/mkdirat.
/**
 * @param {string} root
 * @param {string} dir
 * @param {boolean} [exclusive=false]
 * @returns {void}
 */
export function makeDirInside(root, dir, exclusive = false) {
  const r = resolve(root);
  const rel = relative(r, resolve(dir));
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error(`Directory ${dir} is outside ${root}`);
  mkdirSync(r, { recursive: true });
  if (rel === '') return;
  const parts = rel.split(sep);
  let cur = r;
  for (let i = 0; i < parts.length; i++) {
    cur = join(cur, parts[i]);
    try {
      mkdirSync(cur);
    } catch (err) {
      if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'EEXIST') throw err;
      if (exclusive && i === parts.length - 1) throw new Error(`refusing: ${cur} already exists`);
    }
    const st = lstatSync(cur);
    if (st.isSymbolicLink()) throw new Error(`${cur} is a symbolic link below the chosen root ${root}`);
    if (!st.isDirectory()) throw new Error(`${cur} is not a directory`);
  }
}

// dirIdentity(dir) / assertDirIdentity(dir, id): a directory's device and inode. A path check
// never sees a directory that a turn renamed away and replaced (by a symlink or a fresh
// directory) after its creation; a pinned identity does. BigInt stats keep the inode exact.
/**
 * @param {string} dir
 * @returns {string}
 */
export function dirIdentity(dir) {
  const st = lstatSync(dir, { bigint: true });
  if (!st.isDirectory()) throw new Error(`${dir} is not a directory`);
  return `${st.dev}:${st.ino}`;
}

/**
 * @param {string} dir
 * @param {string} id
 * @returns {void}
 */
export function assertDirIdentity(dir, id) {
  const st = lstatSync(dir, { bigint: true, throwIfNoEntry: false });
  if (!st || !st.isDirectory() || `${st.dev}:${st.ino}` !== id) throw new Error(`refusing: ${dir} was replaced during the install`);
}

// O_NOFOLLOW refuses a symlink at the file leaf at open time (ELOOP), the race the
// checkDestination preflight leaves. Windows has no O_NOFOLLOW; `| undefined` adds nothing.
const WRITE_FLAGS = constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW;

// writeFileInside(root, dest, bytes, exclusive, pin, mode): the guarded write. Checks the pinned
// directory identity first, creates the missing dirs with makeDirInside (no symlink on the
// whole path below root), re-runs checkDestination right before the open, and opens with
// O_NOFOLLOW; with exclusive, O_EXCL refuses any existing dest instead of truncating it.
// `mode` applies at creation and is enforced on every write (fchmodSync on the open
// fd), so an existing dest never keeps a filesystem mode the index contradicts
// (specs/canonical-form.md). The explicit 0o644 default preserves today's behavior for
// regular files, where the old mode-less open landed on the kernel default
// 0666 & ~umask, typically 0644.
/**
 * @param {string} root
 * @param {string} dest
 * @param {string | Buffer} bytes
 * @param {boolean} [exclusive=false]
 * @param {{ dir: string, id: string } | null} [pin=null]
 * @param {number} [mode=0o644]
 * @returns {void}
 */
export function writeFileInside(root, dest, bytes, exclusive = false, pin = null, mode = 0o644) {
  if (pin) assertDirIdentity(pin.dir, pin.id);
  makeDirInside(root, dirname(dest));
  checkDestination(root, dest);
  const fd = openSync(dest, WRITE_FLAGS | (exclusive ? constants.O_EXCL : constants.O_TRUNC), mode);
  try {
    writeFileSync(fd, bytes);
    fchmodSync(fd, mode);
  } finally {
    closeSync(fd);
  }
}

// assertSourceInside(root, path): side-effect-free source guard for existing paths.
// Resolves both canonically and rejects escape (path === root is allowed).
/**
 * @param {string} root
 * @param {string} path
 * @returns {void}
 */
export function assertSourceInside(root, path) {
  const r = realpathSync.native(root);
  const p = realpathSync.native(path);
  const rel = relative(r, p);
  if (rel === '' || !(rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel))) return;
  throw new Error(`Source ${path} is outside ${root}`);
}

// isGitSegment(segment): the path-segment forms that reach a .git directory. Windows
// NTFS strips trailing dots and spaces from a name ('.git.' and '.git ' create .git),
// and the 8.3 short name of .git is GIT~<n> ('GIT~1/config' reaches .git/config), both
// without regard to case. The dashboard's safeRelPath refuses all of these segments, and
// the dashboard client mirrors that rule (web/app.js), because a written alias segment
// reaches the source tree's git config (ALAT-386). The import walk skips the exact '.git'
// and refuses the other forms (ALAT-410).
/**
 * @param {string} segment
 * @returns {boolean}
 */
export function isGitSegment(segment) {
  const trimmed = segment.replace(/[. ]+$/, '');
  return /^\.git$/i.test(trimmed) || /^git~\d+$/i.test(trimmed);
}

// safeRel(raw, label): normalize a manifest-relative path to the documented '/' separator
// and reject absolute/drive/UNC/parent/dot/empty segments. Throws for an invalid path;
// label prefixes the error (sync-projects.mjs passes 'projects.json: ...' labels).
/**
 * @param {string} raw
 * @param {string} label
 * @returns {string}
 */
export function safeRel(raw, label) {
  const norm = String(raw).replaceAll('\\', '/');
  if (norm === '') throw new Error(`${label}: empty path`);
  if (isAbsolute(norm) || /^[a-zA-Z]:/.test(norm) || norm.startsWith('//')) throw new Error(`${label}: absolute path ${raw}`);
  const parts = norm.split('/');
  if (parts.some(p => p === '' || p === '.' || p === '..')) throw new Error(`${label}: invalid segment in ${raw}`);
  return parts.join('/');
}

// Precedence: --data <dir> | --repo <owner/name[@ref]> (shallow clone; needs allowClone) |
// $ALATE_DATA | ../agent-data beside this checkout. Returns { dir, temp }.
/**
 * @param {ParsedArgs} args
 * @param {{ allowClone?: boolean }} [options]
 * @returns {DataDir}
 */
export function resolveDataDir(args, { allowClone = false } = {}) {
  const repo = args.values['--repo'];
  if (args.values['--data'] && repo) die('Pass either --data <dir> or --repo <owner/name[@ref]>, not both.');
  if (repo) {
    if (!allowClone) die('--repo needs a git clone; capture scripts run against a local checkout: pass --data <dir>.');
    return cloneData(repo);
  }
  const fallback = process.env.ALATE_DATA ? resolve(process.env.ALATE_DATA) : join(toolRoot, '..', 'agent-data');
  const dir = args.values['--data'] ? resolve(args.values['--data']) : fallback;
  if (!existsSync(dir)) {
    die(`No data dir at ${dir}\nPass --data <dir>, or --repo <owner/name[@ref]>, or set ALATE_DATA.`);
  }
  return { dir, temp: false };
}

// One GitHub host per board: ALATE_GITHUB_HOST (default github.com) and the values derived
// from it — the REST API base and the web base. Cloning a data repo reads them here, so the
// clone follows the host: github.com unchanged, <tenant>.ghe.com is Enterprise Cloud with
// data residency (API at api.<host>), any other host is Enterprise Server (API at
// <host>/api/v3).
export const GITHUB_HOST_ENV = 'ALATE_GITHUB_HOST';
export const DEFAULT_GITHUB_HOST = 'github.com';

// One label: never empty, never starts or ends with a hyphen. The dots are split off first.
const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

// The trust boundary for the host setting: total, never throws, one shared error. A scheme,
// path, port, whitespace, userinfo, query or fragment cannot survive the charset check, so a
// derived URL can never leave the configured host.
/**
 * @param {unknown} raw
 * @returns {GithubHost}
 */
export function parseGithubHost(raw) {
  /** @param {string} why @returns {string} */
  const error = why => `${GITHUB_HOST_ENV}: ${why} (use a bare hostname, for example ${DEFAULT_GITHUB_HOST} or acme.ghe.com)`;
  if (typeof raw !== 'string') return { error: error('must be a string') };
  if (raw === '') return { error: error('must not be empty') };
  if (/[^a-zA-Z0-9.-]/.test(raw)) return { error: error('must hold only letters, digits, dots and hyphens') };
  if (raw.length > 253) return { error: error('is longer than 253 characters') };
  const host = raw.toLowerCase();
  if (!host.split('.').every(label => LABEL_RE.test(label))) return { error: error('has an empty or misplaced label') };
  const isDefault = host === DEFAULT_GITHUB_HOST;
  // A *.ghe.com tenant serves its REST API on its own api.<host> name; Enterprise Server
  // keeps the classic /api/v3 path.
  const apiBase = isDefault ? `https://api.${DEFAULT_GITHUB_HOST}` : host.endsWith('.ghe.com') ? `https://api.${host}` : `https://${host}/api/v3`;
  return { host, isDefault, apiBase, webBase: `https://${host}` };
}

// The host of the data repo clone: the default when the setting is unset or blank.
/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {GithubHost}
 */
export function githubHost(env = process.env) {
  const raw = env[GITHUB_HOST_ENV];
  const parsed = raw === undefined || raw.trim() === '' ? parseGithubHost(DEFAULT_GITHUB_HOST) : parseGithubHost(raw);
  if (parsed.error) throw new Error(parsed.error);
  return parsed;
}

// --repo spec: an existing local path wins whole (so paths containing '@' work);
// otherwise <owner/name[@ref]>, <host>/owner/name[@ref] (any GitHub host: a bare
// hostname with a dot) or an https URL on such a host, where everything after the
// first '@' is the ref — owner/name cannot contain '@', so refs like feature@draft
// survive intact. host is '' for local paths and plain owner/name (the ambient
// ALATE_GITHUB_HOST decides), else the lowercased host. Returns null if unusable.
/**
 * @param {string} spec
 * @returns {DataSpec | null}
 */
export function parseDataSpec(spec) {
  if (existsSync(spec)) return { name: spec, ref: '', host: '' };
  const at = spec.indexOf('@');
  const head = at === -1 ? spec : spec.slice(0, at);
  const ref = at === -1 ? '' : spec.slice(at + 1);
  // github.com look-alikes ('github.com.evil', 'www.github.com') never count as hosts.
  /** @param {string} raw @returns {string | null} */
  const hostOf = raw => {
    if (!raw.includes('.')) return null;
    const parsed = parseGithubHost(raw);
    if (parsed.error) return null;
    if (parsed.host !== DEFAULT_GITHUB_HOST && ((/** @type {{ host: string }} */ (parsed)).host.startsWith('github.com.') || (/** @type {{ host: string }} */ (parsed)).host.endsWith('.github.com'))) return null;
    return /** @type {string} */ (parsed.host);
  };
  // URL form: https://<host>/<owner>/<name>[.git][/]
  const url = /^https:\/\/([^/@?#]+)\/([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(head);
  if (url) {
    const host = hostOf(url[1]);
    if (host === null) return null;
    const name = url[2];
    if (!/^[\w.-]+\/[\w.-]+$/.test(name) || name.split('/').some(n => n === '.' || n === '..' || n.startsWith('-'))) return null;
    return { name, ref, host };
  }
  // Three-segment form: <host>/<owner>/<name>
  const three = /^([^/@]+)\/([\w.-]+\/[\w.-]+)$/.exec(head);
  if (three && hostOf(three[1]) !== null) {
    const name = three[2];
    if (!/^[\w.-]+\/[\w.-]+$/.test(name) || name.split('/').some(n => n === '.' || n === '..' || n.startsWith('-'))) return null;
    return { name, ref, host: /** @type {string} */ (hostOf(three[1])) };
  }
  // Plain form: <owner>/<name>
  const name = head;
  if (!/^[\w.-]+\/[\w.-]+$/.test(name) || name.split('/').some(n => n === '.' || n === '..' || n.startsWith('-'))) return null;
  return { name, ref, host: '' };
}

// The host a data spec clones from: the spec's explicit host, else the ambient
// ALATE_GITHUB_HOST (github.com by default). Throws when the setting is invalid.
/**
 * @param {DataSpec} parsed
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function dataHost(parsed, env = process.env) {
  if (parsed.host) return parsed.host;
  return /** @type {string} */ (githubHost(env).host);
}

// The clone source: an existing local path passes through unchanged, anything else
// becomes an https URL on the resolved host. Throws when ALATE_GITHUB_HOST is invalid.
/**
 * @param {DataSpec} parsed
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function dataRepoUrl(parsed, env = process.env) {
  if (existsSync(parsed.name)) return parsed.name;
  return `https://${dataHost(parsed, env)}/${parsed.name}`;
}

// True when the spec is a file: URL: git resolves it against this machine's filesystem,
// so a clone reads local bytes like a local path does.
/**
 * @param {string} spec
 * @returns {boolean}
 */
export function isFileSpec(spec) {
  try { return new URL(spec).protocol === 'file:'; } catch { return false; }
}

// One classification of a repo-kind spec, shared by the /api/import key gate and
// resolveSource (the import, the dashboard writes' re-import and the boot import all
// resolve through resolveSource). 'local' means git reads this machine's filesystem: an
// existing path (parseDataSpec and the clone's own local-dir rule both key on the same
// existsSync against the process cwd), a file: URL, or a parsed spec whose name matches
// a local dir. Such a clone holds committed bytes the server user can read, and the
// requester may read none of them, so it needs the key like a path import. 'remote'
// means git fetches over https or ssh. null is a form this resolver cannot classify:
// the key gate refuses it and resolveSource rejects it as before.
/**
 * @param {string} spec
 * @returns {'local' | 'remote' | null}
 */
export function repoSpecKind(spec) {
  if (existsSync(spec) || isFileSpec(spec)) return 'local';
  const parsed = parseDataSpec(spec);
  if (parsed) {
    // The same drive/UNC and dot-name refusals resolveSource applied before the shared
    // verdict: a parsed form the resolver refuses classifies as null, never as remote.
    if (/^([A-Za-z]:[\\/]|\\\\)/.test(spec) || parsed.name.startsWith('.')) return null;
    // The clone builds its URL through remoteUrl, whose existsSync check decides local
    // versus remote for every parsed form; mirror it exactly.
    return existsSync(parsed.name) ? 'local' : 'remote';
  }
  // A URL spec parseDataSpec refuses never reaches a clone: resolveSource rejects the
  // form before any clone runs, so the key-free gate can pass it as remote.
  let url = null;
  try { url = new URL(spec); } catch { /* not a URL */ }
  if (url && (url.protocol === 'https:' || url.protocol === 'ssh:')) return 'remote';
  return null;
}

// Effective description text without a YAML dependency: plain scalars lose a trailing
// " #..." comment (YAML only starts a comment at whitespace-then-#), quoted values are
// unwrapped and must be non-blank, and |/>/|-/>- block scalars collect their indented lines.
/**
 * @param {string} front
 * @returns {string | null}
 */
export function descriptionText(front) {
  const m = /^description:[ \t]*(.*)$/m.exec(front);
  if (!m) return null;
  const rest = m[1].trim();
  if (/^[|>][+-]?$/.test(rest)) {
    const lines = [];
    for (const line of front.slice(m.index + m[0].length).split('\n').slice(1)) {
      if (line.trim() === '') continue;
      if (!/^[ \t]/.test(line)) break;
      lines.push(line.trim());
    }
    return lines.join(' ').trim() || null;
  }
  // Quoted scalar: must terminate on the same quote and may trail a comment; a quote
  // character inside (doubled for ', backslashed for ") stays part of the value.
  const qm = /^"((?:\\.|[^"\\])*)"\s*(?:#.*)?$/.exec(rest) ?? /^'((?:''|[^'])*)'\s*(?:#.*)?$/.exec(rest);
  if (qm) return qm[1].replace(/\\(.)/g, '$1').replace(/''/g, "'").trim() || null;
  // Plain scalar: a comment-only value is blank, and a comment starts at whitespace-then-#
  // (so 'C# tips' survives as YAML defines it).
  const text = /^#/.test(rest) ? '' : rest.replace(/\s+#.*$/, '');
  return text.trim() || null;
}

// Invisible characters smuggle instructions past human review ("Rules File Backdoor"): C0/C1
// controls except tab/LF/CR, Unicode format chars (zero-width, bidi overrides, tag characters,
// BOM), variation selectors. The one exception is normal emoji text: a text/emoji-style
// selector (U+FE0E/U+FE0F) right after an emoji or symbol code point, and a ZWJ (U+200D)
// joining two emoji code points with skin-tone modifiers or variation selectors between —
// a normal upstream skill bump carrying these must not stop every provision. Every other
// hit stays fatal.
const HIDDEN = /[\0-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F\p{Cf}\u{FE00}-\u{FE0F}\u{E0100}-\u{E01EF}]/gu;
const AFTER_EMOJI = /(?:\p{Extended_Pictographic}|\p{Symbol})$/u;
const IN_EMOJI_RUN = /\p{Extended_Pictographic}[\u{1F3FB}-\u{1F3FF}\u{FE0E}\u{FE0F}]*$/u;
const JOINS_EMOJI_RUN = /^[\u{1F3FB}-\u{1F3FF}\u{FE0E}\u{FE0F}]*\p{Extended_Pictographic}/u;

// The rule-content gate sync.mjs (data-root rules) and install-user.mjs (Markdown under
// omp/agent/rules/ in the user/ snapshot) share: one problem string per finding, an empty
// array installs. `frontmatter: false` scans only hidden characters — agent-context Markdown
// (AGENTS.md, README.md) gets the scan but is no rule. A line reports its first fatal hit.
/**
 * @param {string} label
 * @param {string} text
 * @param {{ frontmatter?: boolean }} [options]
 * @returns {string[]}
 */
export function ruleProblems(label, text, { frontmatter = true } = {}) {
  const problems = [];
  text.split('\n').forEach((line, i) => {
    HIDDEN.lastIndex = 0;
    let hit;
    while ((hit = HIDDEN.exec(line))) {
      const cp = /** @type {number} */ (hit[0].codePointAt(0));
      if (cp === 0xfe0e || cp === 0xfe0f) {
        if (AFTER_EMOJI.test(line.slice(0, hit.index))) continue;
      } else if (cp === 0x200d) {
        if (IN_EMOJI_RUN.test(line.slice(0, hit.index)) && JOINS_EMOJI_RUN.test(line.slice(hit.index + 1))) continue;
      }
      const codePoint = cp.toString(16).toUpperCase().padStart(4, '0');
      problems.push(`${label}:${i + 1}:${hit.index + 1}: hidden character U+${codePoint}`);
      break;
    }
  });
  if (frontmatter) {
    const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
    if (!front || !descriptionText(front[1])) problems.push(`${label}: needs frontmatter with a description`);
  }
  return problems;
}

// Skill metadata accepts indented scalars without changing the dashboard's description reader.
/**
 * @param {string} front
 * @param {string} key
 * @returns {string | null}
 */
function skillScalarText(front, key) {
  const match = new RegExp(`^${key}:[ \\t]*(.*)$`, 'm').exec(front);
  if (!match) return null;
  const rest = match[1].trim();
  const lines = [];
  for (const line of front.slice(match.index + match[0].length).split('\n').slice(1)) {
    if (!line.trim()) continue;
    if (!/^[ \t]/.test(line)) break;
    lines.push(line.trim());
  }
  if (/^[|>][+-]?(?:[ \t]+#.*)?$/.test(rest)) return lines.join(' ').trim() || null;
  const values = [rest, ...lines];
  const start = values.findIndex(line => line && !line.startsWith('#'));
  const scalar = start < 0 ? '' : values.slice(start).join(' ');
  if (/^["']/.test(scalar)) {
    const quoted = /^"((?:\\.|[^"\\])*)"\s*(?:#.*)?$/.exec(scalar)
      ?? /^'((?:''|[^'])*)'\s*(?:#.*)?$/.exec(scalar);
    if (!quoted) return null;
    let value;
    if (scalar.startsWith('"')) {
      try {
        value = JSON.parse(`"${quoted[1]}"`);
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        return null;
      }
    } else {
      value = quoted[1].replace(/''/g, "'");
    }
    return value.trim() ? value : null;
  }
  return scalar.replace(/\s+#.*$/, '').trim() || null;
}

// Every directory named so anywhere under a snapshot holds executable agent content.
export const SKILL_ROOT_NAMES = new Set(['skills', 'managed-skills']);

// Windows and macOS compare names without case (NTFS by upper case, APFS by case folding),
// so `Skills/` or `ſskills/` lands in the `skills/` root that omp reads. NTFS on the system
// volume also gives `managed-skills/` a `MANAGE~N` short name (8.3 name creation is on by
// default there) and resolves a write through the short name into the long folder, and
// case-insensitive HFS+ name comparison maps the Unicode default-ignorable code points to
// zero, so `skil\u200Cls` reads as `skills` (APFS keeps them, so there this is
// defense-in-depth). Win32 path normalization also strips trailing dots and spaces from a
// path element, so `skills.` writes into the live `skills/` root on Windows. A name that
// matches a root only that way is not a root to an exact match, so its skills would skip
// every skill gate. Returns the aliased root and the alias class, else null.

/** The Unicode Default_Ignorable_Code_Point ranges a filesystem comparison may ignore. */
const IGNORABLE_CODE_POINTS = /[\u00AD\u034F\u061C\u115F-\u1160\u17B4\u17B5\u180B-\u180D\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0\uFFF0-\uFFF8\u{1BCA0}-\u{1BCA3}\u{1D173}-\u{1D17A}\u{E0000}-\u{E0FFF}]/gu;

/** @typedef {'case variant' | '8.3 short name' | 'ignorable code point variant'} SkillRootAliasReason */

/**
 * @param {string} name
 * @returns {{ root: string, reason: SkillRootAliasReason } | null}
 */
export function skillRootAlias(name) {
  if (SKILL_ROOT_NAMES.has(name)) return null;
  /** @param {string} s */
  const fold = s => s.toUpperCase().toLowerCase();
  // Win32 strips trailing dots and spaces from a path element, so judge the name that a
  // Windows write would land on, never the raw name.
  const norm = name.replace(/[. ]+$/, '');
  const folded = fold(norm);
  if (SKILL_ROOT_NAMES.has(folded)) return { root: folded, reason: 'case variant' };
  const bare0 = norm.replace(IGNORABLE_CODE_POINTS, '');
  // A poison code point inserted inside the surrogate pair of an astral one splits the pair;
  // the halves rejoin once that insert is stripped, so strip until the name stops changing.
  let bare = bare0;
  for (;;) {
    const next = bare.replace(IGNORABLE_CODE_POINTS, '');
    if (next === bare) break;
    bare = next;
  }
  if (bare !== norm && SKILL_ROOT_NAMES.has(fold(bare))) return { root: fold(bare), reason: 'ignorable code point variant' };
  const short = /^([^~]{1,6})~\d+(?:\.[^.]*)?$/.exec(norm);
  if (short) for (const root of SKILL_ROOT_NAMES) if (root.startsWith(fold(short[1]))) return { root, reason: '8.3 short name' };
  return null;
}

// Directory names a snapshot walk never descends into: VCS and tooling residue, not content.
export const SKIP_DIRS = new Set(['.git', 'node_modules', '__pycache__']);

// Every directory named skills/ or managed-skills/ anywhere under a root holds executable
// agent content; each skill inside it goes to the scanner. A directory whose name only
// aliases a skill root (case variant `Skills/`, 8.3 short name `MANAGE~1/`,
// ignorable-code-point variant `skil\u200Cls/`, trailing-dot `skills./`) is collected into
// `aliases`, never descended into: the caller rejects it whole before any write. Every
// root-named entry, a planted symlink included, is recorded into `roots` when the caller
// passes one, and a symlinked root is never read: the caller guards the recorded roots
// (the dashboard's scan refuses one that realpaths outside the data repo). With `stats`,
// every regular file under the root is counted into stats.files — SKIP_DIRS included, so
// the count matches countFiles — and the skip set applies only to the skill walk, so one
// traversal serves a caller that needs both. Shared by the installer's plan walk and the
// dashboard inventory, so both see one skill universe.
/** @param {string} dir @param {string[]} [aliases] @param {string[]} [roots] @param {{ files: number }} [stats] @returns {string[]} */
export const collectSkillDirs = (dir, aliases = [], roots, stats) => {
  /** @type {string[]} */
  const found = [];
  // Stats-mode-only: counts every regular file under path, skip-set included, so the
  // count matches countFiles. It never collects: content inside a collected skill or a
  // skipped dir stays that dir's content, never a skill of its own.
  /** @param {string} path */
  const countAll = path => {
    if (!stats) return;
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      if (entry.isDirectory()) countAll(join(path, entry.name));
      else if (entry.isFile()) stats.files++;
    }
  };
  /** @param {string} path */
  const visit = path => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const isDir = entry.isDirectory();
      if (stats && entry.isFile()) { stats.files++; continue; }
      if (!isDir) {
        // A symlink named like a skill root is still recorded for the caller's guard;
        // every other non-directory is skipped.
        if (roots && SKILL_ROOT_NAMES.has(entry.name)) roots.push(join(path, entry.name));
        continue;
      }
      const child = join(path, entry.name);
      if (SKIP_DIRS.has(entry.name)) { countAll(child); continue; }
      if (SKILL_ROOT_NAMES.has(entry.name)) {
        if (roots) roots.push(child);
        for (const skill of readdirSync(child, { withFileTypes: true })) {
          if (skill.isDirectory()) {
            if (!SKIP_DIRS.has(skill.name)) found.push(join(child, skill.name));
            if (stats) countAll(join(child, skill.name));
          } else if (stats && skill.isFile()) stats.files++;
        }
      } else if (skillRootAlias(entry.name)) {
        aliases.push(child);
        if (stats) countAll(child);
      } else visit(child);
    }
  };
  visit(dir);
  return found;
};

/**
 * @param {string} label
 * @param {string} text
 * @returns {string[]}
 */
export function skillProblems(label, text) {
  const problems = ruleProblems(label, text, { frontmatter: false });
  const opening = /^---\r?\n/.exec(text);
  const rest = opening ? text.slice(opening[0].length) : '';
  const closing = /^---(?:\r?\n|(?![\s\S]))/m.exec(rest);
  if (!opening || !closing) {
    problems.push(`${label}: needs complete frontmatter at byte 0`);
    return problems;
  }
  const front = rest.slice(0, closing.index).replace(/\r\n/g, '\n');
  const name = skillScalarText(front, 'name');
  if (!name) problems.push(`${label}: needs a non-empty name`);
  else if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) problems.push(`${label}: name must match ^[a-z0-9][a-z0-9-]*$`);
  if (!skillScalarText(front, 'description')) problems.push(`${label}: needs a non-empty description`);
  return problems;
}

// Redact every credential shape git could echo back: raw token, URL-encoded form,
// and the base64 basic-auth credential. Longest first so compound forms win.
/**
 * @param {string} text
 * @param {string | undefined} token
 * @returns {string}
 */
export function redactSecrets(text, token) {
  if (!token) return text;
  const encoded = encodeURIComponent(token);
  const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
  return [basic, encoded, token].reduce((t, s) => t.replaceAll(s, '***'), text);
}

// Allowlisted child environment for every process the server starts (provision scripts and
// git): keeps ALATE_API_KEY and every other secret inside the server process. Children and
// their children never see it. NODE_USE_ENV_PROXY crosses so provision children inherit the
// flag and their fetches honor the proxy too.
export const CHILD_ENV_KEYS = ['PATH', 'HOME', 'USERPROFILE', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL', 'TZ', 'SystemRoot', 'SystemDrive', 'ComSpec', 'PATHEXT', 'PI_CODING_AGENT_DIR', 'ALATE_LAYER', 'ALATE_DATA', 'ALATE_KEEP_TEMP', 'SKILLSPECTOR_BIN', 'SKILLSPECTOR_VENV', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'NODE_USE_ENV_PROXY', 'http_proxy', 'https_proxy', 'no_proxy'];
/** @returns {NodeJS.ProcessEnv} */
export function childEnv() {
  /** @type {NodeJS.ProcessEnv} */
  const env = {};
  for (const key of CHILD_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('ALATE_TEST_')) env[key] = process.env[key];
  }
  return env;
}

// Env for every git child of the server: the allowlisted child env, no prompts, and no
// global or system git config. Worker turns share the server's HOME (compose mounts
// home:/root), so ~/.gitconfig and ~/.config/git/config are turn-writable: a url rewrite,
// hooksPath, fsmonitor or credential helper there must never run beside the data-repo
// token. Repo-local config and hooks still apply (a path source is the user's own tree).
// ALATE_TEST_GIT_CONFIG_GLOBAL lets the test suite map https hosts onto fixture remotes.
/** @returns {NodeJS.ProcessEnv} */
export function serverGitEnv() {
  return { ...childEnv(), GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_GLOBAL: process.env.ALATE_TEST_GIT_CONFIG_GLOBAL || '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    // A stalled https remote or proxy aborts: under 1 byte/s for 15 s. curl applies the
    // pair on every http transport (git's own documented env channel), so GIT_CONFIG_GLOBAL
    // =/dev/null cannot stop it; local-path remotes ignore the http settings.
    GIT_HTTP_LOW_SPEED_LIMIT: '1', GIT_HTTP_LOW_SPEED_TIME: '15' };
}

// Build the git auth environment on top of base (process.env for the CLI, serverGitEnv()
// plus a protocol allowlist for the server). Auth rides in per-process git config
// environment (http.https://<hostname>/.extraheader keyed by the clone URL's
// own host), never in the URL: no token can reach argv or the cloned repo's
// .git/config. The token rides only to the configured host (ALATE_GITHUB_HOST,
// github.com by default); a clone URL on any other host gets no auth. An
// invalid host setting fails closed the same way. file://, http:// and local
// paths get no auth. Prompts are off so a missing token on a private repo
// fails fast instead of hanging.
/**
 * @param {string} url
 * @param {string | undefined} token
 * @param {NodeJS.ProcessEnv} [base=process.env]
 * @returns {NodeJS.ProcessEnv}
 */
export function gitAuthEnv(url, token, base = process.env) {
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...base, GIT_TERMINAL_PROMPT: '0' };
  // Alate owns runtime Git entries, including stale indexes, before any auth branch.
  for (const key of Object.keys(env)) {
    if (key === 'GIT_CONFIG_COUNT' || /^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(key)) delete env[key];
  }
  let parsed;
  try { parsed = new URL(url); } catch { return env; }
  let configured;
  try { configured = githubHost().host; } catch { return env; }
  if (!token || parsed.protocol !== 'https:' || parsed.hostname !== configured || parseGithubHost(parsed.hostname).error) return env;
  env.GIT_CONFIG_COUNT = '1';
  env.GIT_CONFIG_KEY_0 = `http.https://${parsed.hostname}/.extraheader`;
  env.GIT_CONFIG_VALUE_0 = `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;
  return env;
}

// --config pins LF in the clone (checkout and later commits): a host with core.autocrlf=true
// would otherwise check out CRLF, and SkillSpector baselines fingerprint the repo's LF bytes.
/**
 * @param {string} url
 * @param {string} ref
 * @param {string | undefined} token
 * @param {string} dir
 * @param {NodeJS.ProcessEnv} [base=process.env]
 * @returns {{ args: string[], env: NodeJS.ProcessEnv }}
 */
export function cloneCommand(url, ref, token, dir, base = process.env) {
  const args = ['clone', '--quiet', '--depth', '1', '--config', 'core.autocrlf=false', '--config', 'core.eol=lf', ...(ref ? ['--branch', ref] : []), url, dir];
  const env = gitAuthEnv(url, token, base);
  return { args, env };
}

/**
 * @param {string} spec
 * @returns {DataDir}
 */
function cloneData(spec) {
  const parsed = parseDataSpec(spec);
  if (!parsed) return die(`--repo must be <owner/name[@ref]>, <host>/owner/name[@ref] or an existing path, got: ${spec}`);
  const { name, ref } = parsed;
  let url;
  try { url = dataRepoUrl(parsed); } catch (e) { return die(/** @type {Error} */ (e).message); }
  const token = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN;
  const dir = mkdtempSync(join(tmpdir(), 'alate-data-'));
  const { args, env } = cloneCommand(url, ref, token, dir);
  const git = spawnSync('git', args, { env, stdio: ['ignore', 'inherit', 'pipe'], encoding: 'utf8' });
  if (git.status !== 0) {
    rmSync(dir, { recursive: true, force: true }); // our own fresh temp dir only
    const stderr = redactSecrets(git.stderr ?? '', token).trim();
    die(`git clone failed for ${name}${ref ? `@${ref}` : ''}${stderr ? `:\n${stderr}` : ''}`);
  }
  return { dir, temp: true };
}

/**
 * @param {DataDir} data
 * @returns {void}
 */
export function cleanupData(data) {
  if (data.temp && !keepTemp()) rmSync(data.dir, { recursive: true, force: true });
}

// Shapes of real credentials (codeguard-1-hardcoded-credentials), not words: docs that only mention
// keys still sync. Shared by the capture scripts (sync-user.mjs, sync-projects.mjs); mirrored by
// skills/create-data-repo/scan-secrets.mjs, which stays import-free and keeps its list in step.
/** @type {[string, RegExp][]} */
export const SHAPES = [
  ['AWS access key', /\b(?:AKIA|ASIA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA)[0-9A-Z]{16}\b/],
  ['GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_\w{22,})/],
  ['API key', /\b(?:sk-(?=[\w-]*\d)[\w-]{20,}|[spr]k_(?:live|test)_[A-Za-z0-9]{16,})/],
  ['Google API key', /\bAIza[\w-]{35}/],
  ['Slack token', /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ['JWT', /\beyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]{10,}/],
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----\s+[A-Za-z0-9+/]{40}/],
  ['password in a URL', /\b[a-z][\w+.-]*:\/\/[^\s:/@'"`]+:(?![$<{%*])[^\s/@'"`]+@/i],
];

/** @param {string} text @param {number} index @returns {number} */
export const lineOf = (text, index) => text.slice(0, index).split('\n').length;

// Supported config.yml syntax, fail closed: a single block-style document of one-line `key: value`
// entries — plain or quoted scalars, comments, blank lines, nested mappings and sequences. YAML decodes
// spellings the raw bytes don't contain ("api\u004bey" is the key apiKey), so a construct this scanner
// cannot decode exactly — escapes in double-quoted scalars, anchors, aliases, flow collections, block
// scalars, tags, complex keys, merge keys, directives, multi-document files — refuses the run instead
// of being scanned raw (see README). Line-based readers of the file (the capture and install strips)
// see LF and CRLF line ends only and a root mapping at column 0, so a CR-only line break and an
// indented root mapping, both valid YAML, refuse too. Complements the per-key value scan in
// sync-user.mjs, which judges the values of secret-named keys: this contract keeps every key's
// spelling identical to its raw bytes.
const YAML_NODE_INDICATORS = new Set(('&*!%@?[{}],|>' + '`').split(''));
/**
 * @param {string} text
 * @param {string} rel
 * @returns {string[]}
 */
export const yamlProblems = (text, rel) => {
  /** @type {string[]} */
  const issues = [];
  let docStarted = false, rootSeen = false;
  text.split('\n').forEach((line, i) => {
    /** @param {string} why */
    const bad = why => issues.push(`~/${rel}:${i + 1}: unsupported YAML syntax (${why}); keep ${rel} one-line block style`);
    if (/\r./.test(line)) bad('line break other than LF or CRLF');
    const content = i === 0 ? line.replace(/^\uFEFF/, '') : line;
    if (!rootSeen && content.trim() && !content.trimStart().startsWith('#') && !/^\s*---\s*$/.test(content)) {
      rootSeen = true;
      if (/^[ \t]/.test(content)) bad('indented root mapping');
    }
    if (/^\s*%/.test(line)) return bad('directive');
    if (/^\s*\.\.\.\s*$/.test(line)) return bad('end-of-document marker');
    if (/^\s*---\s*$/.test(line)) {
      if (i === 0 && !docStarted) { docStarted = true; return; }
      return bad('multi-document file');
    }
    // nodeStart: a key/value node may begin at this character (line start, after ": " or after "- ").
    let quote = null, nodeStart = true;
    for (let c = 0; c < line.length; c++) {
      const ch = line[c];
      if (quote === '"') {
        if (ch === '\\') return bad('escape in a double-quoted scalar');
        if (ch === '"') { quote = null; nodeStart = false; }
        continue;
      }
      if (quote === "'") {
        if (ch === "'") { if (line[c + 1] === "'") c++; else { quote = null; nodeStart = false; } }
        continue;
      }
      if (ch === '#' && (c === 0 || /\s/.test(line[c - 1]))) break; // comment: the rest of the line is prose
      if (ch === '"' || ch === "'") { nodeStart = false; quote = ch; continue; }
      if (/\s/.test(ch)) continue;
      if (ch === ':' && (c + 1 === line.length || /\s/.test(line[c + 1]))) { nodeStart = true; continue; }
      if (ch === '-' && nodeStart && (c + 1 === line.length || /\s/.test(line[c + 1]))) continue;
      if (nodeStart) {
        if (ch === '<' && line[c + 1] === '<') return bad('merge key');
        if (YAML_NODE_INDICATORS.has(ch)) return bad(`node indicator "${ch}"`);
        nodeStart = false;
      }
    }
    if (quote) return bad('quoted scalar spans lines');
  });
  return issues;
};

// Root Markdown that is agent context, never a rule: the hidden-character scan applies,
// the rule frontmatter gate does not, and neither file is installed by sync.mjs.
export const NOT_RULES = new Set(['AGENTS.md', 'README.md']);

// ---- Per-item provisioning (specs/provision-item-by-item.md) ----
// The provisioning scripts report one result per item and install every item that
// passed; only failed items stay out. sync.mjs and install-user.mjs share the item
// keys, the results-file protocol, and the origin gate here.

// Environment variable holding the absolute results-file path. The server sets it per
// child; a direct CLI run without it just prints the human output.
export const PROVISION_ENV = 'ALATE_PROVISION_RESULTS';

// Atomic, mode-0600 write of one run's per-item results. An unwritable path is a
// diagnostics loss, not a provisioning failure: warn and let the run's exit code stand
// (the server reads no results then and fails closed).
/**
 * @param {string} path
 * @param {{ fatal: boolean, error: string | null, items: unknown[], lostSkills?: number }} payload
 * @returns {void}
 */
export function writeProvisionResults(path, payload) {
  try {
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, path);
  } catch (err) {
    console.error(`could not write the per-item results file (${/** @type {Error} */ (err).message ?? err}); the caller reads no per-item results from this run`);
  }
}

// One content-gate problem line ("b.md:6:5: hidden character U+200B") split into the
// status summary fields: the gate rule that fired and where. A problem without a
// position ("needs frontmatter with a description") keeps the label as the position.
/**
 * @param {string} problem
 * @returns {{ rule: string, at: string | null }}
 */
export function describeProblem(problem) {
  const m = /^(.*?):(\d+):(\d+): (.+)$/.exec(problem);
  if (m) return { rule: m[4], at: `${m[1]}:${m[2]}:${m[3]}` };
  const i = problem.indexOf(': ');
  return i >= 0 ? { rule: problem.slice(i + 2), at: problem.slice(0, i) } : { rule: problem, at: null };
}

// The pinned scanner prints findings as "  HIGH: SC2 - External Script Fetching..."
// followed by "    Location: SKILL.md:7". The first finding supplies the per-item
// status summary; the full report travels alongside it.
/**
 * @param {string} report
 * @returns {{ rule: string | null, at: string | null }}
 */
export function describeScanReport(report) {
  const rule = /^[^\S\n]*[A-Z]+: ([A-Z]+\d+) -/m.exec(report)?.[1] ?? null;
  const loc = /^[^\S\n]*Location: (\S+):(\d+)$/m.exec(report);
  return { rule, at: loc ? `${loc[1]}:${loc[2]}` : null };
}

// The upstreams.json path glob of the origin gate, shared with the dashboard create path
// (specs/index-create-delete.md) so "covered" means the same thing in both places.
// ponytail: hand-rolled glob, only **, *, ? (no {} alternation / character classes); switch to a glob lib if upstreams.json ever needs them.
/** @param {string} pat @returns {RegExp} */
export const originGlob = pat => new RegExp('^' + pat.replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('**', '\0').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]').replaceAll('\0', '.*') + '$');

// Foreign agent-layer manifests (specs/foreign-agent-manifests.md): the Codex plugin
// convention stores agent-controlling manifests under ~/.agents — the marketplace
// catalogs, one .codex-plugin/plugin.json per plugin, plugin-level hooks.json and
// .mcp.json files. The origin gate's universe never sees them, so the install walk
// gives each one its own per-item structure gate. Matching is case-insensitive: a
// case-variant name still resolves as the manifest on a case-insensitive target
// (Windows, macOS), so an exact-name match would leave it ungated. plugin.json
// matches only inside a .codex-plugin/ directory. A file inside a skill directory
// stays with its skill item and its gates; a file DIRECTLY inside a skill root
// belongs to no skill directory, so it still gets this gate.

/** @param {unknown} v @returns {string} A short type name for a problem's why text. */
const manifestTypeName = v => (v === null ? 'null' : Array.isArray(v) ? 'an array' : typeof v);

// One shell command line parsed into words the way a POSIX shell splits it. Quotes
// concatenate into the running word (`./a"b c"d` is one word `./ab cd`), so a quoted
// path with a space is judged as the whole path, never as fragments, and a quote
// boundary inside a path cannot hide the path the shell opens. Backslash rules follow
// the quoting context: unquoted `\x` escapes x (a trailing `\` stays), single quotes
// keep every byte literal, double quotes escape only $ ` " \ and drop `\` before a
// newline. An unquoted operator (| & ; < > and their pairs) ends the word and stands
// for itself, so a redirection target becomes a word of its own — the gate judges the
// path the shell opens, not a fragment of one token. Each word carries whether it is
// a redirection target: the shell opens that name in the working directory, so it is
// a local path reference even without a separator.
/** @param {string} command @returns {{ text: string, raw: string | null, redirect: boolean }[]} */
const commandWords = command => {
  /** @type {{ text: string, raw: string | null, redirect: boolean }[]} */
  const words = [];
  let word = '';
  let raw = '';
  let inWord = false;
  let redirect = false;
  let i = 0;
  const flush = () => {
    if (inWord) words.push({ text: word, raw: raw === word ? null : raw, redirect });
    word = '';
    raw = '';
    inWord = false;
    redirect = false;
  };
  while (i < command.length) {
    const c = command[i];
    if (c === '\\') {
      const next = command[i + 1];
      if (next === '\n') { i += 2; continue; } // line continuation
      word += next ?? '\\';
      raw += `\\${next ?? ''}`;
      inWord = true;
      i += 2;
      continue;
    }
    if (c === "'") {
      const end = command.indexOf("'", i + 1);
      const stop = end === -1 ? command.length : end;
      const seg = command.slice(i + 1, stop);
      word += seg;
      raw += seg;
      inWord = true;
      i = stop + 1;
      continue;
    }
    if (c === '"') {
      i += 1;
      for (;;) {
        if (i >= command.length) break;
        const d = command[i];
        if (d === '"') { i += 1; break; }
        if (d === '\\' && ['$','`','"','\\'].includes(command[i + 1])) { word += command[i + 1]; raw += `\\${command[i + 1]}`; i += 2; continue; }
        if (d === '\\' && command[i + 1] === '\n') { i += 2; continue; }
        word += d;
        raw += d;
        i += 1;
      }
      inWord = true;
      continue;
    }
    if (/\s/.test(c)) { flush(); i += 1; continue; }
    if ('|&;<>'.includes(c)) {
      flush();
      const pair = command.slice(i, i + 2);
      if (['>>','<<','&&','||',';&',';;','<&','>&','>|'].includes(pair)) { words.push({ text: pair, raw: null, redirect: false }); i += 2; }
      else { words.push({ text: c, raw: null, redirect: false }); i += 1; }
      redirect = c === '<' || c === '>' || pair === '>>' || pair === '<<' || pair === '<&' || pair === '>&' || pair === '>|';
      continue;
    }
    word += c;
    raw += c;
    inWord = true;
    i += 1;
  }
  flush();
  return words;
};

// Manifest path values read as separators on both platforms: backslashes normalize to
// slashes first, so one form check covers POSIX and Windows targets — a Windows-rooted
// spelling (\usr\share\evil, \..\evil) can never pass as a plain name. After
// normalization: absolute is a leading / (POSIX, Windows current-drive root, UNC
// collapsed), a drive letter with or without a root separator (C:evil resolves against
// the drive's current directory, so it is never a plain relative name), or a UNC
// prefix. A value is a path reference when its slash form carries a separator anywhere
// (a directory prefix without a leading dot is still a path into the tree) or takes
// the drive form.
/** @param {string} p @returns {string} */
const manifestSlash = p => p.replaceAll('\\', '/');
const MANIFEST_ABSOLUTE = /^(?:\/|[A-Za-z]:|\\\\)/;
/** @param {string} norm A slash-normalized value. @returns {boolean} */
const isManifestPathRef = norm => norm.includes('/') || /^[A-Za-z]:/.test(norm);

/**
 * The foreign manifest kind of a snapshot rel, or null when the rel is no manifest:
 * 'marketplace' (marketplace.json, api_marketplace.json), 'plugin'
 * (.codex-plugin/plugin.json), 'hooks' (hooks.json), 'mcp' (.mcp.json).
 * @param {string} rel Snapshot rel under user/.
 * @returns {'marketplace' | 'plugin' | 'hooks' | 'mcp' | null}
 */
export function manifestKind(rel) {
  const segs = rel.toLowerCase().split('/');
  if (segs[0] !== SNAP_AGENTS_DIR) return null;
  // Two segments must follow the skill root (the skill dir plus the file) for the file
  // to belong to a skill item; `agents/skills/hooks.json` belongs to no skill and is
  // gated here like any other manifest.
  const skillIdx = segs.findIndex(s => s === 'skills' || s === 'managed-skills');
  if (skillIdx >= 0 && segs.length - skillIdx >= 3) return null;
  const name = segs[segs.length - 1];
  if (name === 'plugin.json') return segs.length >= 3 && segs[segs.length - 2] === '.codex-plugin' ? 'plugin' : null;
  if (name === 'marketplace.json' || name === 'api_marketplace.json') return 'marketplace';
  if (name === 'hooks.json') return 'hooks';
  if (name === '.mcp.json') return 'mcp';
  return null;
}

/**
 * Structure gate over one foreign manifest (specs/foreign-agent-manifests.md). Reads
 * post-forTarget bytes, so a stored absolute capture form has already re-rooted and
 * rejects as `is not relative`. Relative paths resolve from the manifest's own
 * directory inside the containment root — the file's directory for marketplace and
 * hooks, the plugin directory (the parent of .codex-plugin/) for plugin.json — and the
 * containment boundary is the root, not the agents root: the caller passes the root
 * the file actually lands in (the home for an in-place install, the new layer
 * directory in layer mode), so a link that exists only beside the installed tree
 * cannot change the verdict and the bytes judged are the bytes installed. Every
 * problem carries its rule name and the JSON location
 * inside the file, never a line number; the two parse problems have no location (at
 * null), and a missing key reports at the key's own location. A problem's why text
 * stays raw: the caller fronts every problem with its item's own label, like the
 * existing gates do. Hooks command entries
 * enumerate as items of their own under the "Event[outer]/inner" id the quoted
 * item-key suffix uses, whatever their verdict.
 * @param {'marketplace' | 'plugin' | 'hooks' | 'mcp'} kind
 * @param {string} label The item key the problem text fronts.
 * @param {string} rel The snapshot rel under user/.
 * @param {Buffer} bytes The file bytes exactly as they install.
 * @param {string} root The containment root the file lands in: the install home for an
 * in-place install, the new layer directory in layer mode.
 * @returns {{ problems: { rule: string, at: string | null, why: string }[], entries: { id: string, problems: { rule: string, at: string | null, why: string }[] }[] }}
 */
export function manifestProblems(kind, label, rel, bytes, root) {
  /** @type {{ rule: string, at: string | null, why: string }[]} */
  const problems = [];
  /** @type {{ id: string, problems: { rule: string, at: string | null, why: string }[] }[]} */
  const entries = [];
  // The why text stays raw: the caller fronts every problem with its item's own label.
  /** @param {string} rule @param {string | null} at @param {string} why */
  const fileProblem = (rule, at, why) => problems.push({ rule, at, why });
  /** @param {{ id: string, problems: { rule: string, at: string | null, why: string }[] }} entry @param {string} rule @param {string | null} at @param {string} why */
  const entryProblem = (entry, rule, at, why) => entry.problems.push({ rule, at, why });
  // The root directory each kind resolves its relative paths from: the file's own
  // directory for marketplace, hooks and mcp, the plugin directory (the parent of
  // .codex-plugin/) for plugin.json and its interface assets.
  const baseDir = join(root, `.${kind === 'plugin' ? dirname(dirname(rel)) : dirname(rel)}`);
  // One fail-closed canonical resolution for every path the gate judges — root, base,
  // and target alike: the realpath of the deepest existing ancestor with the missing
  // tail appended by text, or null on ANY error. An unresolvable path (a dangling or
  // looping symlink, a permission wall, a NUL byte that lstat rejects before any
  // lookup) fails closed, because a write through it could land anywhere while the
  // text stays inside; a component that simply does not exist (a leaf the install
  // creates later) resolves by text. Canonicalizing the root itself keeps a fresh
  // in-place home below a symlinked parent from false-escaping: the comparison then
  // runs between two spellings of the same tree.
  /** @param {string} p @returns {string | null} */
  const canonPath = p => {
    try {
      let cur = p;
      const tail = [];
      for (;;) {
        const st = lstatSync(cur, { throwIfNoEntry: false });
        if (st === undefined) { const up = dirname(cur); if (up === cur) return p; tail.push(basename(cur)); cur = up; continue; }
        return join(realpathSync(cur), ...tail.reverse());
      }
    } catch { return null; }
  };
  const realBase = canonPath(baseDir) ?? baseDir;
  const realRoot = canonPath(root) ?? root;
  // Segment-wise containment against the real root, judged on BOTH readings of the
  // value: the platform reading (a backslash can be part of a POSIX name, and Node
  // resolves it so) and the slash-normalized reading (the same bytes install on a
  // Windows target, where the backslashes are separators). The value escapes when
  // either reading escapes; a home child named `..assets` is relative text that starts
  // with two dots but is not a parent segment, so it passes.
  // A `..` segment resolves against the directory the previous component
  // RESOLVED to — a symlinked component is followed first and the `..`
  // climbs from its target — which path.resolve's textual normalization
  // cannot see: `link/../..` cancels `link` textually and never opens it.
  // The walk applies each segment the way the kernel would, then resolves
  // the result fail-closed; a `..` on a path whose prefix cannot be
  // real-pathed falls back to the textual parent (the component never
  // existed, so no link hides there), and an unresolvable loop fails
  // closed.
  /** @param {string} start @param {string} value @returns {string | null} */
  const walkLikeKernel = (start, value) => {
    let cur = start;
    for (const seg of value.split('/')) {
      if (seg === '' || seg === '.') continue;
      if (seg === '..') {
        try { cur = dirname(realpathSync(cur)); }
        catch (err) { if (/** @type {{code?: string}} */ (err).code === 'ENOENT') cur = dirname(cur); else return null; }
        continue;
      }
      cur = join(cur, seg);
    }
    return canonPath(cur);
  };
  /** @param {string} value @returns {boolean} True when value resolves outside the root on either reading. */
  const escapesRoot = value => {
    const readings = manifestSlash(value) === value ? [value] : [value, manifestSlash(value)];
    for (const reading of readings) {
      const target = walkLikeKernel(isAbsolute(reading) ? '/' : realBase, reading);
      if (target === null) return true;
      const r = relative(realRoot, target);
      if (r === '..' || r.startsWith('../') || r.startsWith('..\\') || isAbsolute(r)) return true;
    }
    return false;
  };

  /** @type {any} */
  let doc;
  try { doc = JSON.parse(Buffer.from(bytes).toString('utf8')); }
  // The parser message can quote source bytes, so the why stays value-free (specs/
  // foreign-agent-manifests.md): the rule and the position carry the diagnosis.
  catch { fileProblem('manifest JSON unparsable', null, 'the bytes do not parse as JSON'); return { problems, entries }; }
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) {
    fileProblem('manifest is not a JSON object', null, `the top-level value is ${manifestTypeName(doc)}`);
    return { problems, entries };
  }

  if (kind === 'marketplace') {
    const plugins = doc.plugins;
    if (plugins === undefined) fileProblem('marketplace plugins is missing', 'plugins', 'the catalog lists no plugins');
    else if (!Array.isArray(plugins)) fileProblem('marketplace plugins is not an array', 'plugins', `plugins is ${manifestTypeName(plugins)}`);
    else plugins.forEach((entry, i) => {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
        fileProblem('marketplace entry is not an object', `plugins[${i}]`, `plugins[${i}] is ${manifestTypeName(entry)}`);
        return;
      }
      if (entry.source?.source !== 'local') return; // another or missing source.source: no local path to check
      const at = `plugins[${i}].source.path`;
      const p = entry.source?.path;
      if (typeof p !== 'string') fileProblem('marketplace source path is not a string', at, `${at} is ${manifestTypeName(p)}`);
      else if (p.includes('\u0000')) fileProblem('manifest path is invalid', at, `${at} holds a NUL byte; the path is invalid`);
      else if (MANIFEST_ABSOLUTE.test(manifestSlash(p))) fileProblem('marketplace source path is not relative', at, `${at} is an absolute path; source paths are relative to the marketplace directory`);
      else if (escapesRoot(p)) fileProblem('marketplace source path escapes the home', at, `${at} resolves outside the home from the marketplace directory`);
    });
  }

  if (kind === 'plugin') {
    // Path-valued surface keys and the interface asset paths hold a string or an array
    // of strings; every one of them is a local path reference and gets the same rules,
    // resolved from the plugin directory.
    const groups = [
      { front: '', keys: ['skills', 'apps', 'hooks', 'commands', 'agents', 'mcpServers'] },
      { front: 'interface ', keys: ['composerIcon', 'logo', 'logoDark', 'screenshots'] },
    ];
    for (const { front, keys } of groups) for (const key of keys) {
      const value = front ? doc.interface?.[key] : doc[key];
      if (value === undefined) continue;
      const isList = Array.isArray(value);
      const forms = (isList ? value : [value]).map((x, j) => ({ x, at: front ? `interface.${key}${isList ? `[${j}]` : ''}` : isList ? `${key}[${j}]` : key }));
      for (const { x, at } of forms) {
        if (typeof x !== 'string') fileProblem(`plugin ${front}${key} path is not a string`, at, `${at} is ${manifestTypeName(x)}`);
        else if (x.includes('\u0000')) fileProblem('manifest path is invalid', at, `${at} holds a NUL byte; the path is invalid`);
        else if (MANIFEST_ABSOLUTE.test(manifestSlash(x))) fileProblem(`plugin ${front}${key} path is not relative`, at, `${at} is an absolute path; ${front}${key} paths are relative to the plugin directory`);
        else if (escapesRoot(x)) fileProblem(`plugin ${front}${key} path escapes the home`, at, `${at} resolves outside the home from the plugin directory`);
      }
    }
  }

  if (kind === 'hooks') {
    const table = doc.hooks;
    if (table === undefined) fileProblem('hooks table is missing', 'hooks', 'no hooks key');
    else if (table === null || typeof table !== 'object' || Array.isArray(table)) fileProblem('hooks table is not an object', 'hooks', `hooks is ${manifestTypeName(table)}`);
    else for (const [event, list] of Object.entries(table)) {
      if (!Array.isArray(list)) { fileProblem('hooks event list is not an array', `hooks.${event}`, `hooks.${event} is ${manifestTypeName(list)}`); continue; }
      list.forEach((outer, i) => {
        if (outer === null || typeof outer !== 'object' || Array.isArray(outer)) {
          fileProblem('hooks entry is not an object', `hooks.${event}[${i}]`, `hooks.${event}[${i}] is ${manifestTypeName(outer)}`);
          return;
        }
        const inner = outer.hooks;
        if (inner === undefined) { fileProblem('hooks entry hooks is missing', `hooks.${event}[${i}]`, 'the entry lists no hooks array'); return; }
        if (!Array.isArray(inner)) { fileProblem('hooks entry hooks is not an array', `hooks.${event}[${i}]`, `the entry's hooks is ${manifestTypeName(inner)}`); return; }
        /** @type {any[]} */ (inner).forEach((step, j) => {
          const entry = { id: `${event}[${i}]/${j}`, problems: [] };
          entries.push(entry);
          const at = `hooks.${event}[${i}].hooks[${j}].command`;
          if (step === null || typeof step !== 'object' || Array.isArray(step)) {
            const innerAt = `hooks.${event}[${i}].hooks[${j}]`;
            entryProblem(entry, 'hooks entry is not an object', innerAt, `${innerAt} is ${manifestTypeName(step)}`);
            return;
          }
          const command = step.command;
          if (step.type === 'command' && command === undefined) entryProblem(entry, 'hooks command is missing', at, 'a command entry names no command');
          else if (command !== undefined && typeof command !== 'string') entryProblem(entry, 'hooks command is not a string', at, `${at} is ${manifestTypeName(command)}`);
          else if (typeof command === 'string') {
            // A command is a shell command line parsed into words the way the shell
            // splits it (commandWords above): quotes concatenate into one word, escapes
            // follow the quoting context, and a redirection target is a word of its
            // own. Every path reference — a separator anywhere, the drive form, or a
            // redirection target (the shell opens that name in the working directory,
            // so it is a local path reference even without a separator) — must resolve
            // inside the root; an absolute word inside the root passes, an escaping one
            // rejects. A bare word (`npm run x`) that is not a redirection target is
            // not a path reference and passes.
            for (const { text, raw, redirect } of commandWords(command)) {
              // An unquoted Windows-rooted spelling is a plain word on POSIX (the
              // backslashes escape) but a path on a Windows target, where the same
              // bytes run under a shell that treats the backslash as a separator —
              // the word is judged on both readings of its bytes.
              const forms = raw === null || raw === text ? [text] : [text, raw];
              if (forms.some(f => f.includes('\u0000'))) { entryProblem(entry, 'manifest path is invalid', at, `${at} holds a NUL byte; the path is invalid`); continue; }
              const refs = forms.map(f => isManifestPathRef(manifestSlash(f)));
              if ((redirect || refs.some(Boolean)) && forms.some((f, fi) => refs[fi] && escapesRoot(f))) entryProblem(entry, 'hooks command path escapes the home', at, `${at} references a path that resolves outside the home from the hooks file's directory`);
            }
          }
        });
      });
    }
  }

  if (kind === 'mcp') {
    const servers = doc.mcpServers;
    if (servers !== undefined && (servers === null || typeof servers !== 'object' || Array.isArray(servers))) fileProblem('mcp servers is not an object', 'mcpServers', `mcpServers is ${manifestTypeName(servers)}`);
    else if (servers !== undefined) for (const [name, cfg] of Object.entries(servers)) {
      const commandAt = `mcpServers.${name}.command`;
      if (cfg === null || typeof cfg !== 'object' || Array.isArray(cfg)) {
        fileProblem('mcp server is not an object', `mcpServers.${name}`, `mcpServers.${name} is ${manifestTypeName(cfg)}`);
        continue;
      }
      const command = cfg.command;
      if (command !== undefined && typeof command !== 'string') fileProblem('mcp command is not a string', commandAt, `${commandAt} is ${manifestTypeName(command)}`);
      else if (typeof command === 'string') {
        // An executable reference is containment-only: an absolute command inside the
        // root passes, an escaping one rejects.
        if (command.includes('\u0000')) fileProblem('manifest path is invalid', commandAt, `${commandAt} holds a NUL byte; the path is invalid`);
        else {
          const norm = manifestSlash(command);
          if (isManifestPathRef(norm) && escapesRoot(command)) fileProblem('mcp command path escapes the home', commandAt, `${commandAt} resolves outside the home from the MCP file's directory`);
        }
      }
      const args = cfg.args;
      if (args !== undefined && !Array.isArray(args)) fileProblem('mcp args is not an array', `mcpServers.${name}.args`, `mcpServers.${name}.args is ${manifestTypeName(args)}`);
      else if (Array.isArray(args)) args.forEach((arg, k) => {
        const argAt = `mcpServers.${name}.args[${k}]`;
        if (typeof arg !== 'string') return; // a non-string arg is not a path reference
        // A long option carries its value inline (`--config=/etc/x` names /etc/x), so
        // the substring after the first '=' is judged like the whole token.
        const forms = arg.includes('=') ? [arg, arg.slice(arg.indexOf('=') + 1)] : [arg];
        for (const form of forms) {
          if (form.includes('\u0000')) { fileProblem('manifest path is invalid', argAt, `${argAt} holds a NUL byte; the path is invalid`); break; }
          if (isManifestPathRef(manifestSlash(form)) && escapesRoot(form)) { fileProblem('mcp arg path escapes the home', argAt, `${argAt} resolves outside the home from the MCP file's directory`); break; }
        }
      });
      const env = cfg.env;
      if (env !== undefined && (env === null || typeof env !== 'object' || Array.isArray(env))) fileProblem('mcp env is not an object', `mcpServers.${name}.env`, `mcpServers.${name}.env is ${manifestTypeName(env)}`);
      else if (env !== undefined) for (const [key, val] of Object.entries(env)) {
        const envAt = `mcpServers.${name}.env.${key}`;
        if (typeof val !== 'string') continue; // a non-string env value is not a path reference
        // Environment values name local files too (Node reads the file named by
        // NODE_EXTRA_CA_CERTS), so a path-form value resolves under the same rules,
        // whole and after its first '='.
        const forms = val.includes('=') ? [val, val.slice(val.indexOf('=') + 1)] : [val];
        for (const form of forms) {
          if (form.includes('\u0000')) { fileProblem('manifest path is invalid', envAt, `${envAt} holds a NUL byte; the path is invalid`); break; }
          if (isManifestPathRef(manifestSlash(form)) && escapesRoot(form)) { fileProblem('mcp env path escapes the home', envAt, `${envAt} resolves outside the home from the MCP file's directory`); break; }
        }
      }
    }
  }

  return { problems, entries };
}

// The origin gate (upstreams.json): every public item needs a recorded origin there.
// Fatal problems mean the gate itself is broken (unreadable file, structurally invalid
// entry): no origin verdict is possible, so the caller refuses the whole run. The
// uncovered list names the item keys that lack coverage; the caller turns each one
// into a `no origin` failure for that item alone. Extracted from sync.mjs so both
// provisioning scripts judge coverage identically. The fourth field, covers, is the
// coverage predicate itself, for callers whose universe reaches beyond the gate's own
// (the install walk asks it about foreign manifest rels): no upstreams.json means no
// origin requirement, so covers accepts every rel; a broken gate covers nothing.
/**
 * @param {string} dataDir
 * @returns {{ fatal: string[], uncovered: string[], hints: Record<string, string>, covers: (rel: string) => boolean }}
 */
export function originGate(dataDir) {
  /** @type {string[]} */
  const fatal = [], uncovered = /** @type {string[]} */ ([]);
  const upFile = join(dataDir, 'upstreams.json');
  if (!existsSync(upFile)) return { fatal, uncovered, hints: {}, covers: () => true };
  /** @type {{ items?: any[], own?: any[] } | null} */
  let up = null;
  let parsed = false;
  try { up = JSON.parse(readFileSync(upFile, 'utf8')); parsed = true; }
  catch (err) { fatal.push(`upstreams.json: ${/** @type {Error} */ (err).message}`); }
  if (!parsed) return { fatal, uncovered, hints: {}, covers: () => false };
  const KINDS = new Set(['image-pin', 'mcp', 'rule-set', 'skill', 'plugin']);
  const CHECKS = new Set(['github-release', 'github-path', 'npm', 'node-dist', 'chrome-for-testing', 'pypi']);
  const conf = /** @type {{ items?: any[], own?: any[] }} */ (up);
  const items = Array.isArray(conf.items) ? conf.items : [];
  const own = Array.isArray(conf.own) ? conf.own : [];
  items.forEach((item, i) => {
    const label = item?.name ? `item "${item.name}"` : `item "#${i}"`;
    if (!KINDS.has(item?.kind)) fatal.push(`upstreams.json: ${label}: unknown kind ${item?.kind ?? '(missing)'}`);
    if (typeof item?.origin !== 'string' || !/^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/?$/.test(item.origin))
      fatal.push(`upstreams.json: ${label}: origin is not a GitHub repo URL`);
    if (item?.check !== undefined && !CHECKS.has(item.check?.type))
      fatal.push(`upstreams.json: ${label}: unknown check type ${item.check?.type ?? '(missing)'}`);
    if (item?.pin !== undefined && !(typeof item.pin === 'object' && item.pin && [item.pin.repo, item.pin.file, item.pin.key].every(v => typeof v === 'string' && v)))
      fatal.push(`upstreams.json: ${label}: pin needs repo, file and key`);
  });
  const globRe = originGlob;
  /** @param {string} p @returns {boolean} */
  const covered = p => own.some(g => globRe(g).test(p)) || items.some(it => (Array.isArray(it?.paths) ? /** @type {string[]} */ (it?.paths) : []).some(g => globRe(g).test(p)));
  const rootRules = [];
  for (const entry of readdirSync(dataDir, { withFileTypes: true })) {
    if (entry.isFile() && /\.mdc?$/.test(entry.name) && !NOT_RULES.has(entry.name)) rootRules.push(entry.name);
  }
  for (const name of rootRules) if (!covered(name)) uncovered.push(name);
  /** @param {string} rel */
  const readJson = rel => {
    try { return JSON.parse(readFileSync(join(dataDir, rel), 'utf8')); }
    catch (err) {
      if (/** @type {{ code?: unknown }} */ (err).code !== 'ENOENT') fatal.push(`${rel}: ${/** @type {Error} */ (err).message}`); // a missing file means nothing to check
      return null;
    }
  };
  const skillLock = readJson(`user/${SNAP_AGENTS_DIR}/.skill-lock.json`);
  const lockDir = join(dataDir, 'user', SNAP_AGENTS_DIR, 'skills');
  if (existsSync(lockDir)) for (const d of readdirSync(lockDir, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const rel = `user/${SNAP_AGENTS_DIR}/skills/${d.name}`;
    if (!skillLock?.skills?.[d.name] && !covered(rel)) uncovered.push(rel);
  }
  for (const sub of ['user/omp/agent/skills', 'user/omp/agent/managed-skills']) {
    const dir = join(dataDir, sub);
    if (!existsSync(dir)) continue;
    for (const d of readdirSync(dir, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      if (!covered(`${sub}/${d.name}`)) uncovered.push(`${sub}/${d.name}`);
    }
  }
  const mcp = readJson('user/omp/agent/mcp.json');
  /** @param {McpServerEntry | null | undefined} cfg @returns {string[]} */
  const serverArgs = cfg => (Array.isArray(cfg?.args) ? cfg.args : []).filter(a => typeof a === 'string');
  // Pinned Python MCP servers (uvx, pipx run): a concrete PEP 440 pin is
  // "<name>==<final/prerelease/post/dev version>"; an empty version, a wildcard or a range
  // leaves the release open and does not count as pinned.
  /** @param {string} spec @returns {string | undefined} */
  const pyPin = spec => {
    const at = spec.indexOf('==');
    return at >= 0 && /^\d+(?:\.\d+)*(?:(?:a|b|rc)\d+|\.(?:post|dev)\d+)?$/i.test(spec.slice(at + 2)) ? spec.slice(0, at) : undefined;
  };
  // Own-glob coverage only reaches self-written servers inside the running machine's home;
  // a vendor path or another user's file is foreign, and a bare program name is never a home path.
  const home = homedir();
  /** @param {unknown} cmd @returns {boolean} */
  const inHome = cmd => {
    if (typeof cmd !== 'string' || !isAbsolute(cmd)) return false;
    const rel = relative(home, cmd);
    return !!rel && !rel.startsWith('..') && !isAbsolute(rel);
  };
  /** @type {Record<string, string>} */
  const hints = {};
  for (const [name, cfg] of Object.entries(mcp?.mcpServers ?? {})) {
    const bare = unwrapCmd(cfg) ?? cfg ?? {}; // a Windows capture wraps npx in cmd /c; judge the real program
    const strs = [bare.command, ...serverArgs(bare)].filter(s => typeof s === 'string');
    const firstArg = serverArgs(bare).find(a => !a.startsWith('-'));
    const pySpec = bare.command === 'uvx' ? firstArg
      : (bare.command === 'pipx' && firstArg === 'run') ? serverArgs(bare).slice(1).find(a => !a.startsWith('-')) : undefined;
    const key = `user/omp/agent/mcp.json "${name}"`;
    const ok = strs.some(s => /(^|[\\/])plugins[\\/]/.test(s))
      || (inHome(bare.command) && own.some(g => globRe(g).test(bare.command)))
      || ((bare.command === 'npx' || bare.command === 'bunx') && items.some(it => it?.kind === 'mcp'
        && typeof it.check?.package === 'string' && (firstArg === it.check.package || firstArg?.startsWith(`${it.check.package}@`))))
      || (typeof pySpec === 'string' && items.some(it => it?.kind === 'mcp' && it.check?.type === 'pypi'
        && typeof it.check?.package === 'string' && it.check.package && pyPin(pySpec) === it.check.package));
    if (!ok && typeof pySpec === 'string' && pyPin(pySpec) === undefined) {
      const pyName = pySpec.split('==')[0];
      hints[key] = `${bare.command === 'pipx' ? 'pipx run' : bare.command} package "${pyName}" is not pinned to a version — pin it in mcp.json args as "${pyName}==<version>" and add an upstreams.json item with check {"type":"pypi","package":"${pyName}"}`;
    }
    if (!ok) uncovered.push(key);
  }
  uncovered.sort();
  return { fatal, uncovered, hints, covers: covered };
}

// Canonical-form helpers (specs/canonical-form.md): the data repo holds LF text with
// POSIX /root paths and git-index modes; capture canonicalizes to that form and install
// renders it for the target OS. Binary means git's own heuristic: a NUL byte in the
// first 8000 bytes. A lone CR stays (git `text` normalization removes CRLF, never a
// bare CR), so both directions keep git parity for ordinary content.

// toLFFixpoint(text): strips CRLF to a fixpoint, so the result holds no '\r\n' at all.
// One pass can create a new CRLF ('\r\r\n' -> '\r\n'), and the canonical form is "no
// CRLF", not "fewer CRLF"; a lone CR stays until it adjoins a '\n' only because the
// CRLF next to it went first — the next pass then removes it as the pair it became.
/** @param {string} text @returns {string} */
const toLFFixpoint = text => {
  for (;;) {
    const next = text.replaceAll('\r\n', '\n');
    if (next === text) return text;
    text = next;
  }
};

// The CRLF file suffixes of the canonical form: mirrors the data repo .gitattributes
// rules (`*.cmd text eol=crlf`, `*.bat text eol=crlf`); keep in sync with it
// (specs/canonical-form.md).
export const CRLF_SUFFIXES = ['.cmd', '.bat'];

// isBinaryBytes(bytes): git's binary heuristic, so capture and install agree with git
// on what passes through untouched.
/**
 * @param {Buffer} bytes
 * @returns {boolean} True when a NUL byte sits in the first 8000 bytes.
 */
export function isBinaryBytes(bytes) {
  const nul = bytes.indexOf(0);
  return nul !== -1 && nul < 8000;
}

// canonicalizeBytes(rel, bytes): capture-side normalization to the canonical form.
// Binary passes through with the same content; text loses CRLF only. Never mutates the
// input. `rel` is reserved for future name rules (CRLF_SUFFIXES); today's rules do not
// read it. The decode/encode is latin1, not utf8: latin1 maps every byte 0x00-0xFF to
// one code point and back, so a non-UTF-8 byte survives, and CR and LF are single
// bytes, so the fixpoint below sees exactly the byte pairs it saw before. A utf8
// round trip replaced every non-UTF-8 byte with U+FFFD and lost the original byte
// while git's own line-end handling kept it.
/**
 * @param {string} rel
 * @param {Buffer} bytes
 * @returns {{ bytes: Buffer, changed: boolean }} `changed` is false when the bytes
 * already hold the canonical form (the input Buffer is returned then).
 */
export function canonicalizeBytes(rel, bytes) {
  if (isBinaryBytes(bytes)) return { bytes, changed: false };
  const text = bytes.toString('latin1');
  const canonical = toLFFixpoint(text);
  return canonical === text ? { bytes, changed: false } : { bytes: Buffer.from(canonical, 'latin1'), changed: true };
}

// renderForTarget(rel, bytes): the install-side inverse of canonicalizeBytes. Binary
// passes through; `.cmd`/`.bat` get CRLF (cmd.exe wants CRLF batch files on every OS);
// every other text stays LF. Idempotent, and for text canonicalizing the rendered
// bytes returns the canonical form of the source. Decodes and encodes latin1 for the
// same byte-exact reason as canonicalizeBytes (a `.cmd`/`.bat` file is always
// re-encoded, so utf8 here corrupted every non-ASCII byte of one).
/**
 * @param {string} rel
 * @param {Buffer} bytes
 * @returns {Buffer} The input Buffer when nothing changes for the target.
 */
export function renderForTarget(rel, bytes) {
  if (isBinaryBytes(bytes)) return bytes;
  const text = bytes.toString('latin1');
  if (CRLF_SUFFIXES.some(suffix => rel.toLowerCase().endsWith(suffix))) {
    // Normalize to the fixpoint first, then expand: an already-CRLF source must not
    // become CRCRLF, which is what keeps the render idempotent.
    return Buffer.from(toLFFixpoint(text).replaceAll('\n', '\r\n'), 'latin1');
  }
  const lf = toLFFixpoint(text);
  return lf === text ? bytes : Buffer.from(lf, 'latin1');
}

// indexExecPaths(dataDir): the exec paths of the data repo's git index (specs/
// canonical-form.md). One `git ls-files --stage -z` pass; paths always with forward
// slashes.
/**
 * @param {string} dataDir
 * @param {{ env?: NodeJS.ProcessEnv }} [options] env replaces the child environment; the
 * server passes serverGitEnv(), so a turn-writable global git config never applies.
 * @returns {Set<string> | null} The `100755` paths, or null when git is missing or
 * fails or dataDir is not a work tree (non-zero status), or the listing holds no
 * record at all — an untracked dir inside a parent work tree exits 0 with no output,
 * and that listing is no exec truth either (specs/canonical-form.md); a caller then
 * has no exec truth. Reads no auth and writes nothing.
 */
export function indexExecPaths(dataDir, { env } = {}) {
  const res = spawnSync('git', ['ls-files', '--stage', '-z'], { cwd: dataDir, encoding: 'buffer', env });
  if (res.error || res.status !== 0) return null;
  return parseIndexExec(/** @type {Buffer} */ (res.stdout).toString('utf8'));
}

// parseIndexExec(stdout): the `100755` paths of one `git ls-files --stage -z` output.
// The -z record shape is `<mode> SP <hash> SP <stage> TAB <path> NUL`. Split from
// indexExecPaths so the server can parse the listing its own runGit child produces —
// the scoped safe.directory trust applies only there (specs/canonical-form.md). A
// listing with no record is no truth: git lists no tracked file under the cwd (an
// untracked dir inside a parent work tree exits 0 with an empty output), and an empty
// Set from that listing would read as "no exec files" truth that demotes installed
// hooks and scripts. Records without a 100755 entry stay an empty Set — real "no exec
// files" truth.
/**
 * @param {string} stdout
 * @returns {Set<string> | null}
 */
export function parseIndexExec(stdout) {
  const exec = new Set();
  let records = 0;
  for (const record of stdout.split('\0')) {
    if (!record) continue;
    records++;
    const tab = record.indexOf('\t');
    if (tab < 0) continue;
    if (record.slice(0, record.indexOf(' ')) === '100755') exec.add(record.slice(tab + 1));
  }
  return records === 0 ? null : exec;
}

// EXEC_PATHS_ENV names the JSON file ({ execPaths: string[] }; the env value is its
// absolute path) through which the server hands a snapshot data dir's exec truth to the
// provisioning scripts: the snapshot copy has no .git, so indexExecPaths has nothing to
// read there, and the import records the source index's list instead
// (specs/canonical-form.md). Same trust domain as PROVISION_ENV: the server writes the
// file beside the provision results, mode 0600.
export const EXEC_PATHS_ENV = 'ALATE_EXEC_PATHS';

// resolveExecPaths(dataDir): the exec truth a provisioning script installs with. A git
// checkout answers from its index; a server snapshot answers from the recorded list.
// null means no exec truth: the caller creates fresh files 0644 and never changes an
// existing file's mode, so a provision whose source carried no modes never demotes an
// installed hook or script. An unreadable or malformed list is no truth either
// (fail safe, never fail exec).
/**
 * @param {string} dataDir
 * @param {{ env?: NodeJS.ProcessEnv }} [options]
 * @returns {Set<string> | null}
 */
export function resolveExecPaths(dataDir, { env = process.env } = {}) {
  const fromIndex = indexExecPaths(dataDir, { env });
  if (fromIndex) return fromIndex;
  const file = env[EXEC_PATHS_ENV];
  if (!file) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (!parsed || !Array.isArray(parsed.execPaths) || !parsed.execPaths.every((/** @type {unknown} */ p) => typeof p === 'string')) return null;
    return new Set(parsed.execPaths);
  } catch {
    return null;
  }
}
