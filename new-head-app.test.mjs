import assert from 'node:assert/strict';
Object.defineProperty(globalThis, 'navigator', { value: globalThis.navigator, configurable: true, writable: true });
  // 82. The poll guard (ALAT-370): the 60 s poll must not repaint a galley that holds
  // unfinished input, and a bundle action must hold busy for its whole commit window
  // (saveFile and deleteFile do that through setBusy; runBundleAction never did), so a
  // tick during a commit cannot replace the section status with a detached element.
  // Same listener-recording boot as section 81, with these stub differences: setInterval
  // captures the poll callback so the test fires ticks directly, requestAnimationFrame
  // captures the paint flush for the editor draft, querySelector matches the selectors
  // the tick's guards and paint's dirty marker read ('.tree-new', '.tree-new input',
  // '.confirm:not([hidden])', 'a[aria-current="page"]') while everything else gets the
  // fresh element answer that renderShell expects, querySelectorAll walks the rendered
  // subtree for bare tag selectors so the picker guard runs against real selects,
  // elements carry parent pointers and isConnected so paint and newEntryButton work,
  // and the fetch stub can hold GET /api/state and POST /api/bundle, so a write can be
  // started while a tick's request pends. The tick's shared tickBlocked() predicate is
  // pinned directly, with the name field open and after Escape closed it.
  {
    const ids182 = new Map();
    const globals182 = ['document', 'window', 'Node', 'navigator', 'matchMedia', 'localStorage', 'location', 'setInterval', 'requestAnimationFrame', 'fetch'];
    const saved182 = Object.fromEntries(globals182.map((g) => [g, Object.getOwnPropertyDescriptor(globalThis, g)]));
    class StubNode182 {}
    class StubText182 extends StubNode182 {
      constructor(text) { super(); this.text = text; }
      get textContent() { return this.text; }
    }
    class StubEl182 extends StubNode182 {
      constructor(tag) {
        super();
        this.tag = tag;
        this.children = [];
        this.attrs = {};
        this.dataset = {};
        this.style = { setProperty() {} };
        this.hidden = false;
        this.scrollTop = 0;
        this.isConnected = true; // paint() bails on a detached textarea, so the stub stays attached
        this._text = null;
        this.listeners = {};
      }
      get textContent() { return this._text != null ? this._text : this.children.map((c) => c.textContent).join(''); }
      set textContent(v) { this._text = String(v); this.children.length = 0; }
      get className() { return this.attrs.class || ''; }
      set className(v) { this.attrs.class = v; }
      get classList() { return { toggle() {}, remove() {}, add() {}, contains: () => false }; }
      get disabled() { return this._disabled182; }
      set disabled(v) { this._disabled182 = v === true; }
      get value() { return this.attrs.value || ''; }
      set value(v) { this.attrs.value = String(v); }
      get firstChild() { return this.children[0]; }
      get title() { return this.attrs.title || ''; }
      set title(v) { this.attrs.title = v; }
      setAttribute(k, v) { this.attrs[k] = v; }
      removeAttribute(k) { delete this.attrs[k]; }
      getAttribute(k) { return this.attrs[k] != null ? this.attrs[k] : null; }
      append(...kids) {
        for (const k of kids) {
          if (k == null || k === false) continue;
          const node = k instanceof StubNode182 ? k : new StubText182(String(k));
          node.parent = this;
          this.children.push(node);
        }
      }
      // newEntryButton's form lands beside the folder summary: parent-aware insert.
      after(...nodes) {
        if (!this.parent) return;
        let at = this.parent.children.indexOf(this) + 1;
        for (const n of nodes) { n.parent = this.parent; this.parent.children.splice(at++, 0, n); }
      }
      remove() { if (this.parent) { const at = this.parent.children.indexOf(this); if (at >= 0) this.parent.children.splice(at, 1); this.parent = null; } }
      addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
      fire(type, ev) { for (const fn of this.listeners[type] || []) fn(ev || { preventDefault() {} }); }
      focus() {}
      subtree() { const out = []; const walk = (el) => { out.push(el); for (const c of el.children || []) walk(c); }; walk(this); return out; }
      contains(node) { return node != null && this.subtree().includes(node); }
      querySelector(sel) {
        if (sel === '.confirm:not([hidden])') return this.subtree().find((el) => el.attrs && el.attrs.class === 'confirm' && !el.hidden) ?? null;
        if (sel === '.tree-new') return this.subtree().find((el) => el.attrs && el.attrs.class === 'tree-new') ?? null;
        if (sel === 'a[aria-current="page"]') return this.subtree().find((el) => el.attrs && el.attrs['aria-current'] === 'page') ?? null;
        if (sel === '.tree-new input') {
          const form = this.subtree().find((el) => el.attrs && el.attrs.class === 'tree-new');
          return form ? form.children.find((c) => c.tag === 'input') ?? null : null;
        }
        return new StubEl182('div'); // renderShell's [data-view="updates"] probe and friends
      }
      // Bare tag selectors walk the rendered subtree ('select' for galleyInUse, 'a' for renderShell).
      querySelectorAll(sel) {
        if (/^[a-zA-Z][\w-]*$/.test(String(sel))) return this.subtree().filter((el) => el.tag === sel);
        return [];
      }
    }
    const document182 = {
      documentElement: new StubEl182('html'),
      body: new StubEl182('body'),
      hidden: false,
      activeElement: null,
      createElement: (tag) => new StubEl182(tag),
      createTextNode: (t) => new StubText182(String(t)),
      createDocumentFragment: () => new StubEl182('#fragment'),
      getElementById: (id) => {
        if (!ids182.has(id)) ids182.set(id, new StubEl182('div'));
        return ids182.get(id);
      },
    };
    const now182 = new Date().toISOString();
    const state182 = {
      source: { kind: 'repo', name: 'demo/data', ref: 'main', importedSha: 'c'.repeat(64), importedAt: now182 },
      updates: { updates: [], checkedAt: now182 },
      inventory: {
        rules: [], warnings: [],
        user: {
          configFiles: [], others: [], extensions: [],
          skills: [
            { path: 'user/omp/agent/skills/shared/SKILL.md', name: 'shared', description: 'Installs everywhere.', origin: 'https://github.com/demo/shared', bundles: ['core'], shelf: false },
            { path: 'user/omp/agent/skills/mshelf/SKILL.md', name: 'mshelf', description: 'Waiting on the shelf.', origin: 'https://github.com/demo/mshelf', bundles: [], shelf: true },
          ],
          plugins: [],
        },
        bundles: [
          { name: 'core', files: ['skills.txt'], skills: ['shared'], plugins: [], items: { apt: [], tools: [], env: [], requirements: [] } },
          { name: 'media', files: ['skills.txt'], skills: [], plugins: [], items: { apt: [], tools: [], env: [], requirements: [] } },
        ],
        projects: {
          contextFiles: [],
          named: [
            { name: 'alpha', extras: 0, files: 0, live: 'off', bundles: [], entries: [], effective: { skills: [{ item: 'shared', source: 'core' }], plugins: [], apt: [], env: [], requirements: [], tools: [] } },
          ],
        },
      },
    };
    const files182 = [{ path: 'apt.txt', bytes: 40 }, { path: 'bundles/core/skills.txt', bytes: 24 }, { path: 'bundles/media/skills.txt', bytes: 24 }];
    // The plain boot's state: the same repo with no bundles and no shelf flag, so the
    // Bundles part renders the turn-on step and its confirm instead of the board.
    const plainState182 = {
      source: state182.source,
      updates: state182.updates,
      inventory: {
        rules: [], warnings: [],
        user: {
          configFiles: [], others: [], extensions: [],
          skills: state182.inventory.user.skills.map((s) => ({ path: s.path, name: s.name, description: s.description, origin: s.origin })),
          plugins: [],
        },
        bundles: [],
        projects: { contextFiles: [], named: [{ name: 'alpha', extras: 0, files: 0, live: 'off', bundles: [], entries: [] }] },
      },
    };
    const posts182 = [];
    const gets182 = [];
    let plain182 = false;      // per-boot /api/state answer: plainState182 when true
    let hold182 = false;       // the next POST /api/bundle stays pending until released
    let release182 = null;
    let refuse182 = false;     // the next POST /api/bundle answers the 400 shape
    let holdState182 = false;  // the next GET /api/state stays pending until released
    let releaseState182 = null;
    const fetch182 = async (url, opts = {}) => {
      const u = String(url);
      const method = String(opts.method || 'GET').toUpperCase();
      if (method === 'POST' && u.includes('/api/bundle')) {
        posts182.push(JSON.parse(opts.body));
        if (hold182) return new Promise((res) => { release182 = res; });
        if (refuse182) return { ok: false, status: 400, json: async () => ({ error: 'bundles/core: unknown skill "ghost"' }) };
        return { ok: true, status: 200, json: async () => ({ ok: true, commit: 'f'.repeat(64), pushed: true, state: state182 }) };
      }
      if (method === 'GET') gets182.push({ url: u });
      if (method === 'GET' && u.includes('/api/state') && holdState182) return new Promise((res) => { releaseState182 = res; });
      if (method === 'GET' && u.includes('/api/file?')) {
        return { ok: true, status: 200, json: async () => ({ path: decodeURIComponent(u.split('path=')[1] || ''), hash: 'a'.repeat(64), content: '---\ndescription: Installs everywhere.\n---\n# shared\n', binary: false, bytes: 56 }) };
      }
      const st = plain182 ? plainState182 : state182;
      const out = u.includes('/api/state') ? st : u.includes('/api/files') ? { files: files182 } : u.includes('/api/settings') ? {} : null;
      return { ok: true, status: 200, json: async () => out };
    };
    let tick182 = null;
    let raf182 = null;
    try {
      Object.assign(globalThis, {
        document: document182,
        window: { addEventListener() {} },
        Node: StubNode182,
        navigator: {},
        matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
        localStorage: { getItem: () => null, setItem() {} },
        location: { hash: '#/' },
        setInterval: (fn) => { tick182 = fn; return 0; },
        requestAnimationFrame: (fn) => { raf182 = fn; return 0; },
      });
      globalThis.fetch = fetch182;
      const app182 = await import('/tmp/alat370-r2/head-app.js?alat370guard');
      const galley182 = document182.getElementById('galley');
      const settle182 = async (cond) => {
        for (let i = 0; i < 500 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
        return cond();
      };
      assert.ok(await settle182(() => galley182.children.length > 0), 'the stubbed dashboard rendered the bundles overview');
      const flat182 = (el, out = []) => { out.push(el); for (const c of el.children || []) flat182(c, out); return out; };

      // a. A fresh board holds nothing: no picker moved off its first option, no confirm
      // open, no focus inside the galley.
      assert.equal(app182.galleyInUse(), false, 'a fresh overview is not in use');

      // b. The picker branch, against the real rendered subtree: the alpha Add bundle
      // picker is a rendered select, so a wrong selector here ('input', say) cannot
      // pass. A select moved past its first option (the "Add bundle…" placeholder, or a
      // shelf picker moved off its first bundle) holds the galley; a select at its
      // fresh-render state does not.
      const alphaPick182 = () => flat182(galley182.children[0]).find((e) => e.tag === 'select' && e.attrs && e.attrs['aria-label'] === 'Add a bundle to alpha');
      assert.ok(alphaPick182(), 'the alpha Add bundle picker rendered');
      assert.deepEqual(galley182.querySelectorAll('select').map((s) => s.attrs['aria-label']).filter((l) => l === 'Add a bundle to alpha').length, 1, 'querySelectorAll walks the rendered subtree');
      alphaPick182().selectedIndex = 1; // the visitor chose 'media'
      assert.equal(app182.galleyInUse(), true, 'a picker moved off its first option holds the galley');
      alphaPick182().selectedIndex = 0;
      assert.equal(app182.galleyInUse(), false, 'pickers at their fresh-render state do not hold the galley');

      // b2. The moved picker holds the sheet across a whole tick, and frees it again at
      // its fresh-render state.
      alphaPick182().selectedIndex = 1;
      const sheetWithPick182 = galley182.children[0];
      await tick182();
      assert.equal(galley182.children[0], sheetWithPick182, 'a moved picker holds the sheet across a tick');
      alphaPick182().selectedIndex = 0;
      await tick182();
      assert.ok(galley182.children[0] !== sheetWithPick182, 'the tick repaints once the picker is back at its fresh-render state');

      // c. The focus branch, against real rendered elements: a shelf Add button holds
      // the galley, focus outside it does not, and focus on the galley element itself
      // (#galley has tabindex=-1, so a click on blank space or the skip link lands
      // there) holds no input and does not block the repaint.
      const shelfBtn182 = flat182(galley182.children[0]).find((e) => e.tag === 'button' && e.textContent === 'Add to bundle');
      assert.ok(shelfBtn182, 'the shelf Add button rendered');
      document182.activeElement = shelfBtn182;
      assert.equal(app182.galleyInUse(), true, 'focus inside the galley holds it');
      document182.activeElement = galley182;
      assert.equal(app182.galleyInUse(), false, 'focus on the galley itself does not hold it');
      document182.activeElement = document182.body;
      assert.equal(app182.galleyInUse(), false, 'focus outside the galley does not hold it');
      document182.activeElement = null;

      // d. A bundle action holds busy for its whole commit window: a tick that lands
      // while the POST pends skips even the state refresh, and the tick works again once
      // finally cleared busy (after a success and after a refusal).
      const stateGets182 = () => gets182.filter((g) => g.url.includes('/api/state')).length;
      const sheetBefore182 = galley182.children[0];
      const shelfPart182 = flat182(sheetBefore182).find((e) => e.attrs && e.attrs['aria-label'] === 'Not in any bundle');
      const shelfRow182 = flat182(shelfPart182).find((e) => e.tag === 'li' && e.children[0].textContent === 'mshelf');
      const addBtn182 = shelfRow182.children.find((c) => c.tag === 'button' && c.textContent === 'Add to bundle');
      shelfRow182.children.find((c) => c.tag === 'select').value = 'core';
      hold182 = true;
      addBtn182.fire('click');
      assert.ok(await settle182(() => posts182.length === 1), 'the action POSTed /api/bundle');
      const gHeld182 = stateGets182();
      await tick182();
      assert.equal(stateGets182(), gHeld182, 'a tick during the pending commit skips the state refresh');
      hold182 = false;
      release182({ ok: true, status: 200, json: async () => ({ ok: true, commit: 'f'.repeat(64), pushed: true, state: state182 }) });
      assert.ok(await settle182(() => galley182.children[0] !== sheetBefore182), 'the success answer re-rendered the overview');
      const gAfter182 = stateGets182();
      await tick182();
      assert.ok(stateGets182() > gAfter182, 'the tick refreshes state again once busy cleared');
      refuse182 = true;
      const addBtn182b = flat182(flat182(galley182.children[0]).find((e) => e.attrs && e.attrs['aria-label'] === 'Not in any bundle'))
        .find((e) => e.tag === 'button' && e.textContent === 'Add to bundle');
      addBtn182b.fire('click');
      assert.ok(await settle182(() => posts182.length === 2), 'the refused action still POSTed');
      assert.ok(await settle182(() => {
        const s = flat182(galley182.children[0]).find((e) => e.attrs && e.attrs.class === 'status error' && e.attrs.role === 'alert');
        return s && s.textContent === 'bundles/core: unknown skill "ghost"';
      }), 'the refusal lands in the section status');
      const gRef182 = stateGets182();
      await tick182();
      assert.ok(stateGets182() > gRef182, 'the tick works again after the refusal cleared busy');
      refuse182 = false;

      // g. The tick re-reads busy after its await: a write that starts while the state
      // request pends must not be overtaken by renderTree()/render() on the resumed
      // tick, or the commit's status line lands in a detached element.
      const gBefore182 = stateGets182();
      holdState182 = true;
      const tickG182 = tick182();
      assert.ok(await settle182(() => stateGets182() === gBefore182 + 1), 'the tick issued its state request');
      const sheetDuring182 = galley182.children[0];
      hold182 = true;
      const nPostsG182 = posts182.length;
      const addBtn182g = flat182(galley182.children[0]).find((e) => e.tag === 'button' && e.textContent === 'Add to bundle');
      addBtn182g.fire('click');
      assert.ok(await settle182(() => posts182.length === nPostsG182 + 1), 'the write started while the state request pends');
      holdState182 = false;
      releaseState182({ ok: true, status: 200, json: async () => state182 });
      await tickG182;
      assert.equal(galley182.children[0], sheetDuring182, 'the resumed tick does not repaint during the pending commit');
      hold182 = false;
      release182({ ok: true, status: 200, json: async () => ({ ok: true, commit: 'f'.repeat(64), pushed: true, state: state182 }) });
      assert.ok(await settle182(() => galley182.children[0] !== sheetDuring182), 'the write repaints when it completes');

      // h. The same race for the index, in its common form: the inline name field opens
      // while the state request pends, with nothing submitted (no write, so the busy
      // half alone cannot save the tick). The resumed tick must not rebuild the tree,
      // or the field is dropped mid-typing.
      const treeEl182 = document182.getElementById('tree');
      const bundleAdd182 = flat182(treeEl182).find((e) => e.tag === 'button' && e.attrs && e.attrs['aria-label'] === 'New bundle');
      assert.ok(bundleAdd182, 'the bundle + rendered in the index');
      const hBefore182 = stateGets182();
      holdState182 = true;
      const tickH182 = tick182();
      assert.ok(await settle182(() => stateGets182() === hBefore182 + 1), 'the tick issued its state request');
      bundleAdd182.fire('click');
      const treeNew182 = () => flat182(treeEl182).find((e) => e.attrs && e.attrs.class === 'tree-new');
      assert.ok(treeNew182(), 'the inline name field opened while the state request pends');
      assert.equal(app182.tickBlocked(), true, 'the shared tick predicate sees the open name field');
      holdState182 = false;
      releaseState182({ ok: true, status: 200, json: async () => state182 });
      await tickH182;
      assert.ok(treeNew182(), 'the resumed tick keeps the unsubmitted name field');
      treeNew182().children[0].fire('keydown', { key: 'Escape', preventDefault() {} });
      assert.ok(!treeNew182(), 'Escape closed the name field');
      assert.equal(app182.tickBlocked(), false, 'the shared tick predicate is clear with the field closed');

      // e. An open confirm and focus on its button survive a tick: the state refresh
      // runs, but the sheet keeps its identity. Closing the confirm and moving focus
      // away frees the next tick to repaint.
      plain182 = true;
      const beforePlain182 = galley182.children[0];
      await import('/tmp/alat370-r2/head-app.js?alat370plain');
      assert.ok(await settle182(() => {
        const s = galley182.children[0];
        return s && s !== beforePlain182 && flat182(s).some((el) => el.attrs && el.attrs.id === 'turn-on-bundles');
      }), 'the plain overview with the turn-on section rendered');
      const turnOn182 = flat182(galley182.children[0]).find((e) => e.tag === 'button' && e.attrs && e.attrs.id === 'turn-on-bundles');
      turnOn182.fire('click');
      const confirm182 = () => flat182(galley182.children[0]).find((e) => e.attrs && e.attrs.class === 'confirm');
      assert.ok(confirm182() && !confirm182().hidden, 'the press reveals the confirm');
      const yes182 = flat182(confirm182()).find((e) => e.tag === 'button' && e.textContent === 'Turn on bundles');
      document182.activeElement = yes182; // the reveal handler focuses it
      const sheetWithConfirm182 = galley182.children[0];
      const gConfirm182 = stateGets182();
      await tick182();
      assert.ok(stateGets182() > gConfirm182, 'the tick still refreshes state while the confirm is open');
      assert.equal(galley182.children[0], sheetWithConfirm182, 'the tick does not repaint the sheet while the confirm is open and focused');
      document182.activeElement = null;
      await tick182();
      assert.equal(galley182.children[0], sheetWithConfirm182, 'an open confirm alone holds the sheet');
      const cancel182 = flat182(confirm182()).find((e) => e.tag === 'button' && e.textContent === 'Cancel');
      cancel182.fire('click');
      assert.ok(confirm182().hidden, 'Cancel hides the confirm');
      document182.activeElement = cancel182;
      await tick182();
      assert.equal(galley182.children[0], sheetWithConfirm182, 'focus inside the galley alone holds the sheet');
      document182.activeElement = null;
      await tick182();
      assert.ok(galley182.children[0] !== sheetWithConfirm182, 'the tick repaints once the confirm is closed and focus left the galley');

      // i. A bundle create from the index + while a file view holds a dirty draft: the
      // success render remounts the editor while busy still holds, and that mount
      // paints the commit buttons disabled. finally must repaint (setBusy(false)),
      // not just clear the flag.
      plain182 = false;
      location.hash = '#/file/user/omp/agent/skills/shared/SKILL.md';
      await import('/tmp/alat370-r2/head-app.js?alat370editor');
      // mountEditor appends its parts straight into the galley (no sheet wrapper), so
      // the editor finders walk the whole galley subtree.
      const commitBtn182 = () => flat182(galley182).find((e) => e.tag === 'button' && e.textContent === 'Commit and push');
      assert.ok(await settle182(() => commitBtn182()), 'the file view mounted its editor');
      const ta182 = flat182(galley182).find((e) => e.tag === 'textarea');
      ta182.value = '---\ndescription: Installs everywhere.\n---\n# shared, edited\n';
      ta182.fire('input');
      raf182();
      assert.ok(commitBtn182() && commitBtn182().disabled === false, 'the dirty draft enables Commit and push');
      const bundleAdd182i = flat182(document182.getElementById('tree')).find((e) => e.tag === 'button' && e.attrs && e.attrs['aria-label'] === 'New bundle');
      assert.ok(bundleAdd182i, 'the bundle + rendered in the index on the file view');
      bundleAdd182i.fire('click');
      const treeNew182i = flat182(document182.getElementById('tree')).find((e) => e.attrs && e.attrs.class === 'tree-new');
      assert.ok(treeNew182i, 'the bundle name field opened');
      treeNew182i.children[0].value = 'freshbundle';
      const commitBefore182 = commitBtn182();
      const nPostsI182 = posts182.length;
      treeNew182i.fire('submit');
      // Wait for the create's whole tail: the POST, the render that remounts the editor
      // (a fresh commit button replaces the old one), and finally.
      assert.ok(await settle182(() => posts182.length === nPostsI182 + 1 && commitBtn182() && commitBtn182() !== commitBefore182), 'the create completed and remounted the editor');
      assert.ok(commitBtn182() && commitBtn182().disabled === false, 'Commit and push comes back after the create remounted the editor');
      const discard182i = flat182(galley182).find((e) => e.tag === 'button' && e.textContent === 'Discard changes');
      assert.ok(discard182i && discard182i.disabled === false, 'Discard changes comes back too');
      location.hash = '#/';
    } finally {
      for (const [g, d] of Object.entries(saved182)) {
        if (d) Object.defineProperty(globalThis, g, d);
        else delete globalThis[g];
      }
    }
  }
