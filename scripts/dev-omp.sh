#!/usr/bin/env bash
# Disposable interactive OMP TUI with the OMP Mobile bridge loaded, inside the PRIVATE tmux server
# `tmux -L ompm-dev` (never the user's default server).
#
#   scripts/dev-omp.sh [session-name] [cwd]   start (default name: omp-dev)
#   scripts/dev-omp.sh --stop <session-name>  stop (SIGHUP → OMP runs session_shutdown → bridge files removed)
#
# Isolation uses an allowlisted env (`env -i`, HOME not set),
# disposable PI_CODING_AGENT_DIR / PI_CONFIG_DIR / XDG dirs under $OMP_MOBILE_DEV_ROOT/<name>/runtime,
# `--trusted-extension` only (no ambient ~/.omp extensions), empty --plugin-dir, and the local synthetic
# provider `ompm-synthetic/local` (no network, no credentials).
#
# Env: OMP_MOBILE_HOME (default $OMP_MOBILE_DEV_ROOT/home), OMP_MOBILE_DEV_ROOT (default /tmp/omp-mobile-dev),
#      OMP_BIN (default: `omp` on PATH), OMP_MOBILE_DEV_WAIT (seconds to wait for registration, default 30),
#      OMPM_SYNTHETIC_START_DELAY_MS (synthetic provider: hold each prompt this long before its run starts, default 0),
#      OMPM_SYNTHETIC_SUBAGENT_HOLD_S (synthetic provider: a subagent first runs a ticking bash loop this many seconds, default 0),
#      OMPM_TOOLS (comma list of OMP tools to enable, e.g. bash,read,write,edit,grep,glob,task; default: none),
#      OMPM_SYNTHETIC_SCRIPT (synthetic provider script: `rich` answers prompts containing "demo" with a
#      thinking + markdown + real tool/subagent run; default: plain echo).
set -euo pipefail

TMUX_SOCKET=ompm-dev
ROOT=$(cd "$(dirname "$0")/.." && pwd)
PKG="$ROOT/integrations/omp-extension"
DEV_ROOT=${OMP_MOBILE_DEV_ROOT:-/tmp/omp-mobile-dev}

die() { echo "dev-omp: $*" >&2; exit 1; }
tm() { tmux -L "$TMUX_SOCKET" "$@"; }
has_session() { tm has-session -t "=$1" 2>/dev/null; }
valid_name() { [[ "$1" =~ ^[A-Za-z0-9_-]{1,40}$ ]] || die "invalid session name '$1' (use [A-Za-z0-9_-], ≤40 chars)"; }

if [[ "${1:-}" == "--help" || "${1:-}" == "-h" ]]; then
  sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'
  exit 0
fi

if [[ "${1:-}" == "--stop" ]]; then
  name=${2:-}
  [[ -n "$name" ]] || die "usage: dev-omp.sh --stop <session-name>"
  valid_name "$name"
  has_session "$name" || die "no session '$name' on tmux -L $TMUX_SOCKET"
  pid=$(tm display-message -p -t "=$name:" '#{pane_pid}')
  tm kill-session -t "=$name"
  for _ in $(seq 1 50); do kill -0 "$pid" 2>/dev/null || break; sleep 0.1; done
  if kill -0 "$pid" 2>/dev/null; then kill -TERM "$pid" 2>/dev/null || true; sleep 1; fi
  if kill -0 "$pid" 2>/dev/null; then kill -KILL "$pid" 2>/dev/null || true; fi
  echo "stopped '$name' (pid $pid)"
  exit 0
fi

name=${1:-omp-dev}
valid_name "$name"
has_session "$name" && die "session '$name' already running on tmux -L $TMUX_SOCKET (stop it with: $0 --stop $name)"

command -v tmux >/dev/null || die "tmux not found"
OMP=${OMP_BIN:-$(command -v omp || true)}
[[ -n "$OMP" && -x "$OMP" ]] || die "omp binary not found (set OMP_BIN)"
command -v bun >/dev/null || die "bun not found"
command -v python3 >/dev/null || die "python3 not found (needed to compute PI_CONFIG_DIR relative to \$HOME)"

run="$DEV_ROOT/$name"
runtime="$run/runtime"
rm -rf "$runtime"
mkdir -p "$runtime"/{agent,config,tmp,plugins,sessions} "$runtime"/xdg-data/omp "$runtime"/xdg-state/omp "$runtime"/xdg-cache/omp
cat >"$runtime/agent/config.yml" <<'YAML'
startup:
  quiet: true
  setupWizard: false
  checkUpdate: false
marketplace:
  autoUpdate: off
# Subagents (`task`) resolve models by role (`sonic` → @smol) and would otherwise pick any provider OMP finds
# credentials for; pin every role to the local synthetic model and allow only its provider.
enabledProviders: [ompm-synthetic]
modelRoles:
  default: ompm-synthetic/local
  smol: ompm-synthetic/local
  slow: ompm-synthetic/local
  plan: ompm-synthetic/local
  task: ompm-synthetic/local
  tiny: ompm-synthetic/local
  memory: ompm-synthetic/local
  commit: ompm-synthetic/local
  advisor: ompm-synthetic/local
  vision: ompm-synthetic/local
YAML
# The rich synthetic script's `edit` call uses replace-mode arguments (path/old_string/new_string), and a manual
# `/compact` after one demo run needs a recent-context budget far below OMP's 20K default: the demo's messages
# total ≈2K tokens, so anything larger keeps them all and OMP reports "Nothing to compact".
[[ "${OMPM_SYNTHETIC_SCRIPT:-}" != rich ]] || printf 'edit:\n  mode: replace\ncompaction:\n  keepRecentTokens: 200\n' >>"$runtime/agent/config.yml"

if [[ -n "${2:-}" ]]; then
  cwd=$(cd "$2" && pwd) || die "cwd '$2' does not exist"
else
  cwd="$run/cwd"
  mkdir -p "$cwd"
  [[ -f "$cwd/README.md" ]] || printf '# OMP Mobile disposable workspace\n\nScratch directory for session `%s` started by scripts/dev-omp.sh. Not a git repository.\n' "$name" >"$cwd/README.md"
  # The rich demo's second edited file (a two-file diff).
  mkdir -p "$cwd/notes"
  [[ -f "$cwd/notes/plan.md" ]] || printf '# Plan\n\n- [ ] Try the phone\n' >"$cwd/notes/plan.md"
fi

home_dir=${OMP_MOBILE_HOME:-$DEV_ROOT/home}
mkdir -p "$home_dir"
chmod 700 "$home_dir"
home_dir=$(cd "$home_dir" && pwd)

(cd "$PKG" && bun build src/index.ts --target bun --outfile dist/omp-mobile-bridge.js >/dev/null) || die "bridge build failed"
bundle="$PKG/dist/omp-mobile-bridge.js"
provider="$PKG/dev/synthetic-provider.ts"
config_rel=$(python3 -c 'import os,sys; print(os.path.relpath(sys.argv[1], os.path.expanduser("~")))' "$runtime/config")
# The bridge maps its pane via $TMUX/$TMUX_PANE (set by tmux in the pane, forwarded below at exec time) and
# asks tmux for the `$N` session id, so tmux must be on the allowlisted PATH.
tmux_dir=$(dirname "$(command -v tmux)")

launch="$run/launch.sh"
{
  echo '#!/bin/sh'
  printf 'cd %q || exit 1\n' "$cwd"
  printf 'exec /usr/bin/env -i'
  printf ' %q' \
    "PATH=/usr/bin:/bin:/usr/sbin:/sbin:$tmux_dir" "TERM=xterm-256color" "LANG=en_US.UTF-8" \
    "TMPDIR=$runtime/tmp" "PI_CODING_AGENT_DIR=$runtime/agent" "PI_CONFIG_DIR=$config_rel" \
    "XDG_DATA_HOME=$runtime/xdg-data" "XDG_STATE_HOME=$runtime/xdg-state" "XDG_CACHE_HOME=$runtime/xdg-cache" \
    "OMP_MOBILE_HOME=$home_dir" "PWD=$cwd" "OMPM_SYNTHETIC_START_DELAY_MS=${OMPM_SYNTHETIC_START_DELAY_MS:-0}" \
    "OMPM_SYNTHETIC_SUBAGENT_HOLD_S=${OMPM_SYNTHETIC_SUBAGENT_HOLD_S:-0}" "OMPM_SYNTHETIC_SCRIPT=${OMPM_SYNTHETIC_SCRIPT:-}"
  # Literal: expanded by the pane's shell when launch.sh runs inside tmux.
  printf ' "TMUX=$TMUX" "TMUX_PANE=$TMUX_PANE"'
  printf ' %q' \
    "$OMP" --trusted-extension "$bundle" --trusted-extension "$provider" \
    --plugin-dir "$runtime/plugins" --no-skills --no-rules --no-lsp --no-prewalk --no-title \
    --model ompm-synthetic/local --session-dir "$runtime/sessions"
  # Exactly the OMPM_TOOLS list. OMP ≥ 19.2: `--tools=<list>` alone (an empty list too; OMP adds its own
  # `report_issue`), since `--no-tools` there refuses extensions. Older: `--no-tools` plus `--tools=<list>`.
  IFS=. read -r omp_major omp_minor _ <<<"$("$OMP" --version 2>/dev/null | sed 's|.*/||')"
  if [[ "$omp_major" =~ ^[0-9]+$ && "$omp_minor" =~ ^[0-9]+$ ]] && ((omp_major > 19 || (omp_major == 19 && omp_minor >= 2))); then
    printf ' %q' "--tools=${OMPM_TOOLS:-}"
  else
    printf ' --no-tools'
    [[ -z "${OMPM_TOOLS:-}" ]] || printf ' %q' "--tools=$OMPM_TOOLS"
  fi
  echo
} >"$launch"
chmod 700 "$launch"

tm new-session -d -s "$name" -x 120 -y 40 -c "$cwd" "/bin/sh $(printf %q "$launch")"
pid=$(tm display-message -p -t "=$name:" '#{pane_pid}')

wait_s=${OMP_MOBILE_DEV_WAIT:-30}
registration=""
for _ in $(seq 1 $((wait_s * 10))); do
  for candidate in "$home_dir/hosts/$pid"-*.json; do
    [[ -f "$candidate" ]] && registration=$candidate && break 2
  done
  kill -0 "$pid" 2>/dev/null || die "OMP (pid $pid) exited before registering; run $launch in a terminal to see why"
  sleep 0.1
done
[[ -n "$registration" ]] || die "no registration for pid $pid in $home_dir/hosts after ${wait_s}s (session '$name' left running)"

cat <<EOF
OMP dev session '$name' running (pid $pid, tmux -L $TMUX_SOCKET)
  OMP_MOBILE_HOME=$home_dir
  registration:   $registration
  socket:         ${registration%.json}.sock
  cwd:            $cwd
  runtime:        $runtime
  attach:         tmux -L $TMUX_SOCKET attach -t $name
  stop:           $0 --stop $name
EOF
