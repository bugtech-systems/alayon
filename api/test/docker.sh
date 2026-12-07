#!/bin/sh
# Runs the API tests inside the compose network (see the api-test service).
# Copies the source so node_modules with dev dependencies stay in the container.
set -e
mkdir -p /app && cd /src && tar --exclude=node_modules -cf - . | tar -xf - -C /app && cd /app
npm ci --no-audit --no-fund --loglevel=error
node --input-type=module -e "
import pg from 'pg';
const url = new URL(process.env.TEST_ADMIN_DATABASE_URL); const name = url.pathname.slice(1); url.pathname = '/postgres';
const c = new pg.Client({ connectionString: url.href }); await c.connect();
if (!(await c.query('SELECT 1 FROM pg_database WHERE datname = \$1', [name])).rowCount) await c.query('CREATE DATABASE ' + name);
await c.end();"
ADMIN_DATABASE_URL="$TEST_ADMIN_DATABASE_URL" node src/scripts/migrate.js > /dev/null
exec node --test test/
