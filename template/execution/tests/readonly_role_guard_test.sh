#!/usr/bin/env bash
# Golden test for execution/hooks/readonly_role_guard.sh (InunuNet/Athanor#1527 F3).
# Usage: bash execution/tests/readonly_role_guard_test.sh {deny|allow|robust|registered}
# READONLY_GUARD_UNDER_TEST overrides the hook path (red check).
#
# Design (round 4, after three apex QA rounds of shell-parser bypasses): for read-only roles the
# hook is a LEXICAL TRIPWIRE. The command is split into words on whitespace, quotes, shell
# punctuation, backslashes, '/', '.', '=' and ',' (no shell parsing at all), and it is denied when
# a build/serve/gate-fan pattern appears anywhere in that word stream. Quoted data that names a
# build ("grep 'next build'") is therefore denied on purpose: a read-only agent rephrases
# (grep 'next.build') and the denial message says so. Deliberate obfuscation is out of scope;
# execution/host_guard.py is the host-level backstop.
set -u
HOOK="${READONLY_GUARD_UNDER_TEST:-execution/hooks/readonly_role_guard.sh}"
fails=0

feed() { # agent_type ('' = key absent) command -> prints exit code
    python3 - "$1" "$2" 2>/dev/null <<'PY' | bash "$HOOK" >/dev/null 2>.tmp/sandbox/rrg.err
import json, sys
agent, cmd = sys.argv[1], sys.argv[2]
d = {"hook_event_name": "PreToolUse", "tool_name": "Bash", "tool_input": {"command": cmd},
     "session_id": "t", "cwd": "."}
if agent:
    d["agent_type"] = agent
    d["agent_id"] = "a1"
print(json.dumps(d))
PY
    echo $?
}

expect() { # want agent cmd
    local got; got=$(feed "$2" "$3")
    if [ "$got" != "$1" ]; then
        echo "FAIL: agent='$2' cmd='$3' want exit $1 got $got: $(head -c 300 .tmp/sandbox/rrg.err)"
        fails=$((fails + 1))
    elif [ "$1" = 2 ] && ! grep -qi 'rephrase' .tmp/sandbox/rrg.err; then
        echo "FAIL: deny for '$3' gave no rephrase hint on stderr"; fails=$((fails + 1))
    fi
}

deny_lines() { while IFS= read -r cmd; do [ -n "$cmd" ] && expect 2 analyst "$cmd"; done; }
allow_lines() { while IFS= read -r cmd; do [ -n "$cmd" ] && expect 0 analyst "$cmd"; done; }

mkdir -p .tmp/sandbox
case "${1:-}" in
deny)
    for role in analyst Explore Plan lead; do
        expect 2 "$role" "npx next build"
    done
    # rounds 1-3 (incl. apex QA gpt-6-astra + Gemini apex repros), one per line
    deny_lines <<'CMDS'
next dev
npm run build
pnpm run dev
yarn build
bun run start
bun build ./index.ts
cargo build --release
cargo test
xcodebuild -scheme X
./gradlew assemble
npx vite
npx webpack
npx tsc -b
docker build .
docker compose up -d
make test
python3 execution/contract.py gate x.yaml
python3 execution/gate_sweep.py
python3 execution/host_guard.py run -- sleep 1
cd site && npm run build
ls; next start
find . -name '*.sh' | xargs -P8 -n1 bash
xargs -P 4 -I{} sh -c {} < cmds
parallel -j4 bash ::: a.sh b.sh
parallel -j1 next build ::: .
( next build )
(cd site && npm run build)
(make test)
echo $(next build)
OUT=$(npx next build)
echo `npm run build`
echo ready & next build
env -i next build
env -S "next build"
time -p cargo build
npx --yes next build
npx --call="next build"
command -p make
nice npm run build
timeout 60 npm run build
nohup next start
bash -lc "next build"
bash -c "npm run build | tail"
printf ".\n" | xargs -n1 next build
echo build | xargs npm run
node node_modules/.bin/next build
node node_modules/.bin/vite
python3 -u execution/contract.py gate x.yaml
python3 -m execution.contract gate x.yaml
python3 -m execution.gate_sweep
python3 -m execution.host_guard run -- sleep 1
./execution/contract.py gate x.yaml
pnpm dev
npm start
yarn dev
pnpm next build
yarn run next build
bun next build
yarn workspaces foreach run build
pnpm -C site exec next build
npm exec -- next build
npm -- run build
yarn dlx vite
cargo --locked build
cargo +nightly build
cargo --manifest-path a/Cargo.toml test
docker compose -f compose.yml up
docker-compose -p app up -d
docker buildx build .
gmake all
2>/dev/null next build
cat <(next build)
xargs -I ">" next build
find . -maxdepth 0 -exec echo {} \; -exec next build \;
echo "it's $(next build)"
npm --prefix ./apps/customer-portal/frontend --silent run build
docker compose -f compose.dev.yml --project-name app up -d
pnpm --filter @scope/web-app --workspace-concurrency 1 --reporter append-only run dev
cargo --manifest-path crates/very/deep/nested/path/Cargo.toml --target-dir target/x build
npx next
next
pnpm exec next
cargo b --release
cargo r
cargo t
xargs -I{} -P8 bash {} < commands.txt
find . -name '*.sh' | xargs -I {} -P 4 bash {}
xargs -a cmds.txt -P 4 bash
xargs --max-args=1 -P 4 bash
xargs --max-procs=4 bash
npx --yes next
cd site && next
./node_modules/.bin/next
npm exec -- next
pnpm -C site next
docker-compose build
docker-compose -f compose.yml build
npx next;
(next)
(cd site && next)
OUT=$(npx next)
next; ls
cat commands.txt|xargs -P4 bash
(xargs -P4 bash < commands.txt)
find . -name '*.sh'|xargs -P8 -n1 bash
(xargs -P 4 -I{} sh -c {} < cmds)
(find . -name '*.sh' | xargs -P 4)
find . -name '*.sh' | xargs -P8; echo done
find . -print0 | xargs -0P 4 bash
xargs -rP 8 bash < cmds
docker compose start
docker compose run --rm web
npm run build-all
pnpm run dev-web
yarn build-storybook
npm run start-server
npx next@latest
bunx next@14
npx vite@5
pnpm dlx vite@latest
yarn dlx vite@latest
npx webpack@5
npx webpack-dev-server
find . -name '*.sh' | xargs -P "$(nproc)" -n1 bash
ls specs | xargs -P$(nproc) -I{} bash {}
xargs --max-procs=$N bash
xargs --max-procs="4" bash
xargs -P"4" bash
npx --call="next"
npx --call="xargs -P 4 bash"
cargo clippy --all-targets
cargo doc
cargo install --path .
docker buildx bake
ls execution/tests/*_test.sh | xargs -J % -P8 bash %
xargs -0 -J % -P 8 bash %
find . -name '*.sh' | xargs -J {} -P 4 bash {}
ls execution/tests/*_test.sh | gxargs -P8 -n1 bash
find . -print0 | xargs -0n 1 -P 4 bash
find . -print0 | xargs -0I {} -P 4 bash {}
xargs -R 2 -I {} -P 4 bash {}
ls | xargs --replace={} -P8 wc -l {}
ls | xargs --replace=% --max-procs=8 wc -l %
find . -name '*.sh' | xargs -l 1 -P 4 bash
find . -name '*.sh' | xargs -i"{}" -P 4 bash {}
echo build | gxargs npm run
turbo run build
nx run-many -t build
lerna run build
cargo tauri dev
docker compose watch
firebase emulators:start
firebase serve --only hosting
firebase deploy --only hosting
npx tsc -p .
tsc -p tsconfig.json
swift build
go build ./...
cmake --build build
ninja -C build
dotnet build
mvn package
bazel build //...
deno task build
ng build
ng serve
react-scripts build
node_modules/.bin/astro build
python3 -m http.server 8000
npx http-server out -p 8080
npx live-server
npx serve out
npx esbuild src/index.ts --bundle --outdir=dist
npx rollup -c
tauri dev
tauri build
node .next/standalone/server.js
php -S localhost:8000
docker run -p 3000:3000 web
CMDS
    # line continuation and comment-swallowing repros (multi-line, so not in the heredoc)
    expect 2 analyst $'npm run \\\nbuild'
    expect 2 analyst $'# it\'s a check\nnext build\n# don\'t panic'
    expect 2 analyst $'npx next\\\n--turbopack'
    expect 2 analyst $'find . -name "*.sh" | xargs\\\n -P 4 bash'
    expect 2 analyst $'find . -name "*.sh" | xargs -P\\\n4 bash'
    # documented false denials: quoted data naming a build is denied; the agent rephrases
    deny_lines <<'CMDS'
grep -rn 'next build' docs
grep -rn "npm run build" package.json
rg -n 'make test' docs
git log --grep "next build"
echo "run next build later"
ls node_modules/.bin/next
npm ls next
npm view next version
git ls-files | xargs -E "" grep -P 2026
find . -name '*.py' | xargs -d " " grep -P 1527
find . -name '*.py' | xargs grep -P 1527
git ls-files | xargs rg -P 2026
git ls-files | xargs grep -nP 500
CMDS
    ;;
allow)
    for cmd in "npx next build" "npm run build" "cargo build" "make test" "parallel -j8 make"; do
        expect 0 "" "$cmd"          # main session: no agent_type
        expect 0 dev "$cmd"
        expect 0 qa "$cmd"
    done
    allow_lines <<'CMDS'
cat package.json
git log --oneline -5
ls build/
cat docs/build.md
cat next.config.js
python3 execution/contract.py validate x.yaml
rg makefile
cat Makefile
sed -n 1,20p Makefile
xargs -n1 echo < list
xargs -P1 grep x
grep -rn ThreadPoolExecutor src
npm run
cargo metadata --format-version 1
docker ps
git diff --stat
python3 execution/brain.py recall "build failures" --n 5
git diff --name-only | xargs git log -p 2
find . -name '*.py' | xargs head -n 5; ps -p 1234
find . -name '*.patch' | xargs patch -p0 --dry-run
find . -name '*.py' | xargs head -n 5; pgrep -P 1234
ls | xargs --max-lines grep 1527
find . -name '*.py' | xargs -IREP grep 1527 REP
find . -name '*.py' | xargs -Ifiles grep 1527 files
find . -name '*.py' | xargs grep -n 1527 | head -5; pgrep -P 1234
cat Cargo.toml | wc -c
cat Cargo.toml | head -c 400
grep -rn serde Cargo.toml -B 2
cat .next/build-manifest.json
du -sh .next/cache/webpack
ls src-tauri/target/release
cat docs/make-test.md
CMDS
    ;;
robust)
    # never exit anything but 0 or 2: huge digit run, 1.1 MB command, bad JSON, no interpreter
    got=$(python3 -c "import json;print(json.dumps({'tool_name':'Bash','tool_input':{'command':'xargs -P'+'9'*5000+' echo'},'agent_type':'analyst'}))" | bash "$HOOK" >/dev/null 2>&1; echo $?)
    case "$got" in 0|2) ;; *) echo "FAIL: 5000-digit -P exit $got (must be 0 or 2)"; fails=$((fails + 1)) ;; esac
    got=$(python3 -c "import json;print(json.dumps({'tool_name':'Bash','tool_input':{'command':'echo '+'a'*1100000}}))" | bash "$HOOK" >/dev/null 2>&1; echo $?)
    [ "$got" = 0 ] || { echo "FAIL: 1.1 MB main-session command exit $got, want 0"; fails=$((fails + 1)); }
    got=$(echo 'not json' | bash "$HOOK" >/dev/null 2>&1; echo $?)
    [ "$got" = 0 ] || { echo "FAIL: unparseable input exit $got, want 0 (fail open)"; fails=$((fails + 1)); }
    got=$(echo '{"tool_name":"Bash","tool_input":{"command":"echo ok"}}' | PATH=/nonexistent /bin/bash "$HOOK" >/dev/null 2>&1; echo $?)
    [ "$got" = 0 ] || { echo "FAIL: no interpreter on PATH exit $got, want 0"; fails=$((fails + 1)); }
    got=$(echo '{"tool_name":"Read","tool_input":{"file_path":"x"},"agent_type":"analyst"}' | bash "$HOOK" >/dev/null 2>&1; echo $?)
    [ "$got" = 0 ] || { echo "FAIL: non-Bash tool exit $got, want 0"; fails=$((fails + 1)); }
    # linear time: 500 KB of plain words, 50k repeated tool words, 50k xargs words, each < 3 s
    for body in "'a '*250000" "'next '*50000" "'xargs '*50000" "'cargo '*50000"; do
        start=$(python3 -c 'import time;print(time.time())')
        got=$(python3 -c "import json;print(json.dumps({'tool_name':'Bash','tool_input':{'command':'echo '+$body},'agent_type':'analyst'}))" | bash "$HOOK" >/dev/null 2>&1; echo $?)
        took=$(python3 -c "import time;print(round(time.time()-$start,2))")
        case "$got" in 0|2) ;; *) echo "FAIL: $body exit $got"; fails=$((fails + 1)) ;; esac
        python3 -c "import sys;sys.exit(0 if $took < 3 else 1)" || { echo "FAIL: $body took ${took}s (quadratic?)"; fails=$((fails + 1)); }
    done ;;
registered)
    for f in .claude/settings.json template/.claude/settings.json; do
        python3 - "$f" <<'PY' || fails=$((fails + 1))
import json, sys
f = sys.argv[1]
s = json.load(open(f))
hits = [h for m in s.get("hooks", {}).get("PreToolUse", [])
        if m.get("matcher", "") in ("Bash", "*", "") or "Bash" in m.get("matcher", "")
        for h in m.get("hooks", []) if "readonly_role_guard.sh" in h.get("command", "")]
if not hits:
    print(f"FAIL: {f} does not register readonly_role_guard.sh on PreToolUse(Bash)")
    sys.exit(1)
PY
    done
    cmp -s execution/hooks/readonly_role_guard.sh template/execution/hooks/readonly_role_guard.sh \
        || { echo "FAIL: template twin differs"; fails=$((fails + 1)); } ;;
*) echo "usage: $0 {deny|allow|robust|registered}"; exit 2 ;;
esac
rm -f .tmp/sandbox/rrg.err
[ "$fails" = 0 ] && echo "PASS: ${1}" || { echo "$fails failure(s)"; exit 1; }
