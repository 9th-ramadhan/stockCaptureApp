#!/usr/bin/env bash
set -euo pipefail

if [ -n "${MYSQL_USER:-}" ]; then
  MYSQL_PWD="${MYSQL_ROOT_PASSWORD}" mysql -u root -e "GRANT PROCESS, CREATE, DROP ON *.* TO '${MYSQL_USER}'@'%'; FLUSH PRIVILEGES;"
fi
