#!/bin/sh
# start-backend.sh COMMAND...: the backend container's entrypoint. It starts
# as root only to hand the backend's files to the unprivileged node user,
# then runs COMMAND as node (as the official postgres image does):
#
# - the frames volume (/data): one created by an earlier image, which ran as
#   root, holds root's files, so it is handed over once;
# - the env file (/config/vt.env, mounted from selfhost/.env): on the host
#   it may be readable by its owner alone (chmod 600), so node gets its own
#   copy, in memory (/dev/shm), readable by node alone.
#
# Run as another user (compose's `user:`), it changes nothing and runs
# COMMAND as that user, which must then be able to read both itself.

set -eu
src=/config/vt.env
env=/dev/shm/vt.env

if [ "$(id -u)" != 0 ]; then
  [ -r "$env" ] || cp "$src" "$env"
  exec "$@"
fi

[ "$(stat -c %u /data)" = "$(id -u node)" ] || chown -R node:node /data
install -m 600 -o node -g node "$src" "$env"

export HOME=/home/node USER=node
exec setpriv --reuid=node --regid=node --init-groups -- "$@"
