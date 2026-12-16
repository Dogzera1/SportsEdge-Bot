---
name: run-tests
description: Run the SportsEdge test suite (or one test file) with the right Node version, and commit with the pre-commit hook. Use before committing, when a change touches money/emission/settle code, or when the user asks to run tests.
---

# Run tests

better-sqlite3 is compiled for Node 22, which lives in `~/tools/node22`; the system node fails with a
NODE_MODULE_VERSION error. Always put it first on PATH, in the main checkout:

```bash
cd "C:/Users/vict_/Desktop/lol betting" && export PATH="$HOME/tools/node22:$PATH"
node tests/run.js </dev/null 2>&1 | tail -15        # full suite (~1745 tests)
```

One file (tests export `function (t) { t.test(name, fn); t.assert(cond, msg) }`):

```bash
node -e "const T={test:(n,f)=>{try{f();console.log('ok',n)}catch(e){console.log('FAIL',n,e.message)}},
assert:(c,m)=>{if(!c)throw new Error(m)}};require('./tests/test-<name>.js')(T)" </dev/null
```

(Async tests need `await f()` in the shim, or the full runner.)

Committing: the pre-commit hook (`.githooks/pre-commit`) runs the full suite and needs the same PATH.
Stage only the files you changed (the tree always has runtime files modified: boot_count.json,
cron_state.json, .claude/settings.local.json — never commit those). Show the hook result with
`git commit ... </dev/null 2>&1 | grep -E "passed|failed"`. If the git hook test environment
misbehaves, clear inherited GIT_* env vars first. `git push origin main` is pre-authorized.
