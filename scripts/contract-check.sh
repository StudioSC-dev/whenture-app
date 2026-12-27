#!/usr/bin/env bash
# OpenAPI breaking-change gate (STU-759). Compares packages/contracts/openapi.json with a baseline
# using oasdiff, and fails on any change oasdiff classes as breaking at error level.
#
#   scripts/contract-check.sh
#       Working tree against refs/remotes/origin/main.
#   scripts/contract-check.sh ci <event> <sha>
#       Commit <sha> against its first parent; <event> is pull_request, workflow_dispatch or push. On a pull request,
#       <sha> is GitHub's merge commit, so its first parent is the target branch tip and the check
#       sees the contract as it would be after merging.
#
# Exit 0: compatible. Exit 1: breaking change at error level. Exit 2: the check could not run
# (unreadable revision or contract, missing or wrong oasdiff); a diagnostic goes to stderr.
#
# The oasdiff version is pinned here and in .github/workflows/ci.yml; a test keeps them equal.
# The binary is looked up at $OASDIFF_BIN, else ~/.cache/whenture/oasdiff/<version>/oasdiff.

OASDIFF_VERSION="1.35.0"
CONTRACT_PATH="packages/contracts/openapi.json"
FAIL_ON="ERR"

bin="${OASDIFF_BIN:-$HOME/.cache/whenture/oasdiff/$OASDIFF_VERSION/oasdiff}"

die() {
  echo "contract-check: $*" >&2
  exit 2
}

[ "$#" -eq 0 ] || [ "$1" = "ci" ] || die "usage: contract-check.sh [ci <event> <sha>]"

root=$(git rev-parse --show-toplevel 2>/dev/null) || die "not inside a git repository"
cd "$root" || die "cannot enter $root"

# The pinned executable must exist and report exactly the pinned version.
[ -f "$bin" ] && [ -x "$bin" ] || die "pinned oasdiff $OASDIFF_VERSION not found at $bin (see docs/whenture-code-stack.md section 7)"
reported=$("$bin" --version 2>&1) || die "oasdiff at $bin failed to run: $reported"
[ "$reported" = "oasdiff version $OASDIFF_VERSION" ] || die "expected oasdiff version $OASDIFF_VERSION at $bin, got: $reported"

work=$(mktemp -d) || die "cannot create a temporary directory"
trap 'rm -rf "$work"' EXIT
base_file="$work/base.json"
head_file="$work/head.json"

# Writes the contract as committed at a revision to a file.
read_revision() {
  local rev=$1 out=$2
  git rev-parse --verify --quiet "$rev^{commit}" >/dev/null || die "revision $rev cannot be read"
  git show "$rev:$CONTRACT_PATH" >"$out" 2>/dev/null || die "$CONTRACT_PATH cannot be read at revision $rev"
}

if [ "$#" -eq 0 ]; then
  # Read the exact ref: a local branch or tag named origin/main (or refs/remotes/origin/main) must not shadow it.
  ref_hash=$(git show-ref --hash --verify -- refs/remotes/origin/main 2>/dev/null) || die "refs/remotes/origin/main cannot be read (fetch origin first)"
  base_rev=$(git rev-parse --verify --quiet "$ref_hash^{commit}") || die "refs/remotes/origin/main is not a commit"
  read_revision "$base_rev" "$base_file"
  [ -f "$root/$CONTRACT_PATH" ] && [ -r "$root/$CONTRACT_PATH" ] || die "working-tree $CONTRACT_PATH cannot be read"
  cp "$root/$CONTRACT_PATH" "$head_file" || die "working-tree $CONTRACT_PATH cannot be read"
else
  [ "$#" -eq 3 ] || die "usage: contract-check.sh ci <event> <sha>"
  event=$2
  head_sha=$3
  case "$event" in
    pull_request | workflow_dispatch | push) ;;
    *) die "unsupported event '$event' (expected pull_request, workflow_dispatch or push)" ;;
  esac
  [ -n "$head_sha" ] || die "$event needs a commit"
  git rev-parse --verify --quiet "$head_sha^{commit}" >/dev/null || die "revision $head_sha cannot be read"
  base_rev=$(git rev-parse --verify --quiet "$head_sha^1^{commit}") || die "$head_sha has no first parent to compare with"
  read_revision "$base_rev" "$base_file"
  read_revision "$head_sha" "$head_file"
fi

# A script-owned empty config, so a config file in the checkout or OASDIFF_CONFIG cannot filter or
# demote findings; external $refs are never resolved, so a contract cannot make the runner fetch or read.
echo '{}' >"$work/oasdiff-config.yaml"
env -u OASDIFF_CONFIG "$bin" breaking "$base_file" "$head_file" --config "$work/oasdiff-config.yaml" \
  --allow-external-refs=false --fail-on "$FAIL_ON"
status=$?
case "$status" in
  0) exit 0 ;;
  1)
    echo "contract-check: breaking change at error level in $CONTRACT_PATH" >&2
    exit 1
    ;;
  *) die "oasdiff failed to run (exit $status)" ;;
esac
