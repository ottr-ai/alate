import { tmpdir } from "node:os";
import { join } from "node:path";

// Mutation testing: `npm run test:mutation` runs this config.
// The command is scripts/mutant-run.mjs: stage 1 runs only the test files that reach
// the mutated file, stage 2 runs the rest, so every mutant still faces the whole chain.
// ponytail: coverageAnalysis stays "off". The suite exercises the mutate set through
// spawned child processes, whose coverage no in-process hook can see, so per-test
// analysis cannot work here (the tap-runner keys coverage per test file; the native
// node:test runner is an unmerged PR). Upgrade path: a real test-runner integration.
export default {
  testRunner: "command",
  commandRunner: {
    // lib/bundles.test.mjs and lib/canonical.test.mjs join the chain because they reach
    // web/diff.mjs through lib/bundles.mjs: the reach probe in scripts/mutant-run.test.mjs
    // requires every chain test that reaches a mutated file to sit in this command.
    command: "node scripts/mutant-run.mjs server.test.mjs lib/bundles.test.mjs lib/canonical.test.mjs",
  },
  coverageAnalysis: "off",
  // TypeScript 7 (the native port, since f8cc3ec) no longer exports
  // ts.parseConfigFileTextToJson. Stryker 10.1.1's TSConfigPreprocessor calls that
  // function when tsconfig.json is in the sandbox, and the TypeError killed every
  // run about three seconds in. Point tsconfigFile at a path that does not exist:
  // the preprocessor then finds no file in the sandbox and skips the TypeScript parse.
  tsconfigFile: ".no-tsconfig.json",
  // Cache per-mutant results and only re-test mutants of changed code.
  // ponytail: with coverageAnalysis "off" the differ cannot see WHICH tests changed,
  // so results that predate a test-only change are served stale — delete
  // stryker-incremental.json after growing the suite without touching server code.
  incremental: true,
  incrementalFile: "stryker-incremental.json",
  concurrency: 8,
  // Budget per run = timeoutMS + timeoutFactor x dry-run net time. The suite
  // spawns the server and waits on updates, so the 5 s default is too tight.
  // The factor is 4, not 2: on a shared box a load spike can stretch a chain run
  // several-fold, and a stretched run must fail its own assertions, not time out —
  // a timeout verdict for a merely slow mutant is a false kill.
  timeoutMS: 20000,
  timeoutFactor: 4,
  // The dry run itself gets this ceiling (default 5 minutes): the CLI chain's net
  // time reaches 4 minutes under load, so the default kills the initial run.
  dryRunTimeoutMinutes: 10,
  // Sandbox outside any repo: a mutant that drops the spawn cwd must fail
  // there, not run node against this repo. The sandbox resolves fastify
  // through <tempDirName>/node_modules; a worktree run needs that symlink
  // pointing at a checkout with installed dependencies.
  // lib/server-worker.mjs runs the dashboard import/edit/bundle actions in a worker
  // thread (the module spawns its own file as a Worker and server.ts imports its
  // main-thread forwarders); the same server suite exercises it through the dashboard API.
  tempDirName: join(tmpdir(), "alate-stryker"),
  // web/diff.mjs holds the shared name rules and the Checklist row model (f79ec54 moved
  // them out of lib/bundles.mjs and web/dashboard.mjs); server.test.mjs reaches the
  // module directly, so its mutants face the server suite.
  mutate: ["server.ts", "web/dashboard.mjs", "lib/updates.mjs", "lib/server-worker.mjs", "web/diff.mjs"],
  reporters: ["clear-text", "progress"],
  // The break threshold holds the score of a green gate: 90. The user ruled on
  // 2026-11-09 that a break threshold never goes above 90, and that a threshold
  // above 90 may be set to 90. The 2026-11-08 quiet full run with the ALAT-93
  // teardown patch (ALAT-94 commits 3f654a7, 5b28943) measured 91.48: 314 survivors
  // of 3686 mutants — 118 in lib/updates.mjs, 82 in web/dashboard.mjs, 114 in server.ts.
  // Never lower the threshold or shrink the mutate set.
  // Survivors proven equivalent during that work (harness splice of the exact rows):
  // - the boardHttpUrl empty catch: protocol stays null, so the result is the same false;
  // - checkUpdates/loadUpdates max scans (`>` vs `>=`, guard flips): every row of one run
  //   carries the same ctx.now stamp, so no order of equal values changes the max;
  // - entry sort comparators (`<`/`>` variants, second-ternary flips): binary insertion
  //   still sorts unique paths from the truthful `<` answer alone;
  // - computeChanges `?.` drops ahead of a `?? []` default, and next-side chains on the
  //   always-full scanInventory shape; parseJsonc `i <= src.length` (the compound
  //   condition stops one step later at no extra character);
  // - listFiles/countFiles existsSync and type guards behind callers that already check;
  //   remoteHead split/index shapes and its default stdio array; rmSync force flags on
  //   existing files; the github-path `''` sentinel (startsWith('') is always true).
  // The remaining unlisted survivors await triage (follow-up card). Earlier justified classes:
  // - exact error-string wording beyond the pinned main ones (status codes are asserted);
  // - process lifecycle/timing: port negation, interval scaling, timer.unref, argv boundary;
  // - initial CLI selectors and the boot dashCheck duplicate the POST /api/import
  //   and tick paths; offline SQLite restart is covered by a second server instance;
  // - cloneRepo network paths: unreachable in a hermetic suite, no network in tests;
  // - runReleaseCheck advisories fallback `[]` (non-array answer, fetch error): any filler
  //   entry has no `vulnerabilities` array, so it can never name the candidate (equivalent);
  // - alert feeds (fetchAlerts): the real cisa.gov/cert.europa.eu default bases (no network in
  //   tests); the `''` fallbacks of a missing RSS tag, a failed feed GET, and a missing CERT-EU
  //   title/content (any filler text names no CVE and no product, or yields no `<item>`); the
  //   `.catch(() => null)` filler (`filter(Boolean)` drops null and undefined alike).
  // - display-only inventory internals: recursion/sort/dedup details whose observable
  //   rows are asserted; initial config.update reset values masked by the boot update check.
  // Editor (dashboard file editor) survivors, each killed or justified:
  // - killed by tests: the space-named path, the verbatim and null message, CR/LF
  //   flattening with a mid-line CR, empty-folder pruning with a surviving sibling and
  //     root, the 404 body naming the file (the GET /api/file handler in server.ts and
  //     dashboard.mjs's listStoredFiles and applyToTree helpers).
  // - justified: safeRelPath `shown` and the trimmed stderr sites only shape error or
  //   message text; a dropped empty-string or startsWith check still rejects through the
  //   split-segment clause with the same status and message; an empty message returns the
  //   fallback through the trim-or-fallback tail anyway; git's own cleanup strips the
  //   edge whitespace the dropped pre-trim would remove; rmSync force flags are moot
  //   because existence is verified immediately before; identArgs cannot see `git config
  //   user.email` fail with non-empty stdout, so the boolean shapes coincide; rev-parse
  //   HEAD never fails after a successful commit; the editRepoSource rmSync runs with
  //   recursive+force so its existsSync guard is redundant; the GET /api/file handler sends a
  //   non-string query path to the same 400 through safeRelPath and its fallback string
  //   only rewords the 404; the display-cut line differs only past the 200-char cut;
  //   the concurrent-write window (fileEdit's running/writing check) is unreachable from a sequential
  //   fetch suite, which serves one origin over one connection.
  // ALAT-127 delta survivors (v0.3.0..9764e42) proven equivalent after the killing tests
  // landed (final delta rerun 2026-11-12 after the ready-report review fixes: 92.11, exit 0 —
  // 34 survivors then; two classes dropped when later code or tests removed their equivalence,
  // the provision mkdtemp prefix literal, which the suite's workspace test now asserts by
  // name, and the null-exit first disjunct, which the orphan-chain detach fixture kills —
  // leaving these 32 as the remaining survivors; earlier reruns also held up to 13 timeout
  // verdicts, which score as kills, so run-to-run scores above ~91 carry that noise). Each
  // proof cites its command output or its pinned example input, re-keyed to the enclosing
  // function and the mutator.
  // - server.ts readProvisionResults readFileSync encoding literal (StringLiteral on the
  //   'utf8' argument): the read feeds only JSON.parse, and JSON.parse of a Buffer calls
  //   ToString, which decodes the same UTF-8 bytes — with the literal gone, readFileSync
  //   returns a Buffer and the parse agrees:
  //   `node -e 'const b=Buffer.from(JSON.stringify({fatal:false,items:[{item:"réglé.md"}]}),"utf8"); console.log(JSON.stringify(JSON.parse(b))===JSON.stringify(JSON.parse(b.toString("utf8"))))'`
  //   → `true`; `node -e 'const fs=require("node:fs");const f=require("node:os").tmpdir()+"/enc-probe.json";fs.writeFileSync(f,JSON.stringify({a:1}));const v=fs.readFileSync(f,"");console.log(Buffer.isBuffer(v),JSON.stringify(JSON.parse(v)))'`
  //   → `true {"a":1}` — an empty encoding string reads a Buffer, and JSON.parse reads it whole.
  // - server.ts readProvisionResults shape checks (the condition mutants of the checks):
  //   the only results-file writers are the top-level finally of sync.mjs, the top-level
  //   finally of install-user.mjs and the top-level finally of install-projects.mjs, all
  //   calling writeProvisionResults (lib/data.mjs), which serializes the payload atomically
  //   through a pid-suffixed tmp file and a rename — install-user's payload carries
  //   `{fatal: boolean, error, items, lostSkills: number}` and the other two omit lostSkills.
  //   Every real payload therefore passes the checks (truthy parsed, boolean fatal, array
  //   items), which normalize anything but a non-negative safe integer lostSkills to 0, so a
  //   flip that only changes the verdict for malformed payloads is unreachable; missing and
  //   unparseable files return null through the catch, which no mutant touches. Pinned
  //   example input `{fatal:false, items:[], lostSkills:0}` passes every check;
  //   `node -e 'const fs=require("node:fs"),path=require("node:path"),os=require("node:os");const read=file=>{try{const p=JSON.parse(fs.readFileSync(file,"utf8"));if(!p||typeof p.fatal!=="boolean"||!Array.isArray(p.items))return null;return {...p,lostSkills:Number.isSafeInteger(p.lostSkills)&&p.lostSkills>=0?p.lostSkills:0}}catch{return null}};const d=fs.mkdtempSync(path.join(os.tmpdir(),"shape-"));fs.writeFileSync(path.join(d,"real.json"),JSON.stringify({fatal:false,error:null,items:[{item:"user/omp/agent/skills/demo",status:"no-origin",rule:null,at:null}],lostSkills:0}));fs.writeFileSync(path.join(d,"sync.json"),JSON.stringify({fatal:false,error:null,items:[{item:"big.md",status:"rejected"}]}));fs.writeFileSync(path.join(d,"bad.json"),"{oops");console.log(JSON.stringify(read(path.join(d,"real.json"))));console.log(read(path.join(d,"sync.json")).lostSkills,read(path.join(d,"bad.json")),read(path.join(d,"gone.json")))'`
  //   → `{"fatal":false,"error":null,"items":[{"item":"user/omp/agent/skills/demo","status":"no-origin","rule":null,"at":null}],"lostSkills":0}` then `0 null null`.
  // - server.ts provision optional chains on copiedSource (`copiedSource?.kind`,
  //   `copiedSource?.importedSha`, OptionalChaining): pinned example — the suite's "No source
  //   configured yet" case: POST /provision answers 400 "no data source configured" before
  //   provision() runs when neither config.repo nor config.path is set, so dashState.source is
  //   non-null whenever provision runs; provision captures it once as copiedSource and nothing
  //   nulls that capture afterwards, so the chains never see null.
  // - server.ts provision `importedSha ?? ''` fallback literal and updates.mjs runPypiCheck
  //   `current ?? ''` fallback literal (StringLiteral on each `''`): the fallback applies only
  //   when the left side is nullish — a PyPI row with no recorded current version, or a repo
  //   source whose recorded sha is missing — and every fallback string misses both downstream
  //   regexes (the sha regex on the --commit argument and PYPI_STABLE on the PyPI current
  //   key), so the original '' and its mutated replacement yield the same no-`--commit` /
  //   `{rel:[-1],post:0}` sentinel:
  //   `node -e 'const sha=/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;const p=/^v?(?:(\d+)!)?(\d+(?:\.\d+)*)(?:\.post(\d+))?$/i;console.log(sha.test(""),sha.test("Stryker was here!"),p.exec("")===null,p.exec("Stryker was here!")===null)'`
  //   → `false false true true`.
  // - server.ts provision repo-kind importedSha ternary (ConditionalExpression true-mutant):
  //   the stored source shapes carry importedSha only as '' for a path source (resolveSource's
  //   path-kind shape) and as the clone sha for a repo source, so evaluating the true branch
  //   for a path source yields '' — the same value the false arm produces:
  //   `node -e 'const s={kind:"path",name:"x",importedSha:""};console.log((s.importedSha ?? "")==="")'`
  //   → `true`.
  // - server.ts provision entry guard: every entry comes from sync.mjs's failItem or
  //   install-user.mjs's failItem and its plan-statuses aggregation, with a non-empty string
  //   item and a status among the STATUS_RANK keys (unchanged, installed, added, updated,
  //   inconclusive, no-origin, rejected), rule/at null-or-string — pinned example
  //   `{item:'bad.md', status:'rejected', rule:null, at:null}`; the guard never fires on
  //   reachable files. lostSkills rides the results payload as a number the server sums
  //   (`lostSkills += parsed.lostSkills`), never as an items row, so no new entry producer exists.
  // - server.ts provision report-presence condition (`&&` → `||` flip, LogicalOperator) and
  //   the rule/at ternary true-mutants (ConditionalExpression): reachable entries carry rule/at
  //   as null-or-string and report as absent-or-string (the writers spread the report key only
  //   for a non-null report), so the substituted null/undefined equals the raw value, and a ''
  //   report behaves like an absent one because the merge writes the key only when the value
  //   is truthy (redactSecrets of '' stays '') —
  //   `node -e 'const x=[null,"s"];console.log(x.every(v => (typeof v==="string"?v:null)===(true?v:null)))'`
  //   → `true` and `node -e 'const x=[undefined,"s"];console.log(x.every(v => (typeof v==="string"&&v ? v : undefined)===(true?v:undefined)))'`
  //   → `true` (no writer puts a null-valued report key in the results file, only absent or string).
  // - server.ts provision worse-status merge `>` → `>=` (EqualityOperator): rank equality only
  //   occurs when both scripts report the same key `no-origin` — both run originGate over the
  //   same snapshot, and an uncovered skill is excluded by install-user too, so the reassigned
  //   status/rule/at equal the stored ones. Pinned example: `{item:'k',status:'no-origin',rule:null,at:null}` assigned
  //   over itself — `node -e 'const a={item:"k",status:"no-origin",rule:null,at:null},b={...a};Object.assign(a,{status:b.status,rule:b.rule,at:b.at});console.log(JSON.stringify(a)===JSON.stringify({item:"k",status:"no-origin",rule:null,at:null}))'`
  //   → `true`; different-rank pairs (the suite's rank fixtures) assign under both operators.
  // - server.ts provision single-report cap ternary (ConditionalExpression cap-condition →
  //   false): children pre-cap reports to ≤4000 chars or exactly 4001 ending '…' (sync.mjs's
  //   failItem cap and install-user.mjs's capReport), so skipping the server cap leaves every
  //   reachable report unchanged, and applying the cap to the 4001 form reproduces it
  //   byte-for-byte —
  //   `node -e 'const r="x".repeat(4000)+"…";const c=r.length>4000?r.slice(0,4000)+"…":r;console.log(c===r,r.length)'`
  //   → `true 4001`.
  // - server.ts items sort strictness/branch mutants (EqualityOperator `<` → `<=` and
  //   `>` → `>=`, ConditionalExpression branch drops): `node -e 'const m=new Map();m.set("x",{item:"x"});m.set("x",{item:"x"});console.log(m.size)'`
  //   → `1` — the merged Map keys are unique, so the comparator never sees equal names. Pairwise
  //   check that the `<=`/`>=` strictness flips and both branch-drops order identically to the
  //   original for distinct names: `node -e 'const orig=(a,b)=>a.item<b.item?-1:a.item>b.item?1:0;const vs=[(a,b)=>a.item<=b.item?-1:a.item>b.item?1:0,(a,b)=>a.item<b.item?-1:a.item>=b.item?1:0,(a,b)=>a.item>b.item?1:0,(a,b)=>a.item<b.item?-1:1];const names=["user/omp/agent/config.yml","zz-order.md","a.md","z.md","m.md","b.md"];console.log([names,[...names].reverse(),[...names].sort().reverse(),[...names].sort()].every(p=>vs.every(v=>JSON.stringify([...p].sort(orig))===JSON.stringify([...p].sort(v)))))'`
  //   → `true`.
  // - server.ts application/json contentTypeParser error message literal (StringLiteral):
  //   pinned example — the suite's `'{oops'` POST /provision case asserts the pinned 400 body
  //   `invalid JSON body`; the error handler maps every FST_ERR_CTP code
  //   (`err.code.startsWith('FST_ERR_CTP')`) to that fixed text, so the thrown Error's own
  //   message is unused (that assertion kills the handler's own literal mutant, not this one).
  // - server.ts dashCheck remoteHead host `?? ''` fallback literal (StringLiteral): remoteHead's
  //   host argument is always a string — parseDataSpec (lib/data.mjs) returns host as a string
  //   on every return path ('' for the local and plain forms, the parsed host otherwise) and
  //   cloneRepo stores dataHost's string or '' for a file: spec — so the fallback never applies;
  //   the probe confirms the `??` form preserves every string value:
  //   `node -e 'console.log(["","h.tld","0"].every(x => (x ?? "") === (x || "")))'`
  //   → `true`.
  // - updates.mjs pypiKey PYPI_STABLE /i flag (RegexMutator flag removal): the only call site
  //   lowercases its input (`String(v).toLowerCase().split('+')[0]`), so the flag's case
  //   tolerance is already provided; the probe shows lowercase and uppercase inputs give the
  //   identical capture groups with the flag present:
  //   `node -e 'const p=/^v?(?:(\d+)!)?(\d+(?:\.\d+)*)(?:\.post(\d+))?$/i;const v="V1.0.POST2";console.log(JSON.stringify(p.exec(v.toLowerCase())?.slice(1)),JSON.stringify(p.exec(v.toUpperCase())?.slice(1)))'`
  //   → `[null,"1.0","2"] [null,"1.0","2"]`.
  // - updates.mjs cmpPypiKey loop bound (EqualityOperator `i < n` → `i <= n`): n = max(rel
  //   lengths) puts index n out of range for BOTH arrays, so the dropped iteration subtracts
  //   0-0 and the verdict falls through to the post number unchanged (rel pairs [0,1]/[0,1,0],
  //   [0,1,2]/[0,1], [1,0]/[0,9,9] all compare identically with `i < n` and `i <= n`):
  //   `node -e 'const cmpWith=(A,B,limit)=>{const a={rel:A,post:2},b={rel:B,post:5};const n=Math.max(A.length,B.length);for(let i=0;i<limit(n);i++){const d=(a.rel[i]??0)-(b.rel[i]??0);if(d)return d}return a.post-b.post};const pairs=[[[0,1],[0,1,0]],[[0,1,2],[0,1]],[[1,0],[0,9,9]]];console.log(pairs.map(([A,B])=>cmpWith(A,B,n=>n)+"==="+cmpWith(A,B,n=>n+1)).join(" "),pairs.every(([A,B])=>cmpWith(A,B,n=>n)===cmpWith(A,B,n=>n+1)))'`
  //   → `-3===-3 2===2 1===1 true`.
  // - updates.mjs runPypiCheck upload-time filler (ArrayDeclaration `[]` → `['Stryker was
  //   here']` on the `files ?? []` fallback): the filler entry is a string with no upload-time
  //   properties, so the chain yields undefined and `if (!t) continue` skips it exactly like
  //   the empty array:
  //   `node -e 'const t1=["Stryker was here"].map(f => f.upload_time_iso_8601 ?? f.upload_time).find(Boolean);const t2=[].map(f => f.upload_time_iso_8601 ?? f.upload_time).find(Boolean);console.log(t1,t2,t1===t2)'`
  //   → `undefined undefined true`.
  // - updates.mjs snapshotHasSkillDir/isOverridePath root predicate (`root !== -1` → true,
  //   ConditionalExpression): every row matched by the `user/*<name>/*` GLOB starts with the
  //   literal `user/`, so with root still -1 the mutant evaluates seg[0] === name, and no
  //   shipped pin is named 'user' (`shippedSkills` names, read off the vendored tree today:
  //   check-ottr-board, diff-security-review, explain-project, llm-to-code, retro, ui-ux-check,
  //   web-perf-audit — none named 'user', none carrying a GLOB special). The length-gate flips
  //   (`>= root + 2`, `<= root + 2`, EqualityOperator) are killed by the snapshot row
  //   `user/retro/skills/retro`: it matches the GLOB (first `*` = 'retro/skills', trailing
  //   `*` = empty) with the pin name as the LAST segment, so the override folder holds no file
  //   and the shipped retro row must stay (`seg.length === root + 2`); both flipped operators
  //   return true and wrongly suppress it. The child-check drop (`seg[root + 1] === name` →
  //   true) is killed by the snapshot row `user/skills/other/retro/SKILL.md` — a GLOB-matching
  //   row (it contains `retro/`) whose override child is another skill: the original keeps the
  //   retro row, the mutant suppresses it. The pre-existing deepRoot case (a skills dir inside
  //   a collected skill is not an override root) kills the same mutant. sqlite probes:
  //   `node -e 'const {DatabaseSync}=require("node:sqlite");const db=new DatabaseSync(":memory:");const segs=p=>p.split("/");const rootOf=p=>segs(p).findIndex(s=>s==="skills"||s==="managed-skills");const ov=(p,nm)=>{const seg=segs(p);const root=rootOf(p);return root!==-1&&seg[root+1]===nm&&seg.length>root+2};const gte=(p,nm)=>{const seg=segs(p);const root=rootOf(p);return root!==-1&&seg[root+1]===nm&&seg.length>=root+2};const lte=(p,nm)=>{const seg=segs(p);const root=rootOf(p);return root!==-1&&seg[root+1]===nm&&seg.length<=root+2};const child=(p,nm)=>{const seg=segs(p);const root=rootOf(p);return root!==-1&&true&&seg.length>root+2};const rootTrue=(p,nm)=>{const seg=segs(p);const root=rootOf(p);return true&&seg[root+1]===nm&&seg.length>root+2};const rows=["user/retro/skills/retro","user/skills/other/retro/SKILL.md","user/skills/retro/SKILL.md","user/retro/notes.md"];for(const p of rows)console.log(p,db.prepare("SELECT ? GLOB ? AS m").get(p,"user/*retro/*").m,ov(p,"retro"),rootTrue(p,"retro"),gte(p,"retro"),lte(p,"retro"),child(p,"retro"))'`
  //   → GLOB match, then orig/rootTrue/gte/lte/childTrue per row:
  //   `user/retro/skills/retro 1 false false true true false` (the length-gate flips suppress
  //   it wrongly), `user/skills/other/retro/SKILL.md 1 false false false false true` (the
  //   child-check drop suppresses it wrongly), `user/skills/retro/SKILL.md 1 true true true
  //   false true` (the real override keeps suppressing), `user/retro/notes.md 1 false false
  //   false false false` (no skills segment: the root-true mutant agrees with the original).
  // - updates.mjs snapshotHasSkillDir glob escaping (the bracketing replace over
  //   /[[*?]/g, RegexMutator and callback mutants): the shipped pin names contain none of
  //   `[`, `*`, `?` (the `shippedSkills` list above), so the replace callback never fires and
  //   mutants of the regex, the callback or the replace call itself leave the GLOB identical
  //   for the real names; bracketing every character is a same-matching GLOB, and `[c]` is a
  //   faithful literal-class escape —
  //   `node -e 'const {DatabaseSync}=require("node:sqlite");const db=new DatabaseSync(":memory:");const g=(row,pat)=>db.prepare("SELECT ? GLOB ? AS m").get(row,pat).m;console.log(g("user/skills/retro/SKILL.md","user/*[r][e][t][r][o]/*"),g("user/skills/retro/SKILL.md","user/*retro/*"),g("a?b","a[?]b"))'`
  //   → `1 1 1`. A kill would need a vendored skill named with a GLOB special.
  // ALAT-397 delta survivors (d9ba07b..ff7fad2) triaged after the killing tests landed (the
  // 2g2 purge rows and import corners in server.test.mjs; every other mutant on the changed
  // lines was applied to a scratch copy and failed the new suite). The equivalents that
  // remain, each with its proof:
  // - server.ts purgeStoredProtectedRows prefixes initializer (ArrayDeclaration `[]` →
  //   `['Stryker was here']`): push appends the real prefixes to the mutant's array too, so
  //   both filter identically once a guard dir sits inside the source; without pushes the junk
  //   entry can only match rows starting with 'Stryker was here', which no walked path is
  //   (walk paths are source-relative entries):
  //   `node -e "const rows=['cfg/a.md','cfg/z.md','notes/key-note.txt','innocent.txt','../conf/leak.txt','db../f.txt','copy/config-copy.json'];const orig=[];const mut=['Stryker was here'];for(const p of['cfg/','db../']){orig.push(p);mut.push(p)};const f=a=>JSON.stringify(rows.filter(p=>a.some(x=>p.startsWith(x))));console.log(f(orig)===f(mut),rows.some(p=>['Stryker was here'].some(x=>p.startsWith(x))))"`
  //   → `true false`.
  // - server.ts purgeStoredProtectedRows `dashState.source?.kind` chain drop (OptionalChaining):
  //   the purge's only call site sits inside `if (dashState.source)` and every stored source
  //   shape carries kind:
  //   `node -e "const shapes=[{kind:'path',name:'x'},{kind:'repo',name:'x'}];console.log(shapes.every(s=>(s?.kind)===(s.kind)))"`
  //   → `true`.
  // - server.ts purgeStoredProtectedRows `root !== null` → true (ConditionalExpression): when
  //   root is null (a moved source), relative(null, dir) throws inside the per-dir try, which
  //   leaves prefixes empty:
  //   `node -e "const {relative}=require('node:path');try{relative(null,'/tmp')}catch(e){console.log('relative(null, dir) throws',e.name)}"`
  //   → `relative(null, dir) throws TypeError`.
  // - server.ts purgeStoredProtectedRows `bytes !== null` → true (ConditionalExpression): no
  //   guard file can be missing at the purge — loadConfig's catch writes a missing config
  //   (saveConfig) before it, and the database open plus the boot schema writes create the
  //   database and both sidecars (reopening a seeded database creates both sidecars at the
  //   WAL pragma, before any guard read) — and for non-null bytes the mutant evaluates as the
  //   original:
  //   `node -e "const {DatabaseSync}=require('node:sqlite');const {mkdtempSync,readdirSync}=require('node:fs');const {join}=require('node:path');const {tmpdir}=require('node:os');const d=mkdtempSync(join(tmpdir(),'boot-'));const f=join(d,'x.db');const seed=new DatabaseSync(f);seed.exec('PRAGMA journal_mode = WAL');seed.exec('CREATE TABLE files (path TEXT PRIMARY KEY, content BLOB NOT NULL)');seed.close();const db=new DatabaseSync(f);db.exec('PRAGMA journal_mode = WAL');db.exec('CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY CHECK (id = 1), value TEXT NOT NULL);CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, content BLOB NOT NULL);CREATE TABLE IF NOT EXISTS updates (id TEXT PRIMARY KEY, value TEXT NOT NULL);');console.log(readdirSync(d).sort().join(','))"`
  //   → `x.db,x.db-shm,x.db-wal`.
  // - server.ts purgeStoredProtectedRows `bytes.length === content.length` → true
  //   (ConditionalExpression): Buffer.equals is length-aware, so the dropped guard cannot
  //   change the verdict:
  //   `node -e "console.log(Buffer.from('abc').equals(Buffer.from('ab')), Buffer.from('abc').equals(Buffer.from('abc')))"`
  //   → `false true`.
  //   Deleted from this section: the `bytes !== null || bytes.length > 0` LogicalOperator flip
  //   on the guard chain — with a non-null guard the flipped predicate hits every row, so it
  //   purges clean rows wholesale; it is neither equivalent nor a survivor (the boot-purge rows
  //   in server.test.mjs — the 0-byte row against the guard bytes and the byte-equal row — kill it).
  // - dashboard.mjs cloneRepo file-branch spec `host: ''` literal (StringLiteral): cloneRepo
  //   reads only parsed.name and parsed.ref, and the file branch never calls dataHost:
  //   `node -e 'const s=require("node:fs").readFileSync("web/dashboard.mjs","utf8");const b=s.slice(s.indexOf("function cloneRepo"),s.indexOf("// ---- Imported-commit label"));console.log("parsed.host reads in cloneRepo:",(b.match(/parsed\.host/g)||[]).length)'`
  //   → `parsed.host reads in cloneRepo: 0` (both slice markers still name the current code).
  // - dashboard.mjs remoteUrl host default (StringLiteral on the `host = ''` parameter
  //   default): every call site supplies the host, so the default never applies: grep over
  //   web/dashboard.mjs shows one definition and three call sites, each with the second
  //   argument — `remoteUrl(parsed.name, host)` in cloneRepo, `remoteUrl(src.name, src.host)`
  //   in editRepoSource, `remoteUrl(name, host)` in remoteHead.
  // - dashboard.mjs cloneRepo `let host = ''` literal (StringLiteral): the initial value is
  //   read only for file: URL specs, where remoteUrl returns the name before touching host;
  //   every non-file spec reassigns host through dataHost before remoteUrl runs (a dataHost
  //   throw refuses the import before any use):
  //   `node -e 'const isFileSpec=s=>{try{return new URL(s).protocol==="file:"}catch{return false}};const remoteUrl=(name,host="Stryker was here!")=>{if(require("node:fs").existsSync(name)||isFileSpec(name))return name;return "https://"+(host||"github.com")+"/"+name};console.log(remoteUrl("file:///tmp/alate"))'`
  //   → `file:///tmp/alate`.
  thresholds: { high: 80, low: 60, break: 90 },
};
