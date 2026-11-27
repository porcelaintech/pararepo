#!/bin/sh
set -eu
resources=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
exec "$resources/runtime/bin/node" "$resources/app/src/cli.ts" "$@"
