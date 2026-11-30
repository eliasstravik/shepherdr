# Develop

```text
web/src/                 the app's shell: kernel.ts (the places, the store, the link), App.tsx, list, picker, settings
web/plugins/<name>/      the features, each a plugin (docs/plugins.md); web/plugins.json lists them
web/shared/              what the page and the service share: types.ts, view.ts (the status rules), alerts
web/demo/                the demo (serve.ts, data.ts) and live.ts, a go-between for a throwaway service
service/                 the always-on service (Bun): the app's API, background work, tailnet sharing (docs/web.md)
core/                    plain JavaScript the service and the page share
mods/tasks/bin/          shepherdr-task (entry) and its shepherdr_task package
mods/tasks/bin/shepherdr_task/layout.py   where Shepherdr's data lives (the one source); core/paths.js says the same
mods/artifacts/          shepherdr-artifact (bin/) and ARTIFACTS.md, the guide agents read
bin/shepherdr            the installer (install, update, uninstall, doctor); ./install.sh runs it
bin/                     shepherdr-secret, shepherdr-browser, shepherdr-desktop, sync-shared
herdr/open-shepherdr/    the one Herdr mod: an "Open Shepherdr" button
hooks/                   the agents' question and permission hooks
templates/               assistant.md, worker.md, reviewer.md: the agents' instructions (herdr-core templates)
lib/addons.json          a marker 3.1's `shepherdr update` looks for; nothing reads it
test/                    python tests: repo rules, the installer in throwaway roots, shepherdr-task
```

`shepherdr-task` and `shepherdr-artifact` keep their 3.1 paths under `mods/`, so machines on 3.1 and 3.2 find each other's
copies.

## Rules

- Agent account integrations and provider rules are tracked in [Agent accounts and provider rules](agents-and-terms.md).
- A new feature is a plugin: [Plugins](plugins.md).
- Behaviour is words, not code. A setting reaches an agent as a line in its brief or its instructions. Shepherdr's
  code never judges work.
- No model in the status path: a status comes from the agent's report and plain facts (`web/shared/view.ts`).
- The app never says Assistant, worker or coordinator. It says Shepherdr, Everything, space, task, schedule.
- Nothing personal: no absolute home paths, no machine or account names. `test/test_repo.py` checks.
- Version: `VERSION` in `bin/shepherdr`, `package.json`, the top of `CHANGELOG.md` and the README say the same.

## Where data lives

- Shepherdr's data is in its own folders ([Install](install.md)). Never write a `~/.herdr/...` path in new code.
  Python reads `layout.Where().path(kind)` (shepherdr-task: `base.WHERE`), the service `where()` from `service/paths.ts`,
  a one-file helper (shepherdr-secret, shepherdr-artifact) its SHEP block, which `bin/sync-shared` writes from `layout.py`.
- A new kind of data: add it to `KINDS` in `layout.py` and `core/paths.js` (`test/test_layout.py` checks they agree),
  then run `bin/sync-shared`.
- Tests never touch the real folders: shepherdr-task moves nothing when `SHEPHERDR_TASK_STORE`, `SHEPHERDR_TASK_SETTINGS` or
  `SHEPHERDR_NO_MIGRATE` is set. `shepherdr --root <scratch>` ignores `SHEPHERDR_HOME` and `XDG_*`.

## Checks

A task runs only the ones for what it touched (the test files for its area, plus a type check or build if its change
could break one). The whole list below is the full suite: GitHub's run on main, and a release, which starts only from
a green main and runs all of it before it ships.

```bash
python3 bin/sync-shared --check
for f in core/*.js herdr/open-shepherdr/main.js; do node --input-type=module --check < "$f"; done
bun install --frozen-lockfile && bun web/build-plugins.ts
bunx tsc --noEmit -p . && bun test service core web && bun run build
bun web/demo/tap-check.ts          # tap sizes on a touch screen, against the build (needs a Chrome; $CHROME)
for f in install.sh bin/shepherdr-browser bin/shepherdr-desktop hooks/*.sh service/restart.sh; do bash -n "$f"; done
python3 -m unittest discover -s test
```

GitHub runs these on every pull request to main and after each merge (`.github/workflows/check.yml`), and then
installs into a new throwaway home: dry run, install, doctor, uninstall.

## Looking at the app

The demo, with a fictional day and no service:

```bash
bun run build
bun web/demo/serve.ts [port]      # then open it; ?case=empty and ?case=down show those states
```

A real service that touches nothing of yours. It keeps your real HOME but its own herdr-core session and its own
folders:

```bash
SHEPHERDR_SESSION=try HC_SESSION=try SHEPHERDR_PORT=7801 SHEPHERDR_WEB=off SHEPHERDR_DATA=<scratch> \
  SHEPHERDR_TASK_STORE=<scratch> SHEPHERDR_TASK_SETTINGS=<scratch file> SHEPHERDR_NO_MIGRATE=1 bun service/main.ts
bun web/demo/live.ts 7801 <scratch>/token 7802      # a page in front of it, on 127.0.0.1:7802
```

Put wrapper scripts for `shepherdr-task` and `shepherdr-artifact` first on the PATH, so they run this checkout's copies with
the same variables. A page can't use the service on 127.0.0.1 by itself, so `live.ts` stands between them and adds
the token.

Never run the service or shepherdr-task on a changed `HOME`: a scheduler on another home can overwrite every machine's
spaces.
