#!/usr/bin/env sh
set -eu
ROOT="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
npm install --global "$ROOT"
promptx init
printf '%s\n' "PromptX installed. Try: promptx optimize --prompt 'Write a Python script'"
