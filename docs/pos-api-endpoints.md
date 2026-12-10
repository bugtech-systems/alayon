# Alayon POS API endpoints

Every route the Alayon POS API (`alayon-pos`, `apps/api`, mounted at `/api/v1`) serves, and where Alayon AI uses it. Taken from `apps/api/src/app.ts` and `apps/api/src/modules/*/*.routes.ts`.

The agent signs in as one POS user per store (`POS_EMAIL`, see [pos-integration.md](pos-integration.md)). Every call runs with that user's POS permissions, so a default tool whose permission the agent's user lacks answers "not allowed" instead of data.

**Used by** names the Alayon AI code that calls the route:

- a tool name in `code` is an Alayon Studio default tool (`api/src/tools/defaults.js`);
- *client* is the POS client (`api/src/pos/client.js`);
- *studio login* is `POST /api/auth/pos-login`.

Money is always integer centavos (`…Cents`). Phones are stored as the register typed them (`0917 555 0548`).

## Auth (`/auth`)

| Method | Path | Permission | Used by |
|---|---|---|---|
| POST | /auth/register | public | |
| POST | /auth/login | public | *client*, *studio login* |
| POST | /auth/refresh | public | |
| POST | /auth/logout | public | *studio login* |
| GET | /auth/me | signed in | |
| POST | /auth/change-password | signed in | |
| POST | /auth/change-pin | signed in | |
| POST | /auth/logout-all | signed in | |
| GET | /auth/sessions | signed in | |
| DELETE | /auth/sessions/:id | signed in | |
| POST | /auth/switch-store | signed in | |

## Public storefront (no sign-in)

| Method | Path | Notes | Used by |
|---|---|---|---|
| GET | /public/store/:slug | store page and menu | |
| POST | /public/store/:slug/carts | track a cart | |
| DELETE | /public/store/:slug/carts/:id | clear a cart | |
| POST | /public/store/:slug/orders | place an online order | |
| GET | /public/store/:slug/orders/:reference | order status by reference | |
| GET | /mobile/latest, /mobile/latest/qr.png | app download | |

## Store and settings

| Method | Path | Permission | Used by |
|---|---|---|---|
| GET | /merchant/me | signed in | `store_information` |
| PATCH | /merchant/me | settings.edit.* | |
| GET | /stores | signed in | |
| POST | /stores | stores.create | |
| PATCH | /stores/:id | stores.edit | |
| POST | /stores/:id/deactivate, /activate | stores.deactivate | |
| GET | /stores/:id/removal-check | stores.remove | |
| POST | /stores/:id/remove, /restore | stores.remove | |
| GET | /stores/:id/members | stores.view | |
| PUT, DELETE | /stores/:id/members/:userId | stores.members.edit | |
| GET | /payment-methods | pos.view, settings.view | `store_information` |
| POST | /payment-methods | settings.edit.pos | |
| PATCH, DELETE | /payment-methods/:id | settings.edit.pos | |
| GET | /displays | signed in | |
| PATCH | /displays/:id | displays.configure | |
| GET | /permissions/me | signed in | |
| GET | /permissions/roles | permissions.view | |
| GET | /permissions/custom-roles | permissions.view, staff.view | |
| POST | /permissions/custom-roles | permissions.edit | |
| PATCH, DELETE | /permissions/custom-roles/:id | permissions.edit | |
| PUT | /permissions/roles/:role | permissions.edit | |
| GET | /permissions/users/:userId | permissions.view | |
| PUT | /permissions/users/:userId | permissions.edit | |
| GET | /audit-logs | audit.view | |
| GET | /geo/barangays | signed in | |
| GET | /notifications/log, /notifications/preview | admin | |
| POST | /uploads/product-image, /staff-photo, /logo, /payment-qr | various | |
| GET | /sync/pull | signed in | |
| POST | /sync/push | signed in | |
| POST | /dev/… | development only | |

## Catalog and inventory

| Method | Path | Permission | Used by |
|---|---|---|---|
| GET | /catalog | signed in | `product_informations`, `bulk_pricing`, `order_quote`, `order_create` |
| GET | /products | signed in | |
| POST | /products | products.create | |
| POST | /products/import | products.import | |
| POST | /products/bulk-edit | products.bulk_edit + products.edit | |
| PATCH | /products/:id | products.edit | |
| POST | /products/:id/sold-out | products.sold_out | |
| DELETE | /products/:id | products.delete | |
| PUT | /products/:id/components | inventory.kits.edit | |
| GET | /categories | signed in | |
| POST | /categories | products.create | |
| PATCH | /categories/:id | products.edit | |
| DELETE | /categories/:id | products.delete | |
| GET | /inventory | inventory.view | `inventory_levels` |
| GET | /inventory/movements | inventory.movements.view | |
| POST | /inventory/adjust | inventory.adjust | |
| POST | /inventory/batches | inventory.adjust | |
| POST | /inventory/batches/:id/discard | inventory.batches.discard | |
| GET | /inventory/items/names | inventory.view, cash_drawer.cash_out, pos.view | |
| GET | /inventory/items | inventory.view | `inventory_levels` |
| POST | /inventory/items | inventory.items.edit | |
| PATCH, DELETE | /inventory/items/:id | inventory.items.edit | |
| GET | /laundry/price-list | products.view, pos.view | `laundry_price_list` |
| PUT | /laundry/price-list | products.edit | |

## Customers

| Method | Path | Permission | Used by |
|---|---|---|---|
| GET | /customers | customers.view | `customers_lists`, `customer_profile`, every customer lookup by phone |
| POST | /customers | customers.edit | `customer_create` |
| GET | /customers/:id | customers.view | `customer_profile` |
| PATCH | /customers/:id | customers.edit, customers.credit_limit.edit | |
| GET | /customers/:id/statement | customers.view | `customer_statement` |
| POST | /customers/:id/payments | customers.payments.take | `payment_record` |

## Sales

| Method | Path | Permission | Used by |
|---|---|---|---|
| POST | /sales | pos.charge | `order_quote` (zero-total quote, refused with the POS totals), `order_create` |
| GET | /sales | transactions.view, pos.view | `order_history`, `order_status` (sale-based stores) |
| GET | /sales/:id | transactions.view, pos.view | |
| POST | /sales/:id/void | void permission | |
| GET | /sales/:id/returns | transactions.view, pos.view | |
| POST | /sales/:id/returns | transactions.return | |
| POST | /sales/returns/:id/settle-exchange | transactions.return | |
| POST | /sales/import/preview, /import/map, /import | transactions.import | |
| GET | /void-logs | transactions.view_removed | |
| GET | /cash-drawer/current | cash_drawer.view, pos.view, delivery.collect_payment | |
| POST | /cash-drawer/open | cash_drawer.open | |
| POST | /cash-drawer/close | cash_drawer.close | |
| POST | /cash-drawer/movements | per movement | |
| GET | /cash-drawer/sessions, /sessions/:id | cash_drawer.view | |
| GET | /bir/terminals | bir.view, bir.manage, pos.view | |
| POST | /bir/terminals | bir.manage | |
| PATCH | /bir/terminals/:id | bir.manage | |
| GET | /bir/terminals/:id/x-reading, /z-readings | bir.view | |
| POST | /bir/terminals/:id/z-readings | bir.z_reading | |

## Jobs, deliveries and online orders

| Method | Path | Permission | Used by |
|---|---|---|---|
| GET | /service-orders | job view | `order_history`, `order_status`, `next_delivery`, `order_cancel_check` |
| GET | /service-orders/riders | delivery.assign, delivery.view | |
| POST | /service-orders/pickups | pos.charge, delivery.assign | `laundry_pickup_schedule` |
| PATCH | /service-orders/:id/schedule | pos.charge, delivery.assign | |
| POST | /service-orders/route | delivery.assign (peddler display) | |
| PATCH | /service-orders/:id/status | job view | `order_cancel` (QUEUED → CANCELLED) |
| POST | /service-orders/:id/claim | laundry.board.update, pos.charge | |
| GET, POST | /service-orders/:id/issues | job view / laundry.board.update | |
| POST | /service-orders/issues/:id/settle | laundry.issues.settle | |
| PUT | /service-orders/:id/garments | laundry.board.update, pos.charge | |
| POST | /service-orders/:id/assign | delivery.assign, delivery.update | |
| POST | /service-orders/:id/deliver, /fail | delivery.update (peddler display) | |
| GET | /online-orders | online_orders.view | `order_history`, `order_status`, `order_cancel_check` |
| GET | /online-orders/deliveries | delivery.view | |
| POST | /online-orders/:id/assign | delivery.assign, delivery.update | |
| PATCH | /online-orders/:id/status | online_orders.update, delivery.update | `order_cancel` (PENDING → CANCELLED) |
| GET | /kitchen/tickets | kitchen.view (kitchen display) | |
| PATCH | /kitchen/tickets/:id/status, /items/:itemId/status | kitchen.bump | |
| POST | /kitchen/tickets/:id/cancel-requests | kitchen.cancel.request | |
| GET | /kitchen/cancel-requests | kitchen.cancel.approve | |
| PATCH | /kitchen/cancel-requests/:id | kitchen.cancel.approve | |
| POST | /kitchen/tickets/:id/prints | kitchen.print | |
| POST | /locations | delivery.location.update | |
| GET | /locations/live, /trail | map.view, delivery.location.view | |

## Water and LPG refilling (`/water`)

| Method | Path | Permission | Used by |
|---|---|---|---|
| GET | /water/containers | customers.view, refill.subscriptions.manage, delivery.update | `container_balance`, `inventory_levels`, `order_create` |
| GET | /water/customers | customers.view | |
| POST | /water/customers | customers.edit | |
| GET, PATCH | /water/customers/:id | customers.view / customers.edit | |
| POST | /water/customers/:id/bottles | customers.edit | |
| GET | /water/subscriptions | refill.subscriptions.manage, customers.view | `recurring_deliveries`, `next_delivery`, `customer_profile` |
| POST | /water/subscriptions | refill.subscriptions.manage | |
| PATCH | /water/subscriptions/:id | refill.subscriptions.manage | |
| POST | /water/subscriptions/generate | refill.subscriptions.manage | |
| GET | /water/driver-cash | delivery.cash_ledger.view | |
| GET, POST | /water/loads | delivery.update, delivery.assign | |
| POST | /water/loads/:id/reconcile | delivery.update, delivery.assign | |
| GET | /water/ledger | driver.earnings.view, staff.view_pay, delivery.assign | |
| POST | /water/ledger/:id/decision | delivery.assign, staff.view_pay | |

## Staff

| Method | Path | Permission | Used by |
|---|---|---|---|
| GET | /users | staff.view | `staff_lists` |
| POST | /users | staff.create | |
| PATCH | /users/:id | staff.edit | |
| POST | /users/:id/reset-pin | staff.reset_pin | |
| GET | /staff/time-entries | staff.time.view | |
| POST | /staff/time-entries/clock-in, /clock-out | staff.clock | |
| GET | /staff/payroll | staff.time.view | |
| POST | /staff/overtime | staff.overtime.edit | |
| DELETE | /staff/overtime/:id | staff.overtime.edit | |

## Reports

| Method | Path | Permission | Used by |
|---|---|---|---|
| GET | /dashboard/summary | dashboard.view, home.view | `sales_summary` |
| GET | /dashboard/cash-drawer | dashboard.view, home.view | |
| GET | /reports/sales | reports.view.sales_* | |
| GET | /reports/kitchen | reports.view.kitchen_prep_time | |
| GET | /reports/z-reading | reports.view.z_reading | |
| GET | /reports/:key | reports.view (and the report's own) | |

## SQL tools

SQL custom tools read the POS database directly (`POS_DATABASE_URL`), not the API. They see only the store's own rows of the tables listed in `api/src/pos/sqlSchema.js`; see [studio.md](studio.md#custom-tools).
