import type { PosMenu } from './client';

/**
 * Turn a POS menu into plain text for the AI knowledge base.
 *
 * Each category becomes its own paragraph (the knowledge base splits on
 * blank lines) and repeats the shop name, so a retrieved chunk still
 * makes sense on its own. This is a copy for chat answers only. Orders
 * are still priced live by the POS.
 */

function money(value: number, currency: string): string {
  try {
    return new Intl.NumberFormat('en-IE', {
      style: 'currency',
      currency,
    }).format(value);
  } catch {
    return `${value.toFixed(2)} ${currency}`;
  }
}

function describeChoices(
  item: PosMenu['categories'][number]['items'][number],
  currency: string
): string {
  const parts = (item.choices ?? [])
    .filter((c) => c.options?.length)
    .map((c) => {
      const options = c.options
        .map((o) =>
          o.price > 0 ? `${o.name} (+${money(o.price, currency)})` : o.name
        )
        .join(', ');
      return `${c.title}${c.required ? ' (required)' : ''}: ${options}`;
    });
  return parts.length ? ` Options: ${parts.join('; ')}.` : '';
}

export function menuToText(shopName: string, menu: PosMenu): string {
  const currency = menu.currency || 'EUR';
  const blocks: string[] = [];
  for (const category of menu.categories) {
    if (!category.items?.length) continue;
    const lines = category.items.map((item) => {
      const desc = item.description?.trim();
      return `- ${item.name}: ${money(item.price, currency)}${
        desc ? `. ${desc}` : ''
      }${describeChoices(item, currency)}`;
    });
    blocks.push(`${shopName} menu, ${category.label}:\n${lines.join('\n')}`);
  }
  return blocks.join('\n\n');
}

/**
 * The collection and delivery menus can differ in price. Return one text
 * when they match, otherwise both, labelled.
 */
export function combineMenuTexts(
  shopName: string,
  collection: PosMenu,
  delivery: PosMenu | null
): string {
  const a = menuToText(shopName, collection);
  if (!delivery) return a;
  const b = menuToText(shopName, delivery);
  if (a === b) return a;
  return (
    `${menuToText(`${shopName} (collection)`, collection)}\n\n` +
    menuToText(`${shopName} (delivery)`, delivery)
  );
}
