// alate client: overview, file index, editor with proof marks, updates, settings.
// Only relative imports: the repo gate bans bare specifiers, and server.ts serves this page same-origin.
// All dynamic text goes through textContent/createTextNode, never innerHTML.

import { checklistRows, diffLines, listNames, PLUGIN_NAME, setListName, SKILL_NAME } from './diff.mjs';

// ---------- DOM helpers ----------

function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'text') el.textContent = v;
    else if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}
const $ = (id) => document.getElementById(id);

// ---------- formatting ----------

function bytes(n) {
  if (n == null) return '';
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' kB';
  return (n / 1024 / 1024).toFixed(1) + ' MB';
}
function relTime(iso) {
  if (!iso) return 'never';
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (!Number.isFinite(s)) return String(iso);
  if (s < 45) return 'just now';
  if (s < 3600) return Math.round(s / 60) + ' min ago';
  if (s < 86400) return Math.round(s / 3600) + ' h ago';
  return Math.round(s / 86400) + ' days ago';
}
function dateOnly(iso) { return iso ? String(iso).slice(0, 10) : ''; }
const short = (v) => (typeof v === 'string' && /^[0-9a-f]{20,}$/.test(v) ? v.slice(0, 7) : v);
const plural = (n, one, many) => n + ' ' + (n === 1 ? one : many || one + 's');

// ---------- API ----------

async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = null;
  try { data = await res.json(); } catch { /* empty or non-JSON body */ }
  if (!res.ok) {
    if (res.status === 401) showLogin(); // a path import needs the app key on every bind; other writes over a non-loopback bind
    const err = new Error((data && data.error) || 'The server answered ' + res.status + '.');
    err.status = res.status;
    throw err;
  }
  return data;
}

// ---------- state ----------

let state = null;        // GET /api/state
let files = [];          // GET /api/files -> [{ path, bytes }]
let settings = null;     // GET /api/settings
let busy = 0;            // writes and imports running; tickBlocked holds while it is above zero
const drafts = new Map(); // path -> { base, original, text, binary, bytes, isNew }
const openFolders = new Set();
const closedGroups = new Set();
let filterText = '';

const hasSource = () => !!(state && state.source);

// ---------- file groups (data-repo contract order) ----------

const GROUPS = [
  { key: 'rules', name: 'Rules', test: (p) => !p.includes('/') && /\.mdc?$/.test(p) && p !== 'AGENTS.md' && p !== 'README.md', strip: (p) => p },
  { key: 'user', name: 'User layer', test: (p) => p.startsWith('user/') && !SKILL_RE.test(p) && !p.startsWith('user/omp/plugins/'), strip: (p) => p.slice(5) },
  { key: 'skills', name: 'Skills', test: (p) => SKILL_RE.test(p), strip: (p) => p.replace(/^user\/(omp\/agent\/)?/, '') },
  { key: 'plugins', name: 'Plugins', test: (p) => p.startsWith('user/omp/plugins/'), strip: (p) => p.slice('user/omp/plugins/'.length) },
  { key: 'projects', name: 'Projects', test: (p) => p.startsWith('projects/'), strip: (p) => p.slice(9) },
  { key: 'repo', name: 'Repository', test: () => true, strip: (p) => p },
];
const SKILL_RE = /^user\/(omp\/agent\/(skills|managed-skills)|agents\/skills)\//;
const groupOf = (path) => GROUPS.find((g) => g.test(path));

// ---------- routing ----------

function encodePath(p) { return p.split('/').map(encodeURIComponent).join('/'); }
function fileHref(p) { return '#/file/' + encodePath(p); }

function parseRoute() {
  const hash = location.hash.replace(/^#/, '') || '/';
  if (hash.startsWith('/file/')) {
    try { return { view: 'file', path: hash.slice(6).split('/').map(decodeURIComponent).join('/') }; } catch { return { view: 'overview' }; }
  }
  if (hash.startsWith('/folder/')) {
    try { return { view: 'folder', path: hash.slice(8).split('/').map(decodeURIComponent).join('/') }; } catch { return { view: 'overview' }; }
  }
  if (hash === '/new') return { view: 'new' };
  if (hash === '/updates') return { view: 'updates' };
  if (hash === '/settings') return { view: 'settings' };
  return { view: 'overview' };
}

// ---------- shell ----------

function renderShell() {
  const src = state && state.source;
  document.body.classList.toggle('no-source', !src);
  $('views').hidden = !src;
  $('index').hidden = !src;
  const line = $('source');
  line.textContent = '';
  $('import-now').hidden = !src;
  if (src) {
    const spec = src.kind === 'repo' ? src.name + (src.ref ? '@' + src.ref : '') : src.spec;
    const shown = src.commitLabel || (src.importedSha ? src.importedSha.slice(0, 7) : '');
    const up = state && state.update;
    line.append(h('b', { text: spec }));
    if (shown) line.append(' at ' + shown);
    if (src.kind === 'repo' && up && up.available && Number.isInteger(up.ahead) && up.ahead > 0) line.append(' · ' + up.ahead + ' behind');
    line.append(' · imported ' + relTime(src.importedAt));
    line.title = (src.kind === 'repo' ? 'GitHub repo ' + spec : 'Local path ' + src.name) + (src.importedSha ? ' · ' + src.importedSha : '');
  }
  const route = parseRoute();
  for (const a of $('views').querySelectorAll('a')) {
    if (a.dataset.view === route.view) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  const ready = updateRows().filter((u) => updateStatus(u).ready).length;
  const updLink = $('views').querySelector('[data-view="updates"]');
  updLink.textContent = 'Updates';
  if (ready) updLink.append(h('span', { class: 'count', text: String(ready) }), h('span', { class: 'visually-hidden', text: ' ready' }));
  renderBanner();
}

function renderBanner() {
  const b = $('banner');
  const up = state && state.update;
  const show = !!(up && up.available && state.source && state.source.kind === 'repo');
  b.hidden = !show;
  document.body.classList.toggle('has-banner', show);
  b.textContent = '';
  if (!show) return;
  const n = Number.isInteger(up.ahead) && up.ahead > 0 ? up.ahead : null;
  const importBtn = h('button', { type: 'button', class: 'linkish', text: 'Import them now' });
  importBtn.addEventListener('click', () => runImport(importBtn));
  b.append(
    h('span', { text: n !== null
      ? 'agent-data is ' + plural(n, 'commit') + ' behind GitHub (checked ' + relTime(up.checkedAt) + ').'
      : 'agent-data has newer commits on GitHub (checked ' + relTime(up.checkedAt) + ').' }),
    importBtn,
  );
}

// ---------- index (file tree) ----------

function buildTree(paths, strip) {
  const root = { dirs: new Map(), files: [] };
  for (const p of paths) {
    const parts = strip(p).split('/');
    let node = root;
    for (const seg of parts.slice(0, -1)) {
      if (!node.dirs.has(seg)) node.dirs.set(seg, { dirs: new Map(), files: [] });
      node = node.dirs.get(seg);
    }
    node.files.push({ name: parts[parts.length - 1], path: p });
  }
  return root;
}

function treeList(node, depth, keyPrefix, current) {
  const ul = h('ul');
  for (const [name, child] of [...node.dirs].sort((a, b) => a[0].localeCompare(b[0]))) {
    const key = keyPrefix + '/' + name;
    const containsCurrent = current && hasPath(child, current);
    const open = filterText || openFolders.has(key) || containsCurrent;
    const det = h('details', { class: 'folder', open },
      h('summary', null, h('span', { text: name })),
      treeList(child, depth + 1, key, current));
    det.firstChild.style.setProperty('--depth', depth);
    det.addEventListener('toggle', () => { if (det.open) openFolders.add(key); else openFolders.delete(key); });
    // A skill folder (it holds SKILL.md) or a project folder also opens its folder view.
    const skillMain = child.files.find((f) => f.name === 'SKILL.md');
    const folder = skillMain ? skillMain.path.slice(0, -'/SKILL.md'.length) : keyPrefix === 'projects' ? 'projects/' + name : null;
    if (folder) det.firstChild.addEventListener('click', () => { location.hash = '#/folder/' + encodePath(folder); });
    const li = h('li', null, det);
    if (key === 'repo/bundles') li.append(newEntryButton(det, { what: 'bundle', submit: (n, status) => runBundleAction({ action: 'create', name: n }, null, status) }));
    ul.append(li);
  }
  for (const f of node.files) {
    const d = drafts.get(f.path);
    const dirty = d && isDirty(d);
    const a = h('a', { href: fileHref(f.path), class: dirty ? 'dirty' : null, 'aria-current': f.path === current ? 'page' : null, title: f.path },
      h('span', { text: f.name }),
      dirty ? h('span', { class: 'visually-hidden', text: ' (unsaved)' }) : null);
    a.style.setProperty('--depth', depth);
    ul.append(h('li', null, a));
  }
  return ul;
}

// The "+" sits beside a group or folder row, not inside its summary, so it stays its own
// button. It opens an inline name field as the first row; Enter submits, Escape cancels.
// extra() may add one control (the bundle picker of a new skill) before the status line.
function newEntryButton(det, { what, extra = null, submit }) {
  const btn = h('button', { type: 'button', class: 'tree-add', 'aria-label': 'New ' + what, title: 'New ' + what, text: '+' });
  gateControl(btn);
  btn.addEventListener('click', () => {
    det.open = true;
    const open = det.querySelector('.tree-new input');
    if (open) return open.focus();
    const input = h('input', { type: 'text', 'aria-label': 'New ' + what + ' name', placeholder: what + '-name', autocomplete: 'off', spellcheck: 'false', enterkeyhint: 'done' });
    gateControl(input);
    const more = extra ? extra() : null;
    const status = h('p', { class: 'status', role: 'alert' });
    const form = h('form', { class: 'tree-new' }, input, more, status);
    form.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const name = input.value.trim();
      status.className = 'status error';
      if (!name) { status.textContent = 'Enter a ' + what + ' name.'; return; }
      if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) { status.textContent = 'Use a-z, 0-9 and "-", and start with a letter or digit.'; return; }
      status.textContent = '';
      submit(name, status, more);
    });
    input.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') { form.remove(); btn.focus(); } });
    det.firstChild.after(form);
    input.focus();
  });
  return btn;
}

// Index create (specs/index-create-delete.md): + on Rules, Skills and Projects opens the
// new main file as an unsaved draft with a template. Its commit goes through /api/entry,
// which also writes the references (upstreams.json own, the bundle line, projects.json).
const ENTRY_KINDS = {
  rules: { kind: 'rule', path: (n) => n + '.md', template: (n) => '---\ndescription: \n---\n# ' + n + '\n' },
  skills: { kind: 'skill', path: (n) => 'user/omp/agent/skills/' + n + '/SKILL.md', template: (n) => '---\nname: ' + n + '\ndescription: \n---\n# ' + n + '\n' },
  projects: { kind: 'project', path: (n) => 'projects/' + n + '/AGENTS.md', template: (n) => '# ' + n + '\n' },
};

function entryButton(det, groupKey) {
  const spec = ENTRY_KINDS[groupKey];
  const inv = state.inventory || {};
  const bundleNames = arrayOf(inv.bundles).map((b) => (b && b.name ? String(b.name) : '')).filter(Boolean);
  const extra = spec.kind === 'skill' && bundleNames.length
    ? () => h('select', { 'aria-label': 'Bundle of the new skill' },
      h('option', { value: '', text: 'Not in any bundle' }), bundleNames.map((n) => h('option', { value: n, text: n })))
    : null;
  return newEntryButton(det, { what: spec.kind, extra, submit: (name, status, more) => {
    const taken = spec.kind === 'skill' ? arrayOf(inv.user?.skills).some((s) => s.name === name)
      : spec.kind === 'project' ? arrayOf(inv.projects?.named).some((p) => p.name === name) || files.some((f) => f.path.startsWith('projects/' + name + '/'))
        : files.some((f) => f.path === spec.path(name));
    if (taken) { status.className = 'status error'; status.textContent = 'A ' + spec.kind + ' named "' + name + '" already exists.'; return; }
    const path = spec.path(name);
    drafts.set(path, { base: null, original: '', text: spec.template(name), binary: false, bytes: 0, isNew: true,
      entry: { kind: spec.kind, name, bundle: more ? more.value : '' } });
    location.hash = fileHref(path);
  } });
}

// The skill or project that a path sits in, or null: { kind, name, folder }.
function entryOf(path) {
  const inv = state.inventory || {};
  const skill = arrayOf(inv.user?.skills).find((s) => path.startsWith(s.path.slice(0, s.path.lastIndexOf('/') + 1)));
  if (skill) return { kind: 'skill', name: String(skill.name), folder: skill.path.slice(0, skill.path.lastIndexOf('/')) };
  const m = /^projects\/([^/]+)\//.exec(path);
  return m ? { kind: 'project', name: m[1], folder: 'projects/' + m[1] } : null;
}

// Delete a whole skill or project with its references, after a confirm that names them.
async function deleteEntry(ent, btn, statusEl) {
  const inside = files.map((f) => f.path).filter((p) => p.startsWith(ent.folder + '/'));
  const skill = ent.kind === 'skill' ? arrayOf(state.inventory?.user?.skills).find((s) => s.name === ent.name) : null;
  const refs = ent.kind === 'skill'
    ? ['its origin entry in upstreams.json'].concat(arrayOf(skill?.bundles).length ? ['its line in bundles: ' + skill.bundles.join(', ')] : [])
    : ['its key in projects/projects.json'];
  const note = ent.kind === 'project' ? '\n\nThe project checkout in your workspace stays.' : '';
  if (!confirm('Delete the ' + ent.kind + ' "' + ent.name + '"? alate removes these files:\n' + inside.join('\n') + '\n\nand ' + refs.join(' and ') + ', in one commit.' + note)) return;
  btn.disabled = true;
  setBusy(true);
  note = null; // a press supersedes the previous note
  try {
    const res = await api('POST', '/api/entry', { action: 'delete', kind: ent.kind, name: ent.name });
    await afterWrite(res);
    for (const p of inside) drafts.delete(p);
    location.hash = '#/';
    setNote(pushNote(res, 'Deleted ' + ent.kind + ' "' + ent.name + '"').replace('the change', 'the deletion'), !res.pushed);
  } catch (e) {
    statusEl.className = 'status error';
    statusEl.textContent = e.message;
    btn.disabled = false;
  } finally {
    setBusy(false);
  }
}

// Folder view of a skill or project: its files and the delete of the whole folder.
function folderView(folder) {
  const ent = entryOf(folder + '/');
  const inside = files.map((f) => f.path).filter((p) => p.startsWith(folder + '/'));
  const status = h('p', { class: 'status', role: 'status' });
  const sheet = h('article', { class: 'sheet' }, h('header', { class: 'sheet-head' },
    h('h1', { text: folder.split('/').pop() }),
    h('p', { class: 'meta', text: (ent ? (ent.kind === 'skill' ? 'Skill' : 'Project') : 'Folder') + ' · ' + folder + ' · ' + plural(inside.length, 'file') })));
  sheet.append(inside.length ? h('ul', { class: 'kind-list' }, inside.map((p) => h('li', null, h('a', { href: fileHref(p), text: p.slice(folder.length + 1) }))))
    : h('p', { class: 'note', text: 'This folder holds no files in the snapshot.' }));
  if (ent && inside.length) {
    const del = h('button', { type: 'button', class: 'btn danger', text: 'Delete ' + ent.kind });
    del.addEventListener('click', () => deleteEntry(ent, del, status));
    sheet.append(h('div', { class: 'row folder-actions' }, del), status);
  }
  return sheet;
}

function hasPath(node, path) {
  return node.files.some((f) => f.path === path) || [...node.dirs.values()].some((c) => hasPath(c, path));
}

function renderTree() {
  const tree = $('tree');
  const scroll = tree.scrollTop;
  tree.textContent = '';
  const route = parseRoute();
  const current = route.view === 'file' ? route.path : null;
  const q = filterText.toLowerCase();
  // New files that only exist as drafts still appear in the index.
  const all = [...files.map((f) => f.path), ...[...drafts.keys()].filter((p) => drafts.get(p).isNew)];
  const visible = q ? all.filter((p) => p.toLowerCase().includes(q)) : all;
  for (const g of GROUPS) {
    const paths = visible.filter((p) => groupOf(p) === g).sort();
    if (!paths.length && (q || g.key === 'repo')) continue;
    const det = h('details', { class: 'group', open: q || !closedGroups.has(g.key) },
      h('summary', null, h('span', { text: g.name }), h('span', { class: 'n', text: plural(paths.length, 'file') })),
      paths.length ? treeList(buildTree(paths, g.strip), 0, g.key, current) : h('p', { class: 'empty', text: 'No files.' }));
    det.addEventListener('toggle', () => { if (det.open) closedGroups.delete(g.key); else closedGroups.add(g.key); });
    tree.append(ENTRY_KINDS[g.key] ? h('div', { class: 'group-wrap' }, det, entryButton(det, g.key)) : det);
  }
  if (q && !visible.length) tree.append(h('p', { class: 'empty', text: 'No file path contains "' + filterText + '".' }));
  tree.scrollTop = scroll;
}

// ---------- views ----------

function render() {
  renderShell();
  if (!state) return;
  const galley = $('galley');
  galley.classList.remove('editing');
  galley.textContent = '';
  noteSlots.clear();
  if (!hasSource()) { galley.append(onboardingView()); return; }
  renderTree();
  const route = parseRoute();
  if (route.view === 'file') void fileView(route.path);
  else if (route.view === 'new') newFileView();
  else if (route.view === 'folder') galley.append(folderView(route.path));
  else if (route.view === 'updates') galley.append(updatesView());
  else if (route.view === 'settings') galley.append(settingsView());
  else galley.append(overviewView());
  applyNote();
}

// ---------- overview ----------

function entry(href, name, desc, aside, asideAlert) {
  return h('li', null,
    href ? h('a', { href, text: name }) : h('span', { text: name }),
    h('span', { class: 'desc clamp', text: desc || '' }),
    h('span', { class: 'aside' + (asideAlert ? ' alert' : ''), text: aside || '' }));
}

function part(title, count, ...body) {
  return h('section', { class: 'part', 'aria-label': title },
    h('h2', null, h('span', { text: title }), count != null ? h('span', { class: 'n', text: count }) : null),
    ...body);
}

const STATUS_COPY = { sync: 'in sync', changed: 'changed on this machine', missing: 'missing on this machine', uncaptured: 'not captured', unknown: 'not checked' };
const DRIFT = new Set(['changed', 'missing', 'uncaptured']);

// Whole-run provision failure (a refusal or a crashed child): a danger meta line, then one
// disclosure per failed script with its captured output. A clean run, a run hidden as stale,
// or a state stored before failures shows nothing.
export function provisionFailureView(prov) {
  if (!prov || prov.ok) return [];
  const failures = prov.failures || [];
  const scripts = failures.map((f) => f.script).join(', ');
  return [
    h('p', { class: 'meta alert', text: 'Provision failed' + (scripts ? ': ' + scripts : '') }),
    ...failures.map((f) => h('details', { class: 'report' }, h('summary', { text: f.script + ' output' }), h('pre', { text: f.output + (f.truncated ? '…' : '') }))),
  ];
}

// Skills the last provision run removed against the previous layer
// (specs/baseline-version-lockstep.md). Zero, a missing count, or no state shows nothing.
export function provisionLossView(prov) {
  if (!prov || !(prov.lostSkills > 0)) return [];
  const n = prov.lostSkills;
  return [h('p', { class: 'meta alert', text: n + (n === 1 ? ' skill' : ' skills') + ' lost against the previous layer' })];
}

// ---------- bundle editing (overview) ----------

// The six list kinds of a bundle or a project's effective list, with their row
// labels (specs/bundles.md, Dashboard section).
const KINDS = [
  ['skills', 'Skills'], ['plugins', 'Plugins'], ['apt', 'Apt'],
  ['tools', 'Tools'], ['env', 'Env'], ['requirements', 'Requirements'],
];
const arrayOf = (v) => (Array.isArray(v) ? v : []);

// Every bundle action rides the file editor's save path, so the answer carries
// the editor's result shape. On success the note lands on the view that is
// current: in the action's section status line on the Overview (alert-styled
// when the push failed), in the press bar or the sheet head elsewhere, since
// the index + works from every view and the visitor can move during the
// commit. On failure the message follows the same carriers, styled as an
// alert: the captured status line while it is still connected, else the
// action's section status on the view the visitor is on now, else the
// one-shot flash. There is no confirm() step: every action is one git commit
// and reversible (specs/bundles.md, Editing section).
const apiBundle = (body) => api('POST', '/api/bundle', body);

// Where each action's note would land on the Overview. render() rebuilds the sheet, so
// the note is written to the fresh element, found by its data-note-slot marker
// (noteSlots). The two actions whose own section disappears with the re-render (create
// turns the tree form into board rows, turn-on replaces the turn-on section with the
// board) share the Bundles section's status line. On the other views no slot exists and
// the note rides the press bar or the sheet head (applyNote).
const NOTE_SLOT = { create: 'bundles', 'turn-on': 'bundles', assign: 'projects', unassign: 'projects', add: 'shelf' };

// The rebuild after a bundle action drops keyboard focus to <body> (rule 20: the
// keyboard reaches each control). The answer's note line takes it back: it names the
// result (role=alert), and focus inside the galley holds the sheet against the poll
// repaint (galleyInUse), so the note survives until the visitor moves on.
function focusNote(line) {
  if (!line) return;
  line.setAttribute('tabindex', '-1');
  line.focus();
}

async function runBundleAction(body, btn, status) {
  if (status) { status.className = 'status'; status.textContent = 'Committing and pushing…'; }
  if (btn) btn.disabled = true;
  setBusy(true);
  note = null; // a press supersedes the previous note
  try {
    const res = await apiBundle(body);
    await afterWrite(res);
    // The note lands on the view that is current now: the action's section status on the
    // Overview, the press bar or the sheet head elsewhere. The index + works from every
    // view, and the visitor can move while the commit runs, so the route at the answer is
    // the one that counts; render()'s applyNote routes it, and every later render keeps
    // it until the visitor acts.
    setNote(pushNote(res, actionNote(body)), !res.pushed, NOTE_SLOT[body.action]);
    render();
    focusNote(noteSlots.get(NOTE_SLOT[body.action]));
  } catch (e) {
    if (status && status.isConnected) {
      status.className = 'status error';
      status.textContent = e.message;
    } else {
      // The visitor can move while the commit runs: the captured status line is then out
      // of the document (a hashchange rebuilt the galley), and writing there would hide
      // the failure. The error rides the success note's carriers instead: the action's
      // section status on the view the visitor is on now, else the one-shot flash, which
      // showFlash renders in the sheet head and mountEditor mounts into the press bar of
      // a file view — styled as an alert wherever it lands.
      const line = $('galley').querySelector('[data-note-slot="' + NOTE_SLOT[body.action] + '"]');
      if (line) {
        line.className = 'status alert';
        line.textContent = e.message;
      } else {
        flash = e.message;
        flashAlert = true;
        const route = parseRoute();
        if (route.view !== 'file') {
          showFlash(); // the sheet head of the view the visitor is on now
        } else if (editor && editor.path === route.path) {
          // The editor for this path is mounted: the error goes beside its controls. A
          // render here would rebuild the editor and drop the visitor's typed commit
          // message, the caret and the scroll position, for a failure that changed no
          // state.
          editor.status.className = 'status alert';
          editor.status.textContent = e.message;
          flash = null;
          flashAlert = false;
        } else {
          // A mounted binary view or the file view's error sheet takes the note in its
          // sheet head in place; a load that still runs takes it at its mount. A render
          // here would start a SECOND load that races the first: whichever load mounts
          // last would rebuild the view without the note, and the failure would vanish
          // again.
          flashInto($('galley').querySelector('.sheet-head'));
        }
      }
    }
    if (btn) {
      btn.disabled = false;
      btn.focus(); // disabling the pressed button dropped focus; hand it back
    }
  } finally {
    // The success render can remount a file view (a bundle create from the index +)
    // while busy still holds, and that mount paints the commit buttons disabled.
    // setBusy drops the count by one and repaints; a second write that still runs
    // keeps everything locked, and a bare flag clear would leave the mount stuck.
    setBusy(false);
  }
}

// One bundle line: name, item count, the projects that use it, and its list files as
// links into the editor. Items are edited on the Checklist tab of the list file, so the
// Overview carries no per-item controls (specs/bundles.md, Display).
function bundleLine(b, named) {
  const name = b && b.name ? String(b.name) : '';
  const bfiles = arrayOf(b && b.files).map(String);
  const items = b && b.items && typeof b.items === 'object' ? b.items : {};
  const count = arrayOf(b && b.skills).length + arrayOf(b && b.plugins).length
    + ['apt', 'tools', 'env', 'requirements'].reduce((n, k) => n + arrayOf(items[k]).length, 0);
  const users = name === 'core' ? 'every project'
    : named.filter((p) => arrayOf(p.bundles).map(String).includes(name)).map((p) => String(p.name)).join(', ') || 'no project';
  return h('li', null,
    h('span', { class: 'item', text: name }),
    h('span', { class: 'aside', text: plural(count, 'item') + ' · used by ' + users }),
    h('span', { class: 'files' }, ...bfiles.flatMap((f, i) => [i ? ', ' : '', h('a', { href: fileHref('bundles/' + name + '/' + f), text: f })])));
}

function overviewView() {
  const inv = state.inventory || {};
  const user = inv.user || { configFiles: [], others: [], skills: [], extensions: [], plugins: [] };
  const projects = inv.projects || { contextFiles: [], named: [] };
  const bundles = Array.isArray(inv.bundles) ? inv.bundles : [];
  const rules = inv.rules || [];
  const src = state.source;
  // Per-item provision results apply only to the snapshot they ran against: hide them when a
  // snapshot sha exists on both sides and the provision ran against an older one. A local
  // path source has no sha, so its latest results always show (specs/provision-item-by-item.md).
  const prov = state.provision && !(state.provision.sha && state.provision.sha !== (src ? src.importedSha : undefined)) ? state.provision : null;
  const provItems = prov ? new Map(prov.items.map((i) => [i.item, i])) : null;
  // Every key a row shows is claimed, so the fallback list at the end holds only the
  // failures with no row: no failed item may be invisible (ui-ux-check rule 34).
  const claimed = new Set();
  const provAside = (key, fallback) => {
    const it = provItems ? provItems.get(key) : null;
    if (!it) return { aside: fallback, alert: false, report: null };
    if (it.status === 'rejected') return { aside: 'rejected: ' + (it.rule || '?') + (it.at ? ' at ' + it.at : ''), alert: true, report: it.report || null };
    if (it.status === 'no-origin') return { aside: 'no origin', alert: true, report: it.report || null };
    if (it.status === 'inconclusive') return { aside: 'inconclusive', alert: true, report: it.report || null };
    return { aside: fallback ? fallback + ' · ' + it.status : it.status, alert: false, report: null };
  };
  // Same shape as entry(), with the provision status in the aside and the report in a
  // details block for a failed item.
  const provEntry = (key, href, name, desc, fallback) => {
    claimed.add(key);
    const p = provAside(key, fallback);
    const li = entry(href, name, desc, p.aside, p.alert);
    if (p.report) li.append(h('details', { class: 'report' }, h('summary', { text: 'report' }), h('pre', { text: p.report })));
    return li;
  };
  // A per-server MCP item key names its server: user/omp/agent/mcp.json "<name>" (the key
  // format lives in lib/data.mjs originGate). The mcp.json row lists every server's
  // status and report, so one failed server is visible next to its file
  // (specs/provision-item-by-item.md).
  const mcpServerName = (key) => { const m = /^user\/omp\/agent\/mcp\.json "(.*)"$/u.exec(key); return m ? m[1] : null; };
  const provServerRows = (path) => {
    if (!provItems || path !== 'omp/agent/mcp.json') return null;
    const servers = [...provItems.values()].filter((i) => mcpServerName(i.item) !== null)
      .sort((a, b) => mcpServerName(a.item).localeCompare(mcpServerName(b.item)));
    if (!servers.length) return null;
    return h('ul', { class: 'entries sub' }, servers.map((it) => {
      const p = provAside(it.item, '');
      claimed.add(it.item);
      const li = entry(null, '"' + mcpServerName(it.item) + '"', 'MCP server', p.aside, p.alert);
      if (p.report) li.append(h('details', { class: 'report' }, h('summary', { text: 'report' }), h('pre', { text: p.report })));
      return li;
    }));
  };
  const has = new Set(files.map((f) => f.path));
  const link = (p) => (has.has(p) ? fileHref(p) : null);

  // The bundles that name an item, or the shelf, ride the aside label as a muted
  // suffix on the origin text (specs/bundles.md dashboard section).
  const namingAside = (origin, row) => {
    const bits = [];
    if (Array.isArray(row.bundles) && row.bundles.length) bits.push('bundles: ' + row.bundles.join(', '));
    if (row.shelf) bits.push('in no bundle');
    return bits.length ? origin + ' · ' + bits.join(' · ') : origin;
  };

  const sheet = h('article', { class: 'sheet' });
  const spec = src.kind === 'repo' ? src.name + (src.ref ? '@' + src.ref : '') : src.spec;
  const provMeta = prov ? ' · provisioned ' + relTime(prov.at) + (prov.items.some((i) => i.status === 'rejected' || i.status === 'no-origin' || i.status === 'inconclusive') ? ', ' + prov.items.filter((i) => i.status === 'rejected' || i.status === 'no-origin' || i.status === 'inconclusive').length + ' failed' : '') : '';
  sheet.append(h('header', { class: 'sheet-head' },
    h('h1', { text: src.kind === 'repo' ? spec : src.name.split(/[\\/]/).filter(Boolean).pop() || spec }),
    h('p', { class: 'meta', text: (src.kind === 'repo' ? 'GitHub repo' : 'Local path ' + src.name) + (src.commitLabel || src.importedSha ? ' · commit ' + (src.commitLabel || src.importedSha.slice(0, 7)) : '') + ' · imported ' + relTime(src.importedAt) + provMeta }),
    ...provisionLossView(prov),
    ...provisionFailureView(prov),
    h('p', { class: 'totals' },
      plural(rules.length, 'rule'), ', ', plural(user.skills.length, 'skill'), ', ', plural(user.plugins.length, 'plugin'), ', ',
      plural(bundles.length, 'bundle'), ', ', plural(projects.named.length, 'project'), ', and ', plural(files.length, 'file'), ' in total. Pick a file in the index to edit it. To add a rule, a skill, a project or a bundle, use the + beside it in the index. For any other path, ',
      h('a', { href: '#/new', text: 'add a new file' }), '.')));

  // Changes since the previous import, and scan warnings.
  const ch = state.changes;
  if (ch) {
    const items = [];
    const NAMES = { rules: 'Rules', skills: 'Skills', plugins: 'Plugins', bundles: 'Bundles', extensions: 'Extensions', user: 'User layer', projects: 'Projects' };
    for (const [k, label] of Object.entries(NAMES)) {
      const c = ch[k];
      if (!c) continue;
      for (const [verb, list] of [['added', c.added], ['removed', c.removed], ['changed', c.updated]]) {
        if (list && list.length) items.push(h('li', null, label + ' ' + verb + ': ', ...list.flatMap((n, i) => [i ? ', ' : '', h('code', { text: n })])));
      }
    }
    if (items.length) sheet.append(part('Changed since you last imported', null, h('ul', { class: 'changes' }, items)));
  }
  if (inv.warnings && inv.warnings.length) {
    sheet.append(part('Warnings', String(inv.warnings.length), h('ul', { class: 'changes warnings' }, inv.warnings.map((w) => h('li', { text: w })))));
  }

  sheet.append(part('Rules', String(rules.length),
    rules.length ? h('ul', { class: 'entries' }, rules.map((r) => provEntry(r.name, link(r.name), r.name, r.description || 'No description in the frontmatter.', bytes(files.find((f) => f.path === r.name)?.bytes))))
      : h('p', { class: 'note', text: 'No rules in this data repo. A rule is a root *.md or *.mdc file with a description in its frontmatter.' })));

  const userRows = [
    ...user.configFiles.map((f) => {
      const li = provEntry('user/' + f.path, link('user/' + f.path), f.path, 'Config file', bytes(f.bytes));
      const servers = provServerRows(f.path);
      if (servers) li.append(servers);
      return li;
    }),
    ...(user.others || []).map((f) => provEntry('user/' + f.path, link('user/' + f.path), f.path, 'Lock and manifest file', bytes(f.bytes))),
    ...user.extensions.map((x) => entry(null, x, 'Extension', '')),
  ];
  sheet.append(part('User layer', String(userRows.length),
    userRows.length ? h('ul', { class: 'entries' }, userRows) : h('p', { class: 'note', text: 'No user layer in this data repo.' })));

  sheet.append(part('Skills', String(user.skills.length),
    user.skills.length ? h('ul', { class: 'entries' }, user.skills.map((s) => provEntry(s.path.replace(/\/SKILL\.md$/, ''), link(s.path), s.name, s.description || 'No description in SKILL.md.', namingAside(s.origin, s))))
      : h('p', { class: 'note', text: 'No skills in this data repo.' })));

  sheet.append(part('Plugins', String(user.plugins.length),
    user.plugins.length ? h('ul', { class: 'entries' }, user.plugins.map((p) => entry(link('user/omp/plugins/' + p.origin), p.name, p.version || '', namingAside('from ' + p.origin, p))))
      : h('p', { class: 'note', text: 'No plugins in this data repo.' })));


  const projectsStatus = h('p', { class: 'status', role: 'alert', 'data-note-slot': 'projects' });
  noteSlots.set('projects', projectsStatus);
  const projectBlocks = projects.named.map((p) => {
    const entries = Array.isArray(p.entries) ? p.entries : [];
    const drift = entries.filter((e) => DRIFT.has(e.status)).length;
    const live = p.live === 'gone' ? 'project folder missing on this machine' : p.live === 'off' ? 'not compared with this machine' : drift ? plural(drift, 'file') + ' differ from this machine' : 'in sync with this machine';
    const bundlesNote = Array.isArray(p.bundles) && p.bundles.length ? h('p', { class: 'meta', text: 'Bundles: ' + p.bundles.join(', ') }) : null;
    // In bundles mode the block carries its bundles as chips (core fixed, the others
    // removable), an "Add bundle" picker, and the effective item list per kind with each
    // item's source in a closed disclosure (specs/bundles.md, Display).
    const extras = [];
    if (bundles.length) {
      const project = String(p.name);
      const carried = arrayOf(p.bundles).map((b) => String(b));
      const hasCore = bundles.some((b) => b && b.name === 'core');
      const pick = h('select', { 'aria-label': 'Add a bundle to ' + project },
        h('option', { value: '', text: 'Add bundle…' }),
        bundles.map((b) => (b && b.name ? String(b.name) : '')).filter((n) => n && n !== 'core' && !carried.includes(n)).map((n) => h('option', { value: n, text: n })));
      // The label wraps its select (implicit association) and shows its name in text,
      // like the effective lists' kind labels (rule 8: a visible label per control).
      const pickField = h('label', { class: 'pick' }, h('span', { text: 'Bundle' }), pick);
      const assignBtn = h('button', { type: 'button', class: 'btn quiet', text: 'Add',
        'aria-label': 'Add the chosen bundle to ' + project,
        onclick: () => runBundleAction({ action: 'assign', project, bundle: pick.value }, assignBtn, projectsStatus) });
      pick.addEventListener('change', () => { assignBtn.disabled = busy > 0 || !pick.value; });
      gateControl(pick);
      gateControl(assignBtn, () => !pick.value);
      // core applies to every project, so its chip has no remove control; a carried "core"
      // entry in projects.json is redundant and shows only as that one chip.
      extras.push(h('ul', { class: 'chips', 'aria-label': 'Bundles of ' + project },
        hasCore ? h('li', { class: 'chip fixed' }, h('span', { text: 'core' }), h('span', { class: 'm', text: 'every project' })) : null,
        carried.filter((bn) => bn !== 'core').map((bn) => {
          const label = `Remove ${bn} from ${project}`;
          const btn = h('button', { type: 'button', class: 'chip-x', text: '×', 'aria-label': label, title: label,
            onclick: () => runBundleAction({ action: 'unassign', project, bundle: bn }, btn, projectsStatus) });
          gateControl(btn);
          return h('li', { class: 'chip' }, h('span', { text: bn }), btn);
        }),
        h('li', { class: 'chip-add' }, pickField, assignBtn)));
      const eff = p.effective && typeof p.effective === 'object' ? p.effective : {};
      const blocks = KINDS.map(([kind, label]) => [label, arrayOf(eff[kind])]).filter(([, list]) => list.length);
      const total = blocks.reduce((n, [, list]) => n + list.length, 0);
      if (total) extras.push(h('details', { class: 'effective' },
        h('summary', { text: plural(total, 'item') + ' from these bundles' }),
        blocks.map(([label, list]) => h('div', { class: 'kind-block' },
          h('h4', { class: 'kind-label', text: label }),
          h('ul', { class: 'kind-list' }, list.map((it) => h('li', null,
            h('span', { class: 'item', text: it && it.item != null ? String(it.item) : '' }),
            h('span', { class: 'aside', text: it && it.source ? `from ${it.source}` : '' }))))))));
    }
    return h('div', { class: 'project' },
      h('h3', null, h('span', { text: p.name }), h('span', { class: drift || p.live === 'gone' ? 'alert' : '', text: live })),
      ...(bundles.length ? extras : [bundlesNote]),
      entries.length ? h('ul', { class: 'entries' }, entries.map((e) => entry(link('projects/' + p.name + '/' + e.path), e.path, STATUS_COPY[e.status] || e.status, bytes(e.bytes), DRIFT.has(e.status))))
        : h('p', { class: 'note', text: 'No snapshot files.' }));
  });
  sheet.append(part('Projects', String(projects.named.length),
    projects.contextFiles.length ? h('p', { class: 'note', text: 'Context files captured per project: ' + projects.contextFiles.join(', ') + '.' }) : null,
    ...(projectBlocks.length ? projectBlocks : [h('p', { class: 'note', text: 'No projects in projects/projects.json.' })]),
    ...(bundles.length ? [projectsStatus] : [])));

  // Bundles: one line per bundle (count, users, list files). The + on the bundles folder in
  // the index creates a bundle; items are edited on the Checklist tab of each list file.
  // Without bundles content the section shows the turn-on note, the confirm step, and its
  // button instead (specs/bundles.md, "Turn on bundles" and Display).
  if (bundles.length) {
    const bundlesStatus = h('p', { class: 'status', role: 'alert', 'data-note-slot': 'bundles' });
    noteSlots.set('bundles', bundlesStatus);
    sheet.append(part('Bundles', String(bundles.length),
      h('ul', { class: 'kind-list bundle-list' }, bundles.map((b) => bundleLine(b, projects.named))),
      bundlesStatus));

    // Not in any bundle (the shelf): every skill and plugin whose shelf flag is set, each
    // with a picker that adds it to the chosen bundle. With none the section says so.
    const shelfStatus = h('p', { class: 'status', role: 'alert', 'data-note-slot': 'shelf' });
    noteSlots.set('shelf', shelfStatus);
    const names = bundles.map((b) => (b && b.name ? String(b.name) : '')).filter(Boolean);
    const shelfItems = [
      ...arrayOf(user.skills).filter((s) => s && s.shelf).map((s) => ({ name: String(s.name ?? ''), kind: 'skill' })),
      ...arrayOf(user.plugins).filter((s) => s && s.shelf).map((s) => ({ name: String(s.name ?? ''), kind: 'plugin' })),
    ];
    sheet.append(part('Not in any bundle', String(shelfItems.length),
      shelfItems.length ? h('ul', { class: 'kind-list' }, shelfItems.map((it) => {
        const pick = h('select', { 'aria-label': 'Choose a bundle for ' + it.name },
          names.map((n) => h('option', { value: n, text: n })));
        // Same visible-label wrap as the project block's picker (rule 8).
        const pickField = h('label', { class: 'pick' }, h('span', { text: 'Bundle' }), pick);
        const addBtn = h('button', { type: 'button', class: 'btn quiet', text: 'Add to bundle',
          onclick: () => runBundleAction({ action: 'add', bundle: pick.value, kind: it.kind, name: it.name }, addBtn, shelfStatus) });
        gateControl(pick);
        gateControl(addBtn);
        return h('li', null, h('span', { class: 'item', text: it.name }), h('span', { class: 'aside', text: it.kind }), pickField, addBtn);
      }))
      : h('p', { class: 'note', text: 'Every skill and plugin is in a bundle.' }),
      shelfStatus));
  } else {
    // The migration action of specs/bundles.md "Turn on bundles": a repo with no
    // bundles gets the note, one button, and a confirm step that names the commit
    // and says that nothing changes until items move out of core. The commit
    // subject here must match the one web/dashboard.mjs composes for turn-on.
    const turnStatus = h('p', { class: 'status', role: 'alert' });
    const turnBtn = h('button', { type: 'button', class: 'btn', id: 'turn-on-bundles', 'aria-controls': 'turn-on-confirm', text: 'Turn on bundles' });
    const turnYes = h('button', { type: 'button', class: 'btn', text: 'Turn on bundles' });
    gateControl(turnYes);
    const turnCancel = h('button', { type: 'button', class: 'btn quiet', text: 'Cancel' });
    const turnConfirm = h('div', { class: 'confirm', id: 'turn-on-confirm' },
      h('p', { text: 'This makes one commit, "alate: turn on bundles with core", that creates bundles/core/ holding every skill and plugin that installs today.' }),
      h('p', { text: 'Nothing changes until items move out of core.' }),
      h('div', { class: 'row' }, turnYes, turnCancel));
    turnConfirm.hidden = true;
    turnBtn.addEventListener('click', () => { turnBtn.hidden = true; turnConfirm.hidden = false; turnYes.focus(); });
    // Cancel and Escape both close the confirm and hand focus back to the turn-on
    // button (rule 20: the keyboard reaches each control; Escape is the keyboard's
    // cancel, as with the index name field).
    const closeTurnConfirm = () => {
      turnConfirm.hidden = true;
      turnBtn.hidden = false;
      turnStatus.className = 'status';
      turnStatus.textContent = '';
      turnBtn.focus();
    };
    turnCancel.addEventListener('click', closeTurnConfirm);
    turnConfirm.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') closeTurnConfirm(); });
    turnYes.addEventListener('click', () => runBundleAction({ action: 'turn-on' }, turnYes, turnStatus));
    sheet.append(part('Bundles', String(bundles.length),
      h('p', { class: 'note', text: 'Bundles mode assigns skills, plugins, and worker lists per project. Without bundles, every item loads for every project.' }),
      turnBtn, turnConfirm, turnStatus));
  }

  // Every key that matched no row above (a worker list, the plugins item, or a
  // per-server key with no mcp.json row) is listed here with its status, failed ones
  // alert-styled with their report, so no item is invisible
  // (specs/provision-item-by-item.md).
  const unshown = prov ? prov.items.filter((i) => !claimed.has(i.item)) : [];
  if (unshown.length) sheet.append(part('Items not shown above', String(unshown.length),
    h('ul', { class: 'entries' }, unshown.map((i) => {
      const p = provAside(i.item, '');
      const li = entry(null, i.item, 'No row above', p.aside, p.alert);
      if (p.report) li.append(h('details', { class: 'report' }, h('summary', { text: 'report' }), h('pre', { text: p.report })));
      return li;
    }))));

  const ups = updateRows();
  const ready = ups.filter((u) => updateStatus(u).ready).length;
  sheet.append(part('Updates', String(ups.length),
    h('p', { class: 'note' }, ups.length ? plural(ready, 'update') + ' ready to apply. ' : 'No update sources in this snapshot. ', h('a', { href: '#/updates', text: 'Open the updates table' }), '.')));
  return sheet;
}

// ---------- updates ----------

function updateRows() { return (state && state.updates && Array.isArray(state.updates.updates)) ? state.updates.updates : []; }

function updateStatus(u) {
  if (u.error) return { text: 'Check failed' };
  if (u.managedBy) return { text: 'Managed by ' + u.managedBy };
  if (u.current && u.latest && u.current === u.latest) return { text: 'Up to date' };
  const sec = u.security ? (u.security.tier === 'B' ? `, security fix, ${u.security.sources.some(s => s.startsWith('osv:')) ? 'OSV' : 'alert'} confirmed` : ', security fix, upstream claim') : '';
  if (u.target && u.target !== u.current) return { text: 'Ready: ' + short(u.target) + sec, ready: true };
  if (u.latest && u.latest !== u.current) return { text: u.qualifiesAt ? 'Newer ' + short(u.latest) + ', waits until ' + dateOnly(u.qualifiesAt) + sec : 'Newer: ' + short(u.latest) };
  return { text: 'No data' };
}

function safeLink(href, label) {
  return /^https?:\/\//i.test(String(href || '')) ? h('a', { href, target: '_blank', rel: 'noopener noreferrer', text: label }) : document.createTextNode(href ? String(href) : '');
}

function updatesView() {
  const ups = updateRows();
  const checked = state.updates && state.updates.checkedAt;
  const sheet = h('article', { class: 'sheet' },
    h('header', { class: 'sheet-head' },
      h('h1', { text: 'Updates' }),
      h('p', { class: 'lede', text: 'Newer versions of the skills, plugins, and pinned tools in agent-data. A version is ready after it is 7 days old, after 2 days when its release marks a security fix (a CVE or GHSA id, a security-release line, or a repository advisory), and at once when an OSV record for a cited CVE names its repository and this version as the fix, or a CISA or CERT-EU alert names the CVE and the product. Last check: ' + (checked ? new Date(checked).toLocaleString() : 'never') + '.' })));
  if (!ups.length) {
    sheet.append(h('p', { class: 'note', text: 'No update sources in this snapshot: add upstreams.json, user/agents/.skill-lock.json, or user/omp/plugins/bun.lock.' }));
    return sheet;
  }
  const head = ['Name', 'Status', 'Current', 'Target', 'Latest', 'Origin', 'Notes', 'Last error'];
  const rows = ups.map((u) => {
    const st = updateStatus(u);
    const v = (x) => h('td', { class: 'v', title: x || null, text: x ? short(x) : '' });
    return h('tr', null,
      h('td', { class: 'name' }, u.name, h('span', { class: 'kind', text: u.kind })),
      h('td', { class: 'state' + (st.ready ? ' ready' : ''), text: st.text }),
      v(u.current), v(u.target), v(u.latest),
      h('td', { class: 'origin' }, u.origin ? safeLink(u.origin, u.origin.replace(/^https?:\/\/(www\.)?/, '')) : ''),
      h('td', null, u.notesUrl ? safeLink(u.notesUrl, 'notes') : ''),
      h('td', { class: 'err', text: u.error || '' }));
  });
  sheet.append(h('div', { class: 'table-wrap' },
    h('table', { class: 'updates' }, h('thead', null, h('tr', null, head.map((t) => h('th', { scope: 'col', text: t })))), h('tbody', null, rows))));
  return sheet;
}

// ---------- source form (onboarding and settings) ----------

function sourceForm({ submitLabel, onCancel }) {
  const kindName = 'kind-' + Math.random().toString(36).slice(2, 8);
  const input = h('input', { type: 'text', id: 'source-input', autocomplete: 'off', spellcheck: 'false', required: true });
  const label = h('label', { for: 'source-input' });
  const hint = h('p', { class: 'hint' });
  const status = h('p', { class: 'form-status', role: 'status' });
  const error = h('p', { class: 'form-error', role: 'alert', hidden: true });
  const radio = (value, text, checked) => h('label', null, h('input', { type: 'radio', name: kindName, value, checked }), h('span', { text }));
  const seg = h('fieldset', { class: 'seg' }, h('legend', { text: 'Source type' }), radio('repo', 'GitHub repo', true), radio('path', 'Local path'));
  const kind = () => seg.querySelector('input:checked').value;
  // The key field lets a first run import a private repo before Settings is reachable.
  const keyInput = h('input', { type: 'password', id: 'source-key', autocomplete: 'off', spellcheck: 'false', placeholder: 'ghp_… or github_pat_…' });
  const keyField = h('div', { class: 'field' },
    h('label', { for: 'source-key', text: 'GitHub key (only for a private repo)' }), keyInput,
    h('p', { class: 'hint', text: 'alate needs push access to commit your edits. The server stores the key and never sends it back.' }));
  const sync = () => {
    const repo = kind() === 'repo';
    label.textContent = repo ? 'Repo as owner/name, with an optional @branch' : 'Path to a checkout of the data repo';
    input.placeholder = repo ? 'owner/data-repo' : '../agent-data';
    hint.textContent = repo ? 'alate clones it, and pushes your edits back to it.' : 'alate reads the folder. When it is a git checkout, alate commits and pushes your edits.';
    keyField.hidden = !repo || !!(settings && settings.tokenSet);
  };
  seg.addEventListener('change', sync);
  sync();
  const submit = h('button', { type: 'submit', class: 'btn', text: submitLabel });
  const example = h('button', { type: 'button', class: 'btn quiet', text: 'Use the bundled example' });
  const form = h('form', { class: 'source-form', novalidate: true },
    seg,
    h('div', { class: 'field' }, label, input, hint),
    keyField,
    h('div', { class: 'row' }, submit, example, onCancel ? h('button', { type: 'button', class: 'btn quiet', onclick: onCancel, text: 'Cancel' }) : null),
    status, error);
  const run = async (source, k) => {
    error.hidden = true;
    if (!source) { error.textContent = 'Enter a repo or a path.'; error.hidden = false; input.focus(); return; }
    submit.disabled = example.disabled = true;
    status.textContent = k === 'repo' ? 'Cloning ' + source + '…' : 'Reading ' + source + '…';
    try {
      if (k === 'repo' && keyInput.value) { settings = await api('POST', '/api/settings', { token: keyInput.value }); keyInput.value = ''; }
      await doImport(source, k);
    } catch (e) {
      status.textContent = '';
      error.textContent = e.message;
      error.hidden = false;
      submit.disabled = example.disabled = false;
    }
  };
  form.addEventListener('submit', (ev) => { ev.preventDefault(); run(input.value.trim(), kind()); });
  example.addEventListener('click', () => run('examples/data', 'path'));
  return form;
}

// The URL ends its line: zero-deps.test.mjs reads `import'` plus a later quote as a module specifier.
const postImport = (source, kind) => api('POST', '/api/import',
  { source, kind });

async function doImport(source, kind) {
  setBusy(true);
  try {
    const res = await postImport(source, kind);
    state = { ...res.state, updates: state && state.updates };
    await refresh();
    if (location.hash !== '#/') location.hash = '#/'; else render();
  } finally {
    setBusy(false);
  }
}

function onboardingView() {
  return h('section', { class: 'onboard', 'aria-labelledby': 'ob-h' },
    h('h1', { id: 'ob-h', text: 'Connect your data repo' }),
    h('p', { class: 'lede', text: 'alate shows every file in the repo that provisions your agents: rules, the user layer, skills, plugins, and project snapshots. You can edit any of them here. alate commits and pushes each change.' }),
    sourceForm({ submitLabel: 'Import' }));
}

// ---------- settings ----------

function settingsView() {
  const src = state.source;
  // The commit row keeps the full sha whenever the source stores one (the card's
  // "full sha kept in the Commit row"); the label sits in front of it.
  const commitText = src.commitLabel
    ? (src.importedSha && src.importedSha !== src.commitLabel ? src.commitLabel + ' (' + src.importedSha + ')' : src.commitLabel)
    : (src.importedSha || 'not recorded');
  const sheet = h('article', { class: 'sheet settings' }, h('header', { class: 'sheet-head' }, h('h1', { text: 'Settings' })));

  const sourceBody = h('div');
  const showSource = () => {
    sourceBody.textContent = '';
    sourceBody.append(
      h('dl', { class: 'kv' },
        h('dt', { text: 'Type' }), h('dd', { text: src.kind === 'repo' ? 'GitHub repo' : 'Local path' }),
        h('dt', { text: 'Source' }), h('dd', { text: src.kind === 'repo' ? src.spec : src.name }),
        h('dt', { text: 'Commit' }), h('dd', { text: commitText }),
        h('dt', { text: 'Imported' }), h('dd', { text: new Date(src.importedAt).toLocaleString() + ' (' + relTime(src.importedAt) + ')' })),
      h('div', { class: 'row' },
        h('button', { type: 'button', class: 'btn', onclick: async (ev) => {
          ev.target.disabled = true; ev.target.textContent = 'Importing…';
          try { await doImport(src.spec, src.kind); } catch (e) { ev.target.disabled = false; ev.target.textContent = 'Import again'; alertLine(sourceBody, e.message); }
        }, text: 'Import again' }),
        h('button', { type: 'button', class: 'btn quiet', onclick: () => {
          sourceBody.textContent = '';
          sourceBody.append(sourceForm({ submitLabel: 'Import this source', onCancel: showSource }));
          sourceBody.querySelector('input[type="text"]').focus();
        }, text: 'Change source' })));
  };
  showSource();
  sheet.append(part('Data source', null, sourceBody));

  // GitHub key: write-only on the server.
  const s = settings || { tokenSet: false, autoUpdate: false };
  const tokenInput = h('input', { type: 'password', id: 'gh-token', autocomplete: 'off', spellcheck: 'false', placeholder: 'ghp_… or github_pat_…' });
  const tokenStatus = h('p', { class: 'form-status', role: 'status', text: s.tokenSet ? 'A GitHub key is stored.' : 'No GitHub key is stored.' });
  const saveKey = async () => {
    try {
      settings = await api('POST', '/api/settings', { token: tokenInput.value });
      tokenInput.value = '';
      tokenStatus.textContent = settings.tokenSet ? 'Key saved. A GitHub key is stored.' : 'Key removed. No GitHub key is stored.';
    } catch (e) { tokenStatus.textContent = e.message; }
  };
  tokenInput.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Enter' || ev.isComposing || ev.keyCode === 229) return;
    ev.preventDefault();
    saveKey();
  });
  const auto = h('input', { type: 'checkbox', id: 'auto-update', checked: s.autoUpdate });
  auto.addEventListener('change', async () => {
    try { settings = await api('POST', '/api/settings', { autoUpdate: auto.checked }); } catch (e) { auto.checked = !auto.checked; tokenStatus.textContent = e.message; }
  });
  sheet.append(part('GitHub key', null,
    h('p', { class: 'note', text: 'alate uses this key to clone and push the data repo and to check for updates. The server stores it in its config file and never sends it back. Save an empty field to remove it.' }),
    h('div', { class: 'field' }, h('label', { for: 'gh-token', text: 'Personal access token' }), h('div', { class: 'row' }, tokenInput, h('button', { type: 'button', class: 'btn', onclick: saveKey, text: 'Save key' }))),
    tokenStatus,
    h('label', { class: 'check' }, auto, 'Import again automatically when the GitHub repo has new commits')));

  // App key for Ottr and other callers.
  const out = h('div', { role: 'status' });
  const currentKey = h('input', { type: 'password', id: 'current-key', autocomplete: 'current-password', spellcheck: 'false' });
  const keyBtn = h('button', { type: 'button', class: 'btn quiet', text: 'Create a new app key' });
  keyBtn.addEventListener('click', async () => {
    if (!currentKey.value) { out.textContent = 'Enter the current app key.'; return; }
    if (!confirm('Create a new app key? The current key stops working immediately.')) return;
    keyBtn.disabled = true;
    try {
      const { key } = await api('POST', '/api/key', { key: currentKey.value });
      currentKey.value = '';
      out.textContent = '';
      out.append(h('code', { class: 'key-value', text: key }),
        h('button', { type: 'button', class: 'btn quiet', onclick: () => navigator.clipboard.writeText(key), text: 'Copy key' }),
        h('p', { class: 'note', text: 'alate shows this key once. Store it in the caller now.' }));
    } catch (e) { out.textContent = e.status === 403 ? 'The current app key is wrong.' : e.message; } finally { keyBtn.disabled = false; }
  });
  sheet.append(part('App key', null,
    h('p', { class: 'note', text: 'Callers such as Ottr send this key as "Authorization: Bearer <key>" to POST /config and POST /provision.' }),
    h('p', { class: 'note', text: 'To create a new key, enter the current key first. The new key also ends every dashboard session.' }),
    h('div', { class: 'field' }, h('label', { for: 'current-key', text: 'Current app key' }), currentKey),
    keyBtn, out));
  return sheet;
}

function alertLine(parent, msg) {
  parent.querySelector('.form-error')?.remove();
  parent.append(h('p', { class: 'form-error', role: 'alert', text: msg }));
}

const isDirty = (d) => d.isNew || d.text !== d.original;

// A textarea always holds LF. The editor diffs LF text and writes CRLF back when the file had it,
// so a save never rewrites every line ending of a Windows checkout.
const lf = (s) => (s ?? '').replaceAll('\r\n', '\n');
const loaded = (f) => ({ base: f.hash, original: lf(f.content), eol: /\r\n/.test(f.content ?? '') ? '\r\n' : '\n', binary: f.binary, bytes: f.bytes });

function markText(hk) {
  const first = hk.start + 1;
  const range = hk.count > 1 ? 'Lines ' + first + '–' + (first + hk.count - 1) : 'Line ' + first;
  if (!hk.count) return hk.start === 0 ? plural(hk.old.length, 'line') + ' deleted at the top' : plural(hk.old.length, 'line') + ' deleted after line ' + hk.start;
  if (!hk.old.length) return range + ' added';
  return range + ' changed';
}

function quoteOf(hk) {
  if (!hk.old.length) return null;
  const line = hk.old.find((l) => l.trim()) ?? hk.old[0];
  const text = line.length > 90 ? line.slice(0, 90) + '…' : line || '(empty line)';
  return hk.old.length > 1 ? text + ' (and ' + plural(hk.old.length - 1, 'more line') + ')' : text;
}

// ---------- file view ----------

let editor = null; // { path, draft, textarea, backdrop, margin, stack, status, commit, discard }
// Bundle name lists get a checklist tab; the chosen tab carries over between list files.
const LIST_FILE_RE = /^bundles\/[^/]+\/(skills|plugins)\.txt$/;
let listMode = false;

async function fileView(path) {
  const galley = $('galley');
  let d = drafts.get(path);
  if (!d) {
    galley.append(h('p', { class: 'sheet meta', role: 'status', text: 'Opening ' + path + '…' }));
    try {
      const f = await api('GET', '/api/file?path=' + encodeURIComponent(path));
      d = { ...loaded(f), text: lf(f.content) };
      drafts.set(path, d);
    } catch (e) {
      if (parseRoute().path !== path) return;
      const head = h('header', { class: 'sheet-head' }, h('h1', { text: path }),
        h('p', { class: 'lede alert', text: e.status === 404 ? 'This file is not in the imported snapshot. It may be deleted, or the index is out of date.' : e.message }),
        h('p', null, h('a', { href: '#/', text: 'Back to the overview' })));
      galley.textContent = '';
      galley.append(h('article', { class: 'sheet' }, head));
      // The error sheet consumes a pending note too, or it would linger for a later view.
      flashInto(head);
      applyNote(); // a pending result note rides the failed-load sheet head as well
      return;
    }
    if (parseRoute().path !== path) return; // the visitor moved on while it loaded
  }
  galley.textContent = '';
  mountEditor(path, d);
}

function describe(path) {
  const inv = state.inventory || {};
  const rule = (inv.rules || []).find((r) => r.name === path);
  if (rule) return rule.description;
  const skill = (inv.user?.skills || []).find((s) => s.path === path);
  return skill ? skill.description : null;
}

function mountEditor(path, d) {
  const galley = $('galley');
  galley.classList.add('editing');
  const name = path.split('/').pop();
  const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : 'repo root';
  const group = groupOf(path);

  const deleteBtn = d.isNew ? null : h('button', { type: 'button', class: 'btn danger', text: 'Delete file' });
  // A file inside a skill or project folder also offers the delete of the whole folder.
  const ent = d.isNew ? null : entryOf(path);
  const deleteEntryBtn = ent ? h('button', { type: 'button', class: 'btn danger', text: 'Delete ' + ent.kind }) : null;
  const head = h('header', { class: 'file-head' },
    h('div', { class: 'title sheet-head' },
      h('h1', { text: name }),
      h('p', { class: 'meta', text: [group.name, dir, d.isNew ? 'new file' : bytes(d.bytes)].join(' · ') }),
      describe(path) ? h('p', { class: 'lede clamp', text: describe(path) }) : null),
    h('div', { class: 'actions' }, deleteEntryBtn, deleteBtn));

  if (d.binary) {
    galley.append(head, h('div', { class: 'binary' },
      h('p', { text: 'This is a binary file (' + bytes(d.bytes) + '). alate can delete it, but it cannot edit it as text.' })));
    showFlash(head.querySelector('.sheet-head'));
    if (deleteBtn) deleteBtn.addEventListener('click', () => deleteFile(path, d, deleteBtn, galley.querySelector('.binary')));
    if (deleteEntryBtn) deleteEntryBtn.addEventListener('click', () => deleteEntry(ent, deleteEntryBtn, galley.querySelector('.binary')));
    return;
  }

  const textarea = h('textarea', { 'aria-label': 'Text of ' + path, spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off', wrap: 'soft' });
  textarea.value = d.text;
  const backdrop = h('div', { class: 'backdrop', 'aria-hidden': 'true' });
  const stack = h('div', { class: 'stack' }, backdrop, textarea);
  const margin = h('aside', { class: 'margin', 'aria-label': 'Changes in this file' });
  const scroller = h('div', { class: 'paper-scroll' }, h('div', { class: 'editor' }, stack, margin));

  const msgInput = h('input', { type: 'text', id: 'commit-msg', maxlength: '500', autocomplete: 'off', spellcheck: 'true', placeholder: 'alate: ' + (d.isNew ? 'add ' : 'edit ') + path });
  const status = h('p', { class: 'status', role: 'status' });
  const discard = h('button', { type: 'button', class: 'btn quiet', text: 'Discard changes' });
  const commit = h('button', { type: 'submit', class: 'btn', text: 'Commit and push' });
  const press = h('form', { class: 'press', 'aria-label': 'Commit' },
    h('div', { class: 'msg' }, h('label', { for: 'commit-msg', text: 'Commit message' }), msgInput),
    discard, commit, status);

  // Checklist tab for a bundle's skills.txt or plugins.txt: one checkbox per snapshot item.
  // A toggle edits the same draft text as the Text tab, so proof marks and the commit bar
  // work unchanged.
  const listKind = LIST_FILE_RE.exec(path)?.[1];
  let tabs = null, checklist = null, refreshList = null;
  if (listKind) {
    const count = h('p', { class: 'note', role: 'status' });
    const list = h('ul', { class: 'checklist' });
    checklist = h('div', { class: 'paper-scroll checklist-pane' }, count, list);
    refreshList = () => {
      const kind = listKind === 'plugins' ? 'plugin' : 'skill';
      const nameRe = kind === 'plugin' ? PLUGIN_NAME : SKILL_NAME;
      // A snapshot folder whose name the install refuses (My_Skill) gets no checkbox: a
      // tick would write a line the install refuses. A listed line of it shows as a
      // refused row, and the count stays against the tickable names only. One row per
      // name: the snapshot can hold two skill directories of one basename (ALAT-323),
      // and two rows would toggle the same list line without repainting each other
      // and would count the name twice.
      const known = [];
      for (const s of arrayOf(state.inventory?.user?.[listKind])) {
        const name = String(s.name ?? '');
        if (name && nameRe.test(name) && !known.some(k => k.name === name)) known.push({ name, desc: s.description || s.version || '' });
      }
      const rows = checklistRows(d.text, kind, known.map((k) => k.name));
      const setCount = () => { const now = checklistRows(d.text, kind, known.map((k) => k.name)); const offered = [...known.map((k) => k.name), ...now.extra]; count.textContent = offered.filter((n) => now.names.has(n)).length + ' of ' + offered.length + ' ' + listKind + ' in this bundle.' + (now.refused.length ? ' The install refuses ' + (now.refused.length === 1 ? '1 line' : now.refused.length + ' lines') + ' of this list.' : '') + ' Each change shows as a proof mark on the Text tab. Commit below.'; };
      list.textContent = '';
      for (const it of [...known, ...rows.extra.map((n) => ({ name: n, desc: 'Not in this snapshot.' }))].sort((a, b) => a.name.localeCompare(b.name))) {
        const cb = h('input', { type: 'checkbox', checked: rows.names.has(it.name) });
        cb.addEventListener('change', () => { d.text = setListName(d.text, it.name, cb.checked); textarea.value = d.text; setCount(); schedulePaint(); });
        list.append(h('li', null, h('label', null, cb, h('span', { class: 'name', text: it.name }), it.desc ? h('span', { class: 'desc', text: it.desc }) : null)));
      }
      for (const line of rows.refused.sort()) {
        list.append(h('li', { class: 'refused' }, h('span', { class: 'glyph', 'aria-hidden': 'true' }), h('span', { class: 'name', text: line }), h('span', { class: 'desc', text: 'The install refuses this line. Fix it on the Text tab.' })));
      }
      setCount();
    };
    const tText = h('button', { type: 'button', text: 'Text' });
    const tList = h('button', { type: 'button', text: 'Checklist' });
    const setMode = (on) => {
      listMode = on;
      scroller.hidden = on; checklist.hidden = !on;
      tText.setAttribute('aria-pressed', String(!on)); tList.setAttribute('aria-pressed', String(on));
      if (on) refreshList(); else paint();
    };
    tText.addEventListener('click', () => setMode(false));
    tList.addEventListener('click', () => setMode(true));
    tabs = h('div', { class: 'view-tabs', role: 'group', 'aria-label': 'View' }, tText, tList);
    setMode(listMode);
  }

  galley.append(...[head, tabs, scroller, checklist, press].filter(Boolean));
  // The error flash lands here when the editor mounts after the failure; it is one-shot
  // (flashInto's contract). The result note rides the press bar too and render()'s
  // applyNote rewrites it on every later render, so a poll rebuild cannot erase it; the
  // next navigation or write clears it.
  if (flash) { status.className = flashAlert ? 'status alert' : 'status ok'; status.textContent = flash; flash = null; flashAlert = false; }
  if (note) { status.className = 'status' + (note.alert ? ' alert' : ' ok'); status.textContent = note.text; }
  editor = { path, d, textarea, backdrop, margin, stack, status, commit, discard, msgInput };

  textarea.addEventListener('input', () => { d.text = textarea.value; schedulePaint(); });
  textarea.addEventListener('keydown', (ev) => {
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 's') { ev.preventDefault(); press.requestSubmit(); }
  });
  press.addEventListener('submit', (ev) => { ev.preventDefault(); saveFile(path, d); });
  discard.addEventListener('click', () => {
    if (!confirm('Discard your changes to ' + path + '?')) return;
    if (d.isNew) { drafts.delete(path); location.hash = '#/'; return; }
    d.text = d.original; textarea.value = d.text; status.textContent = ''; paint(); if (listMode && refreshList) refreshList();
  });
  if (deleteBtn) deleteBtn.addEventListener('click', () => deleteFile(path, d, deleteBtn, status));
  if (deleteEntryBtn) deleteEntryBtn.addEventListener('click', () => deleteEntry(ent, deleteEntryBtn, status));
  paint();
}

let paintQueued = false;
function schedulePaint() {
  if (paintQueued) return;
  paintQueued = true;
  requestAnimationFrame(() => { paintQueued = false; paint(); });
}

// Rebuild the line mirror behind the textarea, then place one proof mark per hunk beside its lines.
function paint() {
  if (!editor || !editor.textarea.isConnected) return;
  const { d, backdrop, margin, stack, commit, discard } = editor;
  const lines = d.text.split('\n');
  const hunks = d.isNew ? (d.text ? [{ start: 0, count: lines.length, old: [] }] : []) : diffLines(d.original.split('\n'), lines);
  const changed = new Set();
  const frag = document.createDocumentFragment();
  const rows = lines.map((l) => { const div = document.createElement('div'); div.className = 'ln'; div.textContent = l || ' '; frag.append(div); return div; });
  for (const hk of hunks) {
    for (let k = 0; k < hk.count; k++) changed.add(hk.start + k);
    if (!hk.count) {
      if (hk.start < rows.length) rows[hk.start].classList.add('del-above'); else rows[rows.length - 1].classList.add('del-below');
    }
  }
  for (const k of changed) rows[k]?.classList.add('chg');
  backdrop.textContent = '';
  backdrop.append(frag);

  margin.textContent = '';
  if (!hunks.length) {
    margin.append(h('h2', { text: 'Proof marks' }), h('p', { class: 'clean', text: 'No changes yet. Each change you make gets a mark here.' }));
  } else {
    const marks = hunks.map((hk) => {
      const row = rows[Math.min(hk.start, rows.length - 1)];
      const mk = h('div', { class: hk.count ? 'mark' : 'mark del' }, markText(hk), quoteOf(hk) ? h('q', { text: quoteOf(hk) }) : null);
      mk.dataset.top = String(stack.offsetTop + row.offsetTop);
      margin.append(mk);
      return mk;
    });
    let floor = 0;
    for (const mk of marks) {
      const top = Math.max(+mk.dataset.top, floor);
      mk.style.top = top + 'px';
      floor = top + mk.offsetHeight + 8;
    }
  }
  const dirty = isDirty(d);
  commit.disabled = !dirty || busy > 0;
  discard.disabled = !dirty || busy > 0;
  updateDirtyMarker(editor.path, dirty);
}

function updateDirtyMarker(path, dirty) {
  const a = $('tree').querySelector('a[aria-current="page"]');
  if (!a || a.getAttribute('title') !== path || a.classList.contains('dirty') === dirty) return;
  a.classList.toggle('dirty', dirty);
  a.querySelector('.visually-hidden')?.remove();
  if (dirty) a.append(h('span', { class: 'visually-hidden', text: ' (unsaved)' }));
}

// One write must not fire while another runs: busy counts the running writes and
// imports, and every control that starts one (the chip ×, the Add pickers with their
// buttons, the turn-on button, the index + buttons, and the open index name field) is
// disabled while the count is above zero. Each control's idle rule rides along (the
// assign Add also needs a chosen bundle), so unlocking restores exactly the idle state,
// and a render that happens while a write runs mounts its fresh controls disabled too.
const bundleGateRules = new WeakMap();
function gateControl(el, idle) {
  bundleGateRules.set(el, idle || null);
  const want = busy > 0 || !!(idle && idle());
  if (el.disabled !== want) el.disabled = want;
}
function paintBundleGates() {
  const locked = busy > 0;
  const visit = (el) => {
    if (bundleGateRules.has(el)) {
      const want = locked || !!bundleGateRules.get(el)?.();
      if (el.disabled !== want) el.disabled = want;
    }
    for (const c of el.children || []) visit(c);
  };
  visit($('galley'));
  visit($('tree'));
}

function setBusy(on) {
  busy += on ? 1 : -1;
  paintBundleGates();
  if (!editor) return;
  editor.textarea.readOnly = busy > 0;
  editor.commit.textContent = busy > 0 ? 'Pushing…' : 'Commit and push';
  paint();
}

async function saveFile(path, d) {
  const { status, msgInput } = editor;
  status.className = 'status';
  if (!isDirty(d)) return;
  setBusy(true);
  note = null; // a press supersedes the previous note
  status.textContent = 'Committing and pushing ' + path + '…';
  try {
    const content = d.eol === '\r\n' ? d.text.replaceAll('\n', '\r\n') : d.text;
    // A draft from the index + carries its entry: the server writes the references too.
    const res = d.entry && d.isNew
      ? await api('POST', '/api/entry', { action: 'create', kind: d.entry.kind, name: d.entry.name, bundle: d.entry.bundle || undefined, content, message: msgInput.value.trim() || undefined })
      : await api('PUT', '/api/file', { path, content, base: d.isNew ? null : d.base, message: msgInput.value.trim() || undefined });
    await afterWrite(res);
    // Remount from the new snapshot; the press bar shows the result.
    drafts.delete(path);
    setNote(pushNote(res, 'Saved ' + path), !res.pushed);
    render();
  } catch (e) {
    status.className = 'status error';
    if (e.status === 409 && /changed/i.test(e.message)) await rebase(path, d, status);
    else status.textContent = e.message;
  } finally {
    setBusy(false);
  }
}

// The file changed upstream: import the new snapshot, keep the visitor's text, and compare it
// with the new version.
async function rebase(path, d, status) {
  status.textContent = 'agent-data changed this file since you opened it. Reading the new version…';
  try {
    const src = state.source;
    const res = await postImport(src.spec, src.kind);
    await afterWrite(res);
    renderTree();
  } catch (e) { status.textContent = e.message; return; }
  try {
    const f = await api('GET', '/api/file?path=' + encodeURIComponent(path));
    Object.assign(d, loaded(f), { isNew: false });
    status.textContent = 'agent-data changed this file since you opened it. Your text is still here. The marks now compare it with the new version. Check them, then commit again.';
  } catch (e) {
    if (e.status !== 404) { status.textContent = e.message; return; }
    Object.assign(d, { base: null, original: '', isNew: true });
    status.textContent = 'agent-data no longer has this file. Your text is still here. Commit to add it again.';
  }
}

// The action each note names first (ui-ux-check rules 34 and 37), so a note that lands
// away from its control — another file's press bar, the sheet head — still says what ran.
function actionNote(body) {
  if (body.action === 'create') return 'Created bundle ' + body.name;
  if (body.action === 'turn-on') return 'Turned on bundles';
  if (body.action === 'assign') return 'Added ' + body.bundle + ' to ' + body.project;
  if (body.action === 'unassign') return 'Removed ' + body.bundle + ' from ' + body.project;
  if (body.action === 'add') return 'Added ' + body.name + ' to ' + body.bundle;
  return 'Committed the change';
}

function pushNote(res, subject) {
  const sha = res.commit ? res.commit.slice(0, 7) : '';
  if (res.pushed) return subject + ': pushed ' + sha + '. agent-data has the change.';
  if (sha) return subject + ': committed ' + sha + ', but did not push' + (res.warning ? ': ' + res.warning : '.');
  return subject + '. The folder is not a git checkout, so there is no commit.';
}

async function deleteFile(path, d, btn, statusEl) {
  if (!confirm('Delete ' + path + ' from agent-data? alate commits and pushes the deletion.')) return;
  btn.disabled = true;
  setBusy(true);
  note = null; // a press supersedes the previous note
  try {
    const res = await api('DELETE', '/api/file', { path, base: d.base, message: editor?.msgInput.value.trim() || undefined });
    await afterWrite(res);
    drafts.delete(path);
    // The hash moves first, so the note names the overview it lands on and the
    // hashchange handler keeps it.
    location.hash = '#/';
    setNote(pushNote(res, 'Deleted ' + path).replace('the change', 'the deletion'), !res.pushed);
  } catch (e) {
    statusEl.className = 'status error';
    statusEl.textContent = e.message;
    btn.disabled = false;
  } finally {
    setBusy(false);
  }
}

// A thrown action failure rides the one-shot flash below; the write's result note rides
// the persistent note model after it. The two never hold content at once: every write
// nulls the note at its start, and an action answers either with a result note or with a
// thrown error.

let flash = null; // one-shot status line after a navigation
let flashAlert = false; // the pending flash is an error: its carriers style it as an alert

// Shows the pending flash on the view that is current now: every view but the file view
// carries it in the sheet head here, and a file view mounts it into its press bar when
// the editor mounts (mountEditor); the binary and failed-load file views have no press
// bar, so they pass their own sheet head. A direct render() never runs the hashchange
// handler, so every flash set around one must call this, or the note lingers for a
// later, unrelated view. An error flash announces itself with the alert class and role,
// where the success note rides the plain lede status line (flashInto).
function showFlash(into) {
  if (!flash || (!into && parseRoute().view === 'file')) return;
  flashInto(into ?? $('galley').querySelector('.sheet-head'));
}

// Writes the pending flash into a sheet head and clears it. The one-shot flash has one
// consumer per landing place: showFlash for the non-file views, the editor's press bar
// and the binary view's head in mountEditor, the error sheet's head in fileView, and the
// failure catch's in-place write for a view that already mounted. An error flash
// announces itself with the alert class and role, where the success note rides the plain
// lede status line.
function flashInto(head) {
  if (!head || !flash) return;
  head.append(h('p', { class: flashAlert ? 'lede alert' : 'lede', role: flashAlert ? 'alert' : 'status', text: flash }));
  flash = null;
  flashAlert = false;
}

// The last write's result note: { text, alert, slot, hash }. Every render re-applies it
// through applyNote(), so the 60 s poll cannot erase it (ui-ux-check rule 34: a failed
// push must stay visible until the visitor acts). It clears when the visitor acts: the
// hashchange handler drops a note that names another view's hash, and the next write
// nulls it at its start. A failed push carries the alert style in every carrier.
let note = null;
// The Overview's section status lines of the current render, by their note-slot name;
// render() clears the map before the view builds, so applyNote() never writes a line
// that a re-render has detached.
const noteSlots = new Map();
const setNote = (text, alert, slot) => { note = { text, alert: !!alert, slot: slot || null, hash: location.hash }; };

// Writes the pending note onto the carrier of the view that is current now, and render()
// runs it after every rebuild. The Overview slot line wins; a mounted editor already
// took the note into its press bar at mount (mountEditor), and every other view — and a
// file view with no press bar, such as a binary or failed-load one — carries it in its
// sheet head.
function applyNote() {
  if (!note) return;
  const line = note.slot ? noteSlots.get(note.slot) : null;
  if (line) { line.className = 'status' + (note.alert ? ' alert' : ''); line.textContent = note.text; return; }
  const route = parseRoute();
  if (route.view === 'file' && editor && editor.path === route.path) return; // the press bar carries it
  $('galley').querySelector('.sheet-head')?.append(h('p', { class: 'lede' + (note.alert ? ' alert' : ''), role: 'status', text: note.text }));
}

async function afterWrite(res) {
  if (res && res.state) state = { ...res.state, updates: res.state.updates ?? (state && state.updates) };
  files = (await api('GET', '/api/files')).files;
  renderShell();
}

// ---------- new file ----------

function newFileView() {
  const galley = $('galley');
  const input = h('input', { type: 'text', id: 'new-path', autocomplete: 'off', spellcheck: 'false', placeholder: 'my-rule.md' });
  const err = h('p', { class: 'form-error', role: 'alert', hidden: true });
  const form = h('form', { class: 'path-field' },
    h('label', { for: 'new-path', text: 'Path of the new file' }),
    h('p', { class: 'hint', text: 'Relative to the repo root. Examples: a rule is "my-rule.md", a skill is "user/omp/agent/skills/my-skill/SKILL.md".' }),
    h('div', { class: 'row' }, input, h('button', { type: 'submit', class: 'btn', text: 'Start the file' })),
    err);
  form.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const p = input.value.trim().replace(/^\/+/, '');
    // The server's safeRelPath owns the rule; this mirrors it, including the NTFS alias
    // segments (lib/data.mjs isGitSegment): '.git.', '.git ' and 'git~<n>' reach the
    // source tree's .git directory on Windows.
    const bad = !p || p.includes('\\') || p.split('/').some((s) => {
      if (!s || s === '.' || s === '..') return true;
      const t = s.replace(/[. ]+$/, '');
      return /^\.git$/i.test(t) || /^git~\d+$/i.test(t);
    });
    if (bad) { err.textContent = 'Use a relative path with "/" between folders, without "..", empty parts, or .git.'; err.hidden = false; return; }
    if (files.some((f) => f.path === p)) { location.hash = fileHref(p); return; }
    drafts.set(p, { base: null, original: '', text: '', binary: false, bytes: 0, isNew: true });
    location.hash = fileHref(p);
  });
  galley.append(h('article', { class: 'sheet' }, h('header', { class: 'sheet-head' }, h('h1', { text: 'New file' })), form));
  input.focus();
}

// ---------- loading and refresh ----------

async function refresh() {
  const next = await api('GET', '/api/state');
  const changedImport = !state || !state.source || !next.source || state.source.importedAt !== next.source.importedAt;
  state = next;
  if (state.source && (changedImport || !files.length)) files = (await api('GET', '/api/files')).files;
  if (!settings) settings = await api('GET', '/api/settings').catch(() => null);
}

async function load() {
  try {
    await refresh();
    render();
  } catch (e) {
    if (e.status === 401) return; // api() already switched to the login view
    const galley = $('galley');
    galley.textContent = '';
    galley.append(h('section', { class: 'onboard' },
      h('h1', { text: 'alate is not answering' }),
      h('p', { class: 'lede alert', text: 'The page could not load data from the alate server (' + e.message + '). Check that "node server.ts" is running.' }),
      h('button', { type: 'button', class: 'btn', onclick: load, text: 'Try again' })));
  }
}

window.addEventListener('hashchange', () => {
  document.body.classList.remove('index-open');
  $('files-toggle').setAttribute('aria-expanded', 'false');
  editor = null;
  // The visitor acted: a note that names another view dies here, so it never surfaces on
  // an unrelated view. A note set for the view this navigation opens (a deletion note for
  // the overview) survives and lands below.
  if (note && note.hash !== location.hash) note = null;
  render();
  $('galley').scrollTop = 0;
  showFlash();
});

window.addEventListener('beforeunload', (ev) => {
  if ([...drafts.values()].some(isDirty)) ev.preventDefault();
});
window.addEventListener('resize', schedulePaint);

// One handler for both import controls (the masthead #import-now button and the
// banner's "Import them now"): it disables and relabels its button while the import
// runs, surfaces a failure as an alert line instead of an unhandled rejection, and
// refuses a second import while one runs — the busy check also covers a click on the
// other button, whose own disabled state cannot guard it. Each button restores its own
// idle label, so the banner keeps "Import them now".
async function runImport(btn) {
  if (busy) return;
  const idle = btn.textContent;
  btn.disabled = true; btn.textContent = 'Importing…';
  try {
    await doImport(state.source.spec, state.source.kind);
  } catch (e) {
    alertLine($('galley').querySelector('.sheet-head') ?? $('galley'), 'Import failed: ' + e.message + ' The current snapshot stays in use.');
  } finally {
    btn.textContent = idle;
    btn.disabled = false;
  }
}

$('import-now').addEventListener('click', () => runImport($('import-now')));
$('filter').addEventListener('input', (ev) => { filterText = ev.target.value.trim(); renderTree(); });
$('files-toggle').addEventListener('click', () => {
  const open = !document.body.classList.contains('index-open');
  document.body.classList.toggle('index-open', open);
  $('files-toggle').setAttribute('aria-expanded', String(open));
});

// True when a poll repaint would destroy unfinished work in the galley: a picker the
// visitor moved off its fresh-render state (the "Add bundle…" placeholder, or a shelf
// picker moved past its first option) loses the choice, an open confirm closes, and
// focus falls to <body>. Focus on the galley element itself (its tabindex=-1 makes it
// the click and skip-link target) holds no input and does not count. Only the DOM
// rebuild defers; the tick's state refresh still runs. Exported for the server.test.mjs
// DOM shim.
export function galleyInUse() {
  const galley = $('galley');
  const focusEl = document.activeElement;
  return [...galley.querySelectorAll('select')].some((sel) => sel.selectedIndex > 0)
    || !!galley.querySelector('.confirm:not([hidden])')
    || (focusEl != null && focusEl !== galley && galley.contains(focusEl));
}

// One predicate for both checkpoints of the poll (before and after its state request):
// a write runs, the tab is hidden, no snapshot is loaded, or the index holds an inline
// name field. One call site per checkpoint means they cannot drift apart, and a new
// guard added here covers both. Exported for the server.test.mjs DOM shim.
export function tickBlocked() {
  return busy > 0 || document.hidden || !state || !state.source || !!$('tree').querySelector('.tree-new');
}

// The note the last write parked, or null once a view consumed it: the binary and
// failed-load file views spend it in their sheet heads, so it never lingers for a
// later, unrelated view. Exported for the server.test.mjs DOM shim.
export function flashPending() {
  return flash;
}

// Poll so server-side imports and update checks show up. Never repaint a view with input
// in it: the index's inline name field or a write skips the whole tick (tickBlocked),
// and a galley holding unfinished work — a picker choice, an open confirm, or keyboard
// focus — keeps its DOM and only misses that repaint; the state refresh above still runs.
setInterval(async () => {
  if (tickBlocked()) return;
  try {
    await refresh();
    if (tickBlocked()) return;
    renderShell();
    renderTree();
    const v = parseRoute().view;
    if ((v === 'overview' || v === 'updates') && !galleyInUse()) render();
  } catch { /* the next tick retries; load() shows hard failures */ }
}, 60000);

// ---------- login (app key over a non-loopback bind) ----------
// ---------- theme ----------

// Three-state switch, defaulting to system: stored in localStorage, resolved to an
// explicit [data-theme] on <html>. The head bootstrap in index.html does the same
// resolution before first paint; this section owns everything after it.
const THEMES = ['system', 'light', 'dark'];
const THEME_KEY = 'alate.theme';
const mqDark = matchMedia('(prefers-color-scheme: dark)');

function storedTheme() {
  try {
    const t = localStorage.getItem(THEME_KEY);
    return THEMES.includes(t) ? t : 'system';
  } catch { return 'system'; }
}

function applyTheme() {
  const choice = storedTheme();
  document.documentElement.dataset.theme = choice === 'system' ? (mqDark.matches ? 'dark' : 'light') : choice;
  $('theme-toggle').textContent = 'Theme: ' + choice;
}

$('theme-toggle').addEventListener('click', () => {
  const next = THEMES[(THEMES.indexOf(storedTheme()) + 1) % THEMES.length];
  try { localStorage.setItem(THEME_KEY, next); } catch { /* session-only choice */ }
  applyTheme();
});

// Follow the OS while on system.
mqDark.addEventListener('change', () => { if (storedTheme() === 'system') applyTheme(); });

applyTheme();


function showLogin() {
  $('login-error').hidden = true;
  $('login-view').hidden = false;
  $('login-key').focus();
}

$('login-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const key = $('login-key').value;
  $('login-error').hidden = true;
  if (!key) { $('login-error').textContent = 'Enter the app key.'; $('login-error').hidden = false; $('login-key').focus(); return; }
  $('login-btn').disabled = true;
  try {
    const res = await fetch('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key }),
    });
    if (!res.ok) {
      const err = $('login-error');
      err.textContent = res.status === 401 ? 'Wrong key. Use the key that the server printed at startup, or the one in server-config.json.' : 'Sign-in failed (' + res.status + '). Try again.';
      err.hidden = false;
      return;
    }
    $('login-key').value = '';
    $('login-view').hidden = true;
    await load();
  } catch {
    const err = $('login-error');
    err.textContent = 'Could not reach the dashboard server.';
    err.hidden = false;
  } finally {
    $('login-btn').disabled = false;
  }
});
load();
// PWA: register the offline shell where the browser allows it (loopback and HTTPS).
// A plain-HTTP LAN bind has no secure context, so the property is absent and this skips.
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js');
