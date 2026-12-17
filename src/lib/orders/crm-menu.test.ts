import { describe, expect, it } from 'vitest';

import { MenuImportError, parseMenuCsv, quoteFromMenu } from './crm-menu';

const CSV = [
  'category,item name,price,description,available,choice group,choice option,option price,group required,group max',
  'Burgers,Classic Burger,9.50,"Beef, lettuce",yes,Size,Regular,0,yes,1',
  'Burgers,Classic Burger,,,,Size,Large,2.00,,',
  'Burgers,Classic Burger,,,,Extras,Cheese,1.00,,3',
  'Burgers,Veggie Burger,"8,90",,yes,,,,,',
  'Drinks,Cola,2.50,,no,,,,,',
  'Drinks,Water,1.50,,,,,,,',
].join('\r\n');

describe('parseMenuCsv', () => {
  it('builds categories, items and choice groups', () => {
    const menu = parseMenuCsv(CSV);
    expect(menu.categories.map((c) => c.label)).toEqual(['Burgers', 'Drinks']);
    const burger = menu.categories[0].items[0];
    expect(burger.price).toBe(9.5);
    expect(burger.description).toBe('Beef, lettuce');
    expect(burger.has_choices).toBe(true);
    expect(burger.choices).toHaveLength(2);
    expect(burger.choices[0]).toMatchObject({
      title: 'Size',
      required: true,
      min: 1,
      max: 1,
    });
    expect(burger.choices[0].options.map((o) => o.price)).toEqual([0, 2]);
    expect(burger.choices[1]).toMatchObject({
      required: false,
      min: 0,
      max: 3,
    });
  });

  it('reads comma decimals and skips unavailable items', () => {
    const menu = parseMenuCsv(CSV);
    expect(menu.categories[0].items[1].price).toBe(8.9);
    expect(menu.categories[1].items.map((i) => i.name)).toEqual(['Water']);
  });

  it('rejects a missing header and bad prices', () => {
    expect(() => parseMenuCsv('foo,bar\n1,2')).toThrow(MenuImportError);
    expect(() => parseMenuCsv('category,item name,price\nA,B,abc')).toThrow(
      /not a valid price/
    );
  });
});

describe('quoteFromMenu', () => {
  it('adds option prices and multiplies by quantity', () => {
    const menu = parseMenuCsv(CSV);
    const burger = menu.categories[0].items[0];
    const quote = quoteFromMenu(menu, {
      order_type: 'collection',
      lines: [
        {
          menu_item_id: burger.id,
          quantity: 2,
          choices: [
            {
              group_id: burger.choices[0].id,
              option_ids: [burger.choices[0].options[1].id],
            },
          ],
        },
      ],
    });
    expect(quote.subtotal).toBe(23);
    expect(quote.total).toBe(23);
    expect(quote.points).toBeNull();
  });
});
