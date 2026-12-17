#!/usr/bin/env bash
set -euo pipefail

if [ -n "${MYSQL_USER:-}" ]; then
  mysql -u root -p"${MYSQL_ROOT_PASSWORD}" -e "GRANT PROCESS, CREATE, DROP ON *.* TO '${MYSQL_USER}'@'%'; FLUSH PRIVILEGES;"
fi
