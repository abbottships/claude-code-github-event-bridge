#!/usr/bin/env bash
# Publish a release: put main's tree plus the built, version-stamped plugin on the `release` branch
# (what Claude Code users install from) and tag it. Run by CI on pushes to main, after the plugin has
# been built and stamped in the working tree. Usage: scripts/publish-release.sh <version>
#   RELEASE_BRANCH (default: release), REMOTE (default: origin)
# Writes published=true|false to $GITHUB_OUTPUT when that is set.
set -euo pipefail

version=${1:?usage: publish-release.sh <version>}
branch=${RELEASE_BRANCH:-release}
remote=${REMOTE:-origin}
src=$(git rev-parse HEAD)
out() { [ -z "${GITHUB_OUTPUT:-}" ] || echo "published=$1" >> "$GITHUB_OUTPUT"; }

[ -f plugin/dist/gh-events.mjs ] || { echo "plugin/dist/gh-events.mjs is missing: build first" >&2; exit 1; }
built=$(node -p "require('./plugin/.claude-plugin/plugin.json').version")
[ "$built" = "$version" ] || { echo "plugin.json says $built, not $version: stamp first" >&2; exit 1; }

work=$(mktemp -d "${TMPDIR:-/tmp}/publish-release.XXXXXX")
trap 'git worktree remove --force "$work/rel" 2>/dev/null || true; rm -rf "$work"' EXIT

if git ls-remote --exit-code --heads "$remote" "$branch" > /dev/null 2>&1; then
  git fetch -q --no-tags "$remote" "$branch"
  # Runs can finish out of order; never move the release branch backwards.
  prev=$(git show "FETCH_HEAD:plugin/.claude-plugin/plugin.json" | node -p "JSON.parse(require('fs').readFileSync(0,'utf8')).version" 2>/dev/null || echo 0.0.0)
  if [ "$(printf '%s\n%s\n' "$prev" "$version" | sort -V | tail -n1)" != "$version" ] || [ "$prev" = "$version" ]; then
    echo "release is already at $prev; not publishing $version"
    out false
    exit 0
  fi
  git worktree add -q --detach "$work/rel" FETCH_HEAD
  git -C "$work/rel" checkout -q -B "$branch"
else
  git worktree add -q --detach "$work/rel" HEAD
  git -C "$work/rel" checkout -q --orphan "$branch"
fi

# Everything users need and nothing else: the marketplace, the built plugin, and the docs.
git -C "$work/rel" rm -rfq --ignore-unmatch . 
mkdir -p "$work/rel/.claude-plugin"
cp -R .claude-plugin/. "$work/rel/.claude-plugin/"
cp -R plugin "$work/rel/plugin"
cp -R examples "$work/rel/examples"
cp LICENSE README.md "$work/rel/"
git -C "$work/rel" add -A -f

git -C "$work/rel" commit -q -m "release v$version" -m "Built from $src"
git -C "$work/rel" tag "v$version"
git -C "$work/rel" push -q "$remote" "$branch" "v$version"
echo "published v$version to $branch ($(git -C "$work/rel" rev-parse --short HEAD))"
out true
