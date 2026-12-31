#!/usr/bin/env bash
set -u

if [ $# -eq 0 ]; then
  echo 'usage: scripts/smoke.sh <command...>, for example scripts/smoke.sh node src/cli.ts' >&2
  exit 2
fi

command -v ps >/dev/null || {
  echo 'scripts/smoke.sh needs ps' >&2
  exit 2
}

command=()
for word; do
  case $word in
    /*) ;;
    *) [ -e "$word" ] && word=$PWD/$word ;;
  esac
  command+=("$word")
done

dir=$(mktemp -d "${TMPDIR:-/tmp}/cronthing-smoke.XXXXXX")
hub_pid= runner_pid= sleeper=

alive() {
  case $(ps -o stat= -p "$1") in '' | Z*) return 1 ;; esac
}

gone() { ! alive "$1"; }

within() {
  local deadline=$((SECONDS + $1))
  shift
  until "$@"; do
    [ $SECONDS -lt $deadline ] || return 1
    sleep 0.1
  done
}

cleanup() {
  local pid
  for pid in $runner_pid $hub_pid; do
    kill "$pid" 2>/dev/null
    within 10 gone "$pid" || kill -9 "$pid"
    wait "$pid"
  done 2>/dev/null
  [ -z "$sleeper" ] || gone "$sleeper" || kill -9 "$sleeper"
  rm -rf "$dir"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

check() {
  local name=$1
  shift
  if within 20 "$@" 2>"$dir/check.err"; then
    echo "ok   $name"
    return
  fi
  echo "FAIL $name"
  tail -n 20 "$dir"/*.err "$dir"/*.out >&2
  exit 1
}

cronthing() { "${command[@]}" "$@" --data-dir "$dir/hub"; }

prints() {
  local expected=$1
  shift
  "$@" | grep -qF -- "$expected"
}

get() { curl -sSf --max-time 5 -b cookies "$url$1"; }

ended() {
  local status=0
  gone "$1" || return 1
  wait "$1" || status=$?
  [ $status -eq 0 ] || {
    echo "exit status $status" >&2
    return 1
  }
}

add() {
  local id=$1 prompt=$2
  shift 2
  {
    printf '%s\n' "id: $id" "name: Smoke $id" 'schedule: 0 3 * * *' 'mode: trigger' 'run:' '  adapter: shell'
    printf '  %s\n' "$@" 'prompt: |'
    printf '    %s\n' "$prompt"
  } >"$dir/$id.yaml"
  prints "added $id" cronthing add "$dir/$id.yaml"
}

run() { prints "queued $1" cronthing run "$1"; }

cd "$dir" || exit 1
mkdir hub remote
touch cookies
echo 'SMOKE_DOTENV=read' >.env
(umask 077 && echo 'SMOKE_SECRET="two words # and a hash"' >hub/secrets.env)

check 'a job is added' add hello 'echo "hello, dotenv ${SMOKE_DOTENV-unread}"' 'timeout: 1m'

"${command[@]}" serve --port 0 --data-dir "$dir/hub" >serve.out 2>serve.err &
hub_pid=$!
check 'the hub serves on a free port' grep -q 'serving on http' serve.out
url=$(sed -n 's/.*serving on //p' serve.out)
check 'health answers' prints '"ok"' get /api/health

check 'owner setup prints a link' eval 'cronthing owner setup password | grep "^http" >owner.out'
check 'the link opens the setup page' prints "Set the owner's password" curl -sSf --max-time 5 "$(cat owner.out)"
rm owner.out
check 'the sign-in page is served' prints 'Sign in to cronthing' get /login
check 'the page is closed before signing in' eval '! get /api/runners 2>/dev/null'
check 'owner link prints a link' eval 'cronthing owner link | sed -n "s/.*token=//p" >owner.out && [ -s owner.out ]'
check 'the link signs in' eval 'curl -sSf --max-time 5 -c cookies -H "content-type: application/json" -d "{\"token\":\"$(cat owner.out)\"}" "$url/api/auth/owner/link" | grep -q ok'
rm owner.out

check 'a run is queued' run hello
check 'the run ends ok' prints '"state":"ok"' get /api/jobs/hello
check 'its log holds the output and a .env file is not read' prints 'hello, dotenv unread' cronthing logs hello

check 'a job with a secret is added' \
  add secret '[ "$SMOKE_SECRET" = "two words # and a hash" ] && echo secret matches' 'secrets: [SMOKE_SECRET]'
check 'the secret job is queued' run secret
check 'the job gets its secret from secrets.env' prints 'secret matches' cronthing logs secret

check 'a job that outlives its timeout is added' add slow 'sleep 300 & echo "child $!"; wait' 'timeout: 2s'
check 'the slow job is queued' run slow
check 'the slow job starts a child' prints 'child ' cronthing logs slow
sleeper=$(cronthing logs slow | sed -n 's/^child //p')
check 'the log names the child' [ -n "$sleeper" ]
check 'the timeout fails the run' prints 'timed out after 2 s' get /api/jobs/slow
check 'the child is dead' gone "$sleeper"

check 'the page is served' prints '<title>cronthing</title>' get /
check 'the manifest is served' prints '"display":"standalone"' get /manifest.webmanifest
check 'the calendar feed lists a job' prints 'SUMMARY:Smoke hello' get /calendar.ics

check 'an unknown time zone is refused' \
  eval 'TZ=Mars/Olympus cronthing feed link https://cron.example 2>&1 | grep -q "time zone is unknown"'

check 'a runner is paired' eval 'cronthing runner pair smoke-remote --labels remote >pair.out'
token=$(sed -n 's/^export CRONTHING_RUNNER_TOKEN=//p' pair.out)
rm pair.out
CRONTHING_RUNNER_TOKEN=$token "${command[@]}" runner --hub "$url" --data-dir "$dir/remote" >runner.out 2>runner.err &
runner_pid=$!
check 'the runner connects' grep -q 'connected to http' runner.out
check 'the runner is listed' eval 'cronthing runners | grep smoke-remote | grep -q "remote.*connected"'
check 'a job for the label is added' add faraway 'echo from the remote runner' 'labels: [remote]'
check 'the labelled job is queued' run faraway
check 'the remote runner completes it' prints '"state":"ok"' get /api/jobs/faraway
check 'the run names the remote runner' prints '"runnerName":"smoke-remote"' get /api/jobs/faraway
check 'its log reached the hub' prints 'from the remote runner' cronthing logs faraway

check '/mcp without a token leads into sign-in' \
  eval 'curl -s --max-time 5 -D - -o mcp.out -X POST "$url/mcp" | tr -d "\r" | tee mcp.head | grep -q "^HTTP/1.1 401" && grep -qi "^www-authenticate: Bearer resource_metadata=" mcp.head'
check 'the hub names its /mcp' prints "\"resource\":\"$url/mcp\"" get /.well-known/oauth-protected-resource/mcp
check 'the hub describes its sign-in service' \
  prints '"client_id_metadata_document_supported":true' get /.well-known/oauth-authorization-server/api/auth
check 'no app is approved yet' [ -z "$(cronthing agents)" ]

kill "$runner_pid"
check 'the runner stops' ended "$runner_pid"
runner_pid=
kill -INT "$hub_pid"
check 'the hub stops' ended "$hub_pid"
hub_pid=

echo 'all checks passed'
