import { describe, it, expect } from 'vitest';

import { buildSystemPrompt } from './defaults';

describe('buildSystemPrompt — ordering', () => {
  it('teaches the AI to take orders when a shop is connected', () => {
    const p = buildSystemPrompt({
      userPrompt: null,
      mode: 'auto_reply',
      orderTaking: true,
    });
    expect(p).toContain('[[ORDER]]');
    expect(p).toContain('Never state prices or a total');
    expect(p).not.toContain('[[START_ORDER]]');
  });

  it('keeps the button flow when no shop is connected', () => {
    const p = buildSystemPrompt({ userPrompt: null, mode: 'auto_reply' });
    expect(p).toContain('[[START_ORDER]]');
    expect(p).not.toContain('[[ORDER]]');
  });
});
