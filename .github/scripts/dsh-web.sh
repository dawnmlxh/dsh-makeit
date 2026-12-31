#!/usr/bin/env bash
# GitHub-hosted Ubuntu only. Keep the CLI, profile and package under separate roots.
set -euo pipefail
version="$1"
runner="$(cd "$(dirname "$0")" && pwd)/dsh-web.mjs"
tmp="$(mktemp -d "$RUNNER_TEMP/makeit.XXXXXXXX")"
trap 'rm -rf -- "$tmp"' EXIT
npm pack --ignore-scripts --pack-destination "$tmp" --silent
mkdir -p "$tmp/cli" "$tmp/home" "$tmp/project"
npm install --prefix "$tmp/cli" --ignore-scripts --no-fund --no-audit --no-save --no-package-lock \
  "@deepseek-ai/dsh@$version" pnpm@10.34.11
export HOME="$tmp/home" DSH_HOME="$tmp/home/dsh" PATH="$tmp/cli/node_modules/.bin:$PATH"
export DSH_TELEMETRY_DISABLED=1 CI=true
cd "$tmp/project"
if ! dsh --version; then
  echo "cli=failed" >> "$GITHUB_OUTPUT"
  echo "::error::DSH $version failed to start before installing MakeIt. Check the host dependencies."
  exit 1
fi
echo "cli=passed" >> "$GITHUB_OUTPUT"
dsh plugin --profile web add "$tmp"/dsh-makeit-*.tgz
node "$runner" "$tmp/cli" "$version"
