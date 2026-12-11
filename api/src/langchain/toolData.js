// src/langchain/toolData.js
// How a tool's list result reads to the composer and the reply template. Default tools return
// lists (products, customers, orders, staff, prices, ledger entries); each item becomes one
// short line of its name and the fields a reply needs, so the model answers from the actual
// rows instead of a count.

/** Fields that name an item, in the order tried. */
const NAME_KEYS = ['name', 'title', 'item', 'product', 'label', 'reference', 'customer_name', 'full_name', 'description'];
/** Fields a reply quotes about an item, in the order shown. */
const VALUE_KEYS = [
  'price_display', 'total_display', 'normal_display', 'amount_php', 'total_php', 'balance_php', 'unit_price_display',
  'status_label', 'status', 'stock', 'qty', 'quantity', 'scheduled_for', 'window', 'next_delivery_on',
  'phone', 'contact_number', 'role', 'category', 'service', 'unit', 'date', 'created_at_display',
];
const FLAG_KEYS = ['sold_out', 'low', 'active', 'express'];
const MAX_LINE = 220;

const isScalar = (v) => ['string', 'number', 'boolean'].includes(typeof v);
const clean = (v) => String(v).replace(/\s+/g, ' ').trim();
/** Ids and raw cents are for code, not for the customer. */
const hidden = (key, item) => /(^|_)ids?$/.test(key) && !/reference/.test(key)
  || (/_cents$/.test(key) && Object.keys(item).some((k) => k !== key && k.startsWith(key.replace(/_cents$/, ''))));

/** The field that names an item ({key, value}), or null. */
export function itemName(item) {
  if (!item || typeof item !== 'object') return null;
  for (const key of NAME_KEYS) if (isScalar(item[key]) && clean(item[key])) return { key, value: clean(item[key]) };
  return null;
}

/** The fields a reply quotes about an item, as [key, value] pairs (name excluded). */
export function itemFields(item, max = 4) {
  if (!item || typeof item !== 'object') return [];
  const name = itemName(item)?.key;
  const out = [];
  for (const key of VALUE_KEYS) {
    if (key !== name && isScalar(item[key]) && clean(item[key]) !== '') out.push([key, clean(item[key])]);
    if (out.length >= max) return out;
  }
  if (!out.length) {
    // No known field: the first plain fields, so an owner's custom tool still reads.
    for (const [key, v] of Object.entries(item)) {
      if (key === name || hidden(key, item) || !isScalar(v) || clean(v) === '' || FLAG_KEYS.includes(key)) continue;
      out.push([key, clean(v)]);
      if (out.length >= max) break;
    }
  }
  return out;
}

/** One line for a list item: "Adobo rice meal, price_display: PHP 120 (sold out)". */
export function itemLine(item) {
  if (!item || typeof item !== 'object') return clean(item ?? '');
  const name = itemName(item);
  const fields = itemFields(item).map(([k, v]) => `${k.replace(/_display$/, '')}: ${v}`);
  const flags = FLAG_KEYS.filter((k) => item[k] === true).map((k) => k.replace(/_/g, ' '));
  const line = [name?.value, ...fields].filter(Boolean).join(', ') + (flags.length ? ` (${flags.join(', ')})` : '');
  return line.length > MAX_LINE ? `${line.slice(0, MAX_LINE - 1)}…` : line;
}

/**
 * A list as prompt lines: scalars joined on one line, objects one per line, at most `max`
 * shown with how many more were left out.
 */
export function listLines(list, { max = 15, indent = '  ' } = {}) {
  if (!Array.isArray(list) || !list.length) return [];
  if (list.every(isScalar)) {
    const shown = list.slice(0, max * 2).map(clean).join(', ');
    return [`${indent}${shown}${list.length > max * 2 ? `, and ${list.length - max * 2} more` : ''}`];
  }
  const lines = list.slice(0, max).map((item) => `${indent}- ${itemLine(item)}`);
  if (list.length > max) lines.push(`${indent}(${list.length - max} more not shown)`);
  return lines;
}
