# Tenancy and row-level security

Every business and `ai_*` table has a `tenant_id`. Postgres row-level security
(RLS) only shows a connection the rows whose `tenant_id` equals the
transaction-local setting `app.tenant_id`. `src/db.js` sets that setting from
the caller's login token on every query, so a store can never read or change
another store's data, even through a bug in a route.

## Turning it on (one time)

1. Apply the migration with the owner connection you use today:
   `npm run migrate`
   This creates the first tenant `tnt_alayon` and moves every existing row and
   user into it. Nothing else changes yet.
2. Give the API its own database login. In psql, as the owner:
   `ALTER ROLE alayon_app LOGIN PASSWORD 'choose-a-strong-password';`
3. In `api/.env` (local runs; Docker builds both URLs from the root `.env`):
   - `ADMIN_DATABASE_URL` = your current owner URL (for migrations and `tenant:create`)
   - `DATABASE_URL` = `postgres://alayon_app:<password>@127.0.0.1:5432/water-refill`
   - `JWT_SECRET` and `SERVICE_TOKEN`: long random strings (see `.env.example`)
4. In the SMS gateway worker's environment, set `SMS_INBOUND_API_TOKEN` to the same value as `SERVICE_TOKEN`.
5. Give yourself a studio login: `npm run user:password -- --username <you> --role owner`

RLS does not apply to superusers or the table owner. That is why step 2 and 3
matter: until the API connects as `alayon_app`, the isolation is not enforced.
The migration runner and the GSM worker keep using the owner connection.

## Adding a store

`npm run tenant:create -- --id tnt_store2 --name "Store 2"`, then
`npm run user:password -- --username store2owner --role owner --tenant tnt_store2`.

## Known gaps (later steps)

- The GSM worker writes as the owner and its rows default to `tnt_alayon`.
  The modem→tenant map comes with the GSM gateway rewrite.
- `ai_models` is still shared by all tenants (per-tenant overrides are a later item).
- Running the tests: `TEST_ADMIN_DATABASE_URL` (owner) and `TEST_DATABASE_URL`
  (`alayon_app`) against a migrated database, then `npm test`.
