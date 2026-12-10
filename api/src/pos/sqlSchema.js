// src/pos/sqlSchema.js
// The Alayon POS tables an owner-written SQL tool may read (custom tools, kind "sql").
//
// SQL tools run on the POS database (POS_DATABASE_URL), not the API. The POS database has no
// row-level security, so the store boundary is enforced here: every query runs under a WITH
// clause that redefines each POS table, by its own name, as only the open store's rows
// (`posScopeCtes`). The owner's query is nested inside it, so `FROM "Customer"` reads the
// store's customers and nothing else. Tables that are not listed (sign-in tokens, audit logs,
// permissions, sync state, ...) and any table the POS adds later read as empty. Schema-qualified
// names (public."Customer") are refused by the query check in tools/custom.js, so the
// redefinition cannot be bypassed.
//
// Table and column names are the POS Prisma model and field names: quoted CamelCase
// ("Customer"."createdAt"). Money is integer centavos (…Cents). Times are timestamps (UTC).
'use strict';

/**
 * How each table is limited to one store:
 *   merchant / store : its own merchantId / storeId column is the store id;
 *   parent           : its rows belong to a parent table row of the store (child column → parent);
 *   select           : a fixed column list (the store row itself, its staff), never sensitive columns.
 */
export const POS_SQL_TABLES = [
  // Store and staff
  { table: 'Merchant', select: 'SELECT t."id", t."slug", t."name", t."businessType", t."isActive", t."createdAt" FROM public."Merchant" t WHERE t."id" = $STORE',
    columns: ['id', 'slug', 'name', 'businessType', 'isActive', 'createdAt'], note: 'The open store.' },
  { table: 'User', select: `SELECT u."id", us."role", u."name", u."active", u."color", u."hiredAt", u."shiftStatus", u."clockedInAt", u."createdAt", u."deletedAt"
      FROM public."User" u JOIN public."UserStore" us ON us."userId" = u."id" WHERE us."storeId" = $STORE`,
    columns: ['id', 'role', 'name', 'active', 'color', 'hiredAt', 'shiftStatus', 'clockedInAt', 'createdAt', 'deletedAt'],
    note: 'Staff of the store (role in this store). No email, phone, PIN or pay.' },
  { table: 'TimeEntry', merchant: true, columns: ['id', 'userId', 'clockInAt', 'clockOutAt', 'source', 'note', 'createdAt'] },
  { table: 'OvertimeEntry', merchant: true, columns: ['id', 'userId', 'workDate', 'minutes', 'note', 'createdByName', 'createdAt', 'deletedAt'] },
  { table: 'StorePaymentMethod', store: true, columns: ['id', 'kind', 'name', 'accountName', 'accountNumber', 'isActive', 'sortOrder', 'deletedAt'] },

  // Catalog and stock
  { table: 'Category', merchant: true, columns: ['id', 'name', 'emoji', 'sortOrder', 'isMenuCategory', 'deletedAt'] },
  { table: 'Product', merchant: true, columns: ['id', 'categoryId', 'name', 'sku', 'barcode', 'description', 'priceCents', 'costCents', 'stock', 'lowStockThreshold', 'unit', 'available', 'availableOnline', 'trackStock', 'sendToKitchen', 'pricingMode', 'isDeposit', 'soldOut', 'soldOutAt', 'createdAt', 'updatedAt', 'deletedAt'] },
  { table: 'ProductPriceTier', parent: ['productId', 'Product'], columns: ['id', 'productId', 'minQty', 'unitPriceCents'] },
  { table: 'ProductComponent', parent: ['productId', 'Product'], columns: ['id', 'productId', 'inventoryItemId', 'qty', 'unit'] },
  { table: 'ProductBatch', merchant: true, columns: ['id', 'productId', 'batchNo', 'qty', 'remainingQty', 'unit', 'receivedAt', 'expiresAt', 'discardedAt'] },
  { table: 'InventoryItem', merchant: true, columns: ['id', 'name', 'sku', 'unit', 'stock', 'threshold', 'costPerUnitCents', 'supplier', 'isContainer', 'lastRestockedAt', 'deletedAt'] },
  { table: 'InventoryMovement', merchant: true, columns: ['id', 'productId', 'inventoryItemId', 'itemName', 'unit', 'type', 'qty', 'before', 'after', 'userName', 'note', 'saleId', 'createdAt'] },

  // Customers
  { table: 'Customer', store: true, columns: ['id', 'name', 'phone', 'address', 'note', 'addresses', 'customFields', 'creditLimitCents', 'createdAt', 'updatedAt', 'deletedAt'],
    note: 'phone as typed at the register, e.g. "0917 555 0548". The balance is not a column: charges are Sale."creditCents", payments CustomerPayment."amountCents".' },
  { table: 'CustomerPayment', store: true, columns: ['id', 'customerId', 'amountCents', 'method', 'reference', 'note', 'byName', 'createdAt'] },
  { table: 'DepositRefund', store: true, columns: ['id', 'customerId', 'inventoryItemId', 'qty', 'amountCents', 'byName', 'createdAt'] },

  // Sales
  { table: 'Sale', merchant: true, columns: ['id', 'receiptNo', 'status', 'source', 'orderType', 'cashierId', 'cashierName', 'subtotalCents', 'discountCents', 'serviceChargeCents', 'taxCents', 'totalCents', 'cogsCents', 'paymentMethod', 'creditCents', 'depositCents', 'refundedCents', 'customerId', 'customerName', 'tableNo', 'note', 'delivery', 'voidedAt', 'voidReason', 'createdAt', 'deletedAt'],
    note: 'status COMPLETED, VOIDED or REFUNDED; orderType DINE_IN, TAKEOUT, DELIVERY or ONLINE.' },
  { table: 'SaleLine', parent: ['saleId', 'Sale'], columns: ['id', 'saleId', 'productId', 'name', 'qty', 'unitPriceCents', 'costCents', 'isDeposit', 'weightGrams', 'discountCents', 'note', 'deletedAt'] },
  { table: 'SalePayment', merchant: true, columns: ['id', 'saleId', 'position', 'method', 'amountCents', 'methodLabel', 'reference', 'createdAt'] },
  { table: 'SaleReturn', merchant: true, columns: ['id', 'saleId', 'returnNo', 'reason', 'refundMethod', 'refundCents', 'customerId', 'byName', 'createdAt', 'deletedAt'] },
  { table: 'SaleReturnLine', parent: ['returnId', 'SaleReturn'], columns: ['id', 'returnId', 'saleLineId', 'productId', 'name', 'qty', 'amountCents', 'restock'] },
  { table: 'VoidLog', merchant: true, columns: ['id', 'kind', 'productId', 'productName', 'qty', 'amountCents', 'reason', 'userName', 'createdAt'] },
  { table: 'CashDrawerSession', merchant: true, columns: ['id', 'reference', 'status', 'openedByName', 'closedByName', 'openedAt', 'closedAt', 'openingFloatCents', 'countedCashCents', 'expectedCashCents', 'varianceCents'] },
  { table: 'CashMovement', merchant: true, columns: ['id', 'sessionId', 'type', 'amountCents', 'reason', 'saleId', 'byName', 'createdAt'] },
  { table: 'ZReading', store: true, columns: ['id', 'terminalId', 'zCounter', 'businessDate', 'transactionCount', 'grossCents', 'discountCents', 'vatCents', 'netSalesCents', 'voidCents', 'refundCents', 'createdAt'] },

  // Orders, jobs and deliveries
  { table: 'OnlineOrder', merchant: true, columns: ['id', 'reference', 'status', 'customerName', 'customerPhone', 'fulfillment', 'deliveryZoneName', 'assignedToName', 'address', 'note', 'paymentMethod', 'subtotalCents', 'totalCents', 'items', 'saleId', 'createdAt'],
    note: 'status PENDING, ACCEPTED, PREPARING, READY, OUT_FOR_DELIVERY, COMPLETED or CANCELLED.' },
  { table: 'OnlineOrderItem', merchant: true, columns: ['id', 'onlineOrderId', 'productId', 'name', 'qty', 'unitPriceCents', 'note', 'isDeposit'] },
  { table: 'ServiceOrder', store: true, columns: ['id', 'kind', 'status', 'reference', 'saleId', 'customerId', 'customerName', 'customerPhone', 'fulfillment', 'address', 'qty', 'weightGrams', 'services', 'containersOut', 'containersIn', 'assignedToName', 'amountDueCents', 'collectedCents', 'tagNumber', 'express', 'note', 'subscriptionId', 'scheduledFor', 'windowLabel', 'startedAt', 'readyAt', 'deliveredAt', 'claimedAt', 'createdAt', 'deletedAt'],
    note: 'Refill and laundry jobs. kind REFILL or LAUNDRY; status QUEUED, IN_PROGRESS, FILLED, PICKUP_SCHEDULED, PICKED_UP, RECEIVED, WASHING, DRYING, IRONING, READY, OUT_FOR_DELIVERY, DELIVERED, CLAIMED or CANCELLED.' },
  { table: 'ServiceOrderEvent', store: true, columns: ['id', 'serviceOrderId', 'status', 'note', 'byName', 'createdAt'] },
  { table: 'GarmentLine', store: true, columns: ['id', 'serviceOrderId', 'position', 'service', 'item', 'qty'] },
  { table: 'JobIssue', store: true, columns: ['id', 'serviceOrderId', 'kind', 'item', 'qty', 'note', 'amountCents', 'status', 'settledAt', 'createdAt'] },
  { table: 'ContainerMovement', store: true, columns: ['id', 'serviceOrderId', 'inventoryItemId', 'type', 'qty', 'customerId', 'customerName', 'byName', 'createdAt'] },
  { table: 'WaterSubscription', store: true, columns: ['id', 'customerId', 'productId', 'containerItemId', 'qty', 'intervalDays', 'weekdays', 'nextRunOn', 'windowLabel', 'address', 'note', 'isActive', 'createdAt'],
    note: 'Recurring refill deliveries.' },
  { table: 'DriverLoad', store: true, columns: ['id', 'driverId', 'driverName', 'businessDate', 'status', 'expectedCashCents', 'remittedCashCents', 'cashVarianceCents', 'openedAt', 'reconciledAt'] },
  { table: 'DriverLoadLine', parent: ['driverLoadId', 'DriverLoad'], columns: ['id', 'driverLoadId', 'inventoryItemId', 'itemName', 'loadedFullQty', 'deliveredFullQty', 'returnedFullQty', 'emptiesInQty'] },
  { table: 'StaffLedgerEntry', store: true, columns: ['id', 'userId', 'kind', 'amountCents', 'status', 'note', 'createdAt'] },
  { table: 'KitchenTicket', merchant: true, columns: ['id', 'saleId', 'onlineOrderId', 'ticketNo', 'orderType', 'tableNo', 'customerName', 'status', 'startedAt', 'readyAt', 'servedAt', 'createdAt'] },
  { table: 'KitchenTicketItem', parent: ['ticketId', 'KitchenTicket'], columns: ['id', 'ticketId', 'productId', 'name', 'qty', 'optionLabel', 'note', 'status'] },
];

/** POS tables that exist but read as empty in SQL tools (secrets, internals, other stores). */
export const POS_HIDDEN_TABLES = [
  'Business', 'RefreshToken', 'UserStore', 'StoreRole', 'StorePermission', 'Display', 'AuditLog', 'NotificationLog',
  'SyncCursor', 'IdempotencyKey', 'Terminal', 'SaleImportSource', 'ProductBatchAllocation', 'ProductKitProductComponent',
  'ReceiptCounter', 'OnlineCartSession', 'KitchenPrint', 'KitchenCancelRequest', 'StaffLocationPoint', '_prisma_migrations',
];

const quote = (name) => `"${String(name).replace(/"/g, '""')}"`;

function scopedSelect(spec, storeParam) {
  const t = quote(spec.table);
  if (spec.select) return spec.select.replaceAll('$STORE', storeParam);
  if (spec.merchant) return `SELECT t.* FROM public.${t} t WHERE t."merchantId" = ${storeParam}`;
  if (spec.store) return `SELECT t.* FROM public.${t} t WHERE t."storeId" = ${storeParam}`;
  const [column, parentTable] = spec.parent;
  const parent = POS_SQL_TABLES.find((p) => p.table === parentTable);
  return `SELECT t.* FROM public.${t} t WHERE t.${quote(column)} IN (SELECT p."id" FROM (${scopedSelect(parent, storeParam)}) p)`;
}

/**
 * The WITH list that redefines every POS table as the store's rows (`storeParam` is the bound
 * parameter holding the store id, e.g. "$3::text"). `existing` is every table in the database's
 * public schema: listed tables missing from it are left out (Postgres checks every WITH entry),
 * and each table this list does not know reads as empty, so it is never exposed. Null assumes
 * the full POS schema.
 */
export function posScopeCtes(storeParam, existing = null) {
  const has = existing ? new Set(existing) : null;
  const usable = (spec) => !has || (has.has(spec.table) && (!spec.parent || usable(POS_SQL_TABLES.find((p) => p.table === spec.parent[1]))))
    && (!spec.select || !spec.select.includes('"UserStore"') || has.has('UserStore'));
  const scoped = POS_SQL_TABLES.filter(usable);
  const named = new Set(scoped.map((s) => s.table));
  const hidden = [...new Set([...POS_HIDDEN_TABLES, ...POS_SQL_TABLES.map((s) => s.table), ...(existing || [])])].filter((n) => !named.has(n));
  return [
    ...scoped.map((spec) => `${quote(spec.table)} AS (${scopedSelect(spec, storeParam)})`),
    ...hidden.map((name) => `${quote(name)} AS (SELECT NULL::text AS hidden WHERE false)`),
  ].join(',\n');
}

/** The readable tables for the Studio editor and the tool generator. */
export function posSqlCatalog() {
  return POS_SQL_TABLES.map(({ table, columns, note }) => ({ table, columns, ...(note ? { note } : {}) }));
}
