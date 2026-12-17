import type {
  PosMenu,
  PosMenuCategory,
  PosMenuChoice,
  PosMenuItem,
  PosOrderType,
  PosQuote,
  PosQuoteRequest,
} from '@/lib/pos/client';

/**
 * CRM-stored menu: CSV import and a local price quote.
 *
 * Used by outlets in `menu_mode = 'crm'` (fallback / test mode). The menu
 * has the same shape as the POS menu, so the ordering bot does not care
 * where it came from.
 *
 * CSV columns (header row required, names case-insensitive):
 *   category, item name, price, description, available,
 *   choice group, choice option, option price,
 *   group required, group max          (the last two are optional)
 *
 * One row per item, or per option of an item: repeat the category and
 * item name on each option row; price/description/available are read
 * from the first row of the item.
 */

export const MAX_MENU_ITEMS = 500;

export class MenuImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MenuImportError';
  }
}

/** Minimal RFC 4180 parser: quoted fields, "" escapes, CRLF or LF. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  const src = text.replace(/^﻿/, '');
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          quoted = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.trim() !== ''));
}

function slug(value: string): string {
  return (
    value
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'x'
  );
}

function parsePrice(raw: string, where: string): number {
  const cleaned = raw.replace(/[€\s]/g, '').replace(',', '.');
  const n = Number(cleaned);
  if (cleaned === '' || !Number.isFinite(n) || n < 0) {
    throw new MenuImportError(`${where}: "${raw}" is not a valid price`);
  }
  return Math.round(n * 100) / 100;
}

function parseBool(raw: string, fallback: boolean): boolean {
  const v = raw.trim().toLowerCase();
  if (v === '') return fallback;
  if (['yes', 'y', 'true', '1', 'available'].includes(v)) return true;
  if (['no', 'n', 'false', '0', 'unavailable'].includes(v)) return false;
  throw new MenuImportError(`"${raw}" is not yes/no`);
}

export function parseMenuCsv(
  text: string,
  orderType: PosOrderType = 'collection'
): PosMenu {
  const rows = parseCsv(text);
  if (rows.length < 2) {
    throw new MenuImportError(
      'The file needs a header row and at least one item'
    );
  }
  const header = rows[0].map((h) => h.trim().toLowerCase());
  const col = (...names: string[]) =>
    header.findIndex((h) => names.includes(h));
  const cCat = col('category');
  const cName = col('item name', 'item', 'name');
  const cPrice = col('price');
  const cDesc = col('description');
  const cAvail = col('available');
  const cGroup = col('choice group', 'group');
  const cOption = col('choice option', 'option');
  const cOptPrice = col('option price');
  const cReq = col('group required', 'required');
  const cMax = col('group max', 'max');
  if (cCat < 0 || cName < 0 || cPrice < 0) {
    throw new MenuImportError(
      'Missing columns: the header must include category, item name and price'
    );
  }

  const get = (r: string[], i: number) => (i >= 0 ? (r[i] ?? '').trim() : '');

  const categories = new Map<string, PosMenuCategory>();
  const items = new Map<string, PosMenuItem>();
  const skipped = new Set<string>();
  let itemCount = 0;

  rows.slice(1).forEach((r, idx) => {
    const line = idx + 2;
    const catLabel = get(r, cCat);
    const itemName = get(r, cName);
    if (!catLabel || !itemName) {
      throw new MenuImportError(
        `Row ${line}: category and item name are required`
      );
    }

    let cat = categories.get(slug(catLabel));
    if (!cat) {
      cat = { id: `cat-${slug(catLabel)}`, label: catLabel, items: [] };
      categories.set(slug(catLabel), cat);
    }

    const key = `${slug(catLabel)}/${slug(itemName)}`;
    if (skipped.has(key)) return;
    let item = items.get(key);
    if (!item) {
      const priceRaw = get(r, cPrice);
      if (!parseBool(get(r, cAvail), true)) {
        // Unavailable items are left out of the menu entirely.
        skipped.add(key);
        return;
      }
      item = {
        id: `item-${slug(catLabel)}-${slug(itemName)}`,
        name: itemName,
        description: get(r, cDesc) || null,
        price: parsePrice(priceRaw, `Row ${line}`),
        image: null,
        has_choices: false,
        choices: [],
      };
      if (++itemCount > MAX_MENU_ITEMS) {
        throw new MenuImportError(
          `A menu can have at most ${MAX_MENU_ITEMS} items`
        );
      }
      items.set(key, item);
      cat.items.push(item);
    }
    const groupTitle = get(r, cGroup);
    const optionName = get(r, cOption);
    if (!groupTitle && !optionName) return;
    if (!groupTitle || !optionName) {
      throw new MenuImportError(
        `Row ${line}: choice group and choice option go together`
      );
    }
    let group = item.choices.find((g) => g.title === groupTitle);
    if (!group) {
      const required = parseBool(get(r, cReq), false);
      const maxRaw = get(r, cMax);
      const max = maxRaw ? Math.max(1, Math.floor(Number(maxRaw)) || 1) : 1;
      group = {
        id: `grp-${slug(groupTitle)}`,
        title: groupTitle,
        required,
        min: required ? 1 : 0,
        max,
        options: [],
      } satisfies PosMenuChoice;
      item.choices.push(group);
      item.has_choices = true;
    }
    const optPriceRaw = get(r, cOptPrice);
    group.options.push({
      id: `opt-${slug(groupTitle)}-${slug(optionName)}`,
      name: optionName,
      price: optPriceRaw ? parsePrice(optPriceRaw, `Row ${line}`) : 0,
    });
  });

  const result = [...categories.values()].filter((c) => c.items.length > 0);
  if (result.length === 0) {
    throw new MenuImportError('No available items found in the file');
  }
  return { order_type: orderType, currency: 'EUR', categories: result };
}

/** Reject anything that is not a usable stored menu. */
export function isStoredMenu(value: unknown): value is PosMenu {
  const m = value as PosMenu | null;
  return (
    !!m &&
    typeof m === 'object' &&
    Array.isArray(m.categories) &&
    m.categories.every((c) => Array.isArray(c?.items))
  );
}

export function menuSummary(menu: PosMenu): {
  categories: number;
  items: number;
} {
  return {
    categories: menu.categories.length,
    items: menu.categories.reduce((n, c) => n + c.items.length, 0),
  };
}

/** Price an order against a stored menu. No delivery charge, no points. */
export function quoteFromMenu(
  menu: PosMenu,
  request: Omit<PosQuoteRequest, 'phone'>
): PosQuote {
  const byId = new Map<string, PosMenuItem>();
  for (const c of menu.categories) for (const i of c.items) byId.set(i.id, i);

  let subtotal = 0;
  const items = request.lines.map((line) => {
    const item = byId.get(line.menu_item_id);
    if (!item) throw new Error(`Unknown menu item ${line.menu_item_id}`);
    let unit = item.price;
    for (const pick of line.choices ?? []) {
      const group = item.choices.find((g) => g.id === pick.group_id);
      if (!group) continue;
      for (const optId of pick.option_ids) {
        const opt = group.options.find((o) => o.id === optId);
        if (opt) unit += opt.price;
      }
    }
    const total = Math.round(unit * line.quantity * 100) / 100;
    subtotal += total;
    return {
      menu_item_id: item.id,
      name: item.name,
      quantity: line.quantity,
      unit_price: Math.round(unit * 100) / 100,
      total,
    };
  });
  subtotal = Math.round(subtotal * 100) / 100;
  return {
    items,
    subtotal,
    delivery_charge: 0,
    points: null,
    redeemed_points: 0,
    points_discount: 0,
    total: subtotal,
    currency: menu.currency || 'EUR',
  };
}
