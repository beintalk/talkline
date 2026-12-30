#!/bin/sh
# Run inside the node container (make -C talkline mcpb): validate the manifest, stage manifest + icon + dist/talkline.mjs, pack.
# Output: talkline/package/beintalk-talkline-<version>.mcpb (a zip: no node_modules, no native modules, one readable script).
set -eu
MCPB="@anthropic-ai/mcpb@2.1.2"
cd "$(dirname "$0")/.."
V=$(node -p "require('./mcpb/manifest.json').version")
S=$(mktemp -d)
mkdir "$S/server"
cp mcpb/manifest.json mcpb/icon.png "$S/"
cp dist/talkline.mjs "$S/server/talkline.mjs"
npx -y "$MCPB" validate "$S/manifest.json"
rm -f "beintalk-talkline-$V.mcpb"
npx -y "$MCPB" pack "$S" "beintalk-talkline-$V.mcpb"
rm -rf "$S"
ls -l "beintalk-talkline-$V.mcpb"
