import { describe, it, expect } from 'vitest';
import { combineMenuTexts, menuToText } from './menu-text';
import type { PosMenu } from './client';

const menu = (price: number): PosMenu => ({
  order_type: 'collection',
  currency: 'EUR',
  categories: [
    {
      id: 'c1',
      label: 'Burgers',
      items: [
        {
          id: 'i1',
          name: 'Classic Burger',
          description: 'Beef patty',
          price,
          has_choices: true,
          choices: [
            {
              id: 'g1',
              title: 'Size',
              required: true,
              min: 1,
              max: 1,
              options: [
                { id: 'o1', name: 'Regular', price: 0 },
                { id: 'o2', name: 'Large', price: 2 },
              ],
            },
          ],
        },
      ],
    },
    { id: 'c2', label: 'Empty', items: [] },
  ],
});

describe('menuToText', () => {
  it('lists items with prices, descriptions and choices', () => {
    const text = menuToText('Bell Pepper', menu(9.5));
    expect(text).toContain('Bell Pepper menu, Burgers:');
    expect(text).toContain('Classic Burger');
    expect(text).toContain('€9.50');
    expect(text).toContain('Beef patty');
    expect(text).toContain('Size (required): Regular, Large (+€2.00)');
  });

  it('skips empty categories', () => {
    expect(menuToText('Shop', menu(9.5))).not.toContain('Empty');
  });
});

describe('combineMenuTexts', () => {
  it('returns one text when both menus match', () => {
    const text = combineMenuTexts('Shop', menu(9.5), menu(9.5));
    expect(text).not.toContain('(delivery)');
  });

  it('labels both when delivery prices differ', () => {
    const text = combineMenuTexts('Shop', menu(9.5), menu(10.5));
    expect(text).toContain('Shop (collection) menu');
    expect(text).toContain('Shop (delivery) menu');
    expect(text).toContain('€10.50');
  });
});
