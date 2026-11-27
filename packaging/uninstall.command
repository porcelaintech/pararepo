#!/bin/sh
set -eu
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
resources="$here/Pararepo.app/Contents/Resources"
exec "$resources/runtime/bin/node" "$resources/launcher/manage.mjs" uninstall "$@"
