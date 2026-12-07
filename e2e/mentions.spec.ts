// Unit spec for lib/mentions.ts (runs under Playwright like the repo's other logic specs):
// mentions are linked, and never inside a span that is already a link.
import { expect, test } from '@playwright/test';

import { MENTION_MARK, linkMentionsInBlocks, type MentionEntity } from '@/lib/mentions';

interface Span {
  _type: 'span';
  _key: string;
  text: string;
  marks?: string[];
}
interface Block {
  _type: 'block';
  _key: string;
  children: Span[];
  markDefs: { _key: string; _type: string; href?: string }[];
}

const LINK_KEY = 'l1';
const ENTITIES: MentionEntity[] = [
  { id: 'saoc', kind: 'saoc', names: ['SAOC'], href: 'https://saoc.co.za/' },
];

function block(markDefs: Block['markDefs'], marks: string[]): Block {
  return {
    _type: 'block',
    _key: 'b0',
    markDefs,
    children: [{ _type: 'span', _key: 's0', text: 'Run by the SAOC.', marks }],
  };
}

test.describe('linkMentionsInBlocks', () => {
  test('wraps a plain mention in a mentionLink mark carrying the href', () => {
    const [out] = linkMentionsInBlocks([block([], [])], ENTITIES) as Block[];
    const linked = out.children.filter((c) => c.marks?.length);
    expect(linked.map((c) => c.text)).toEqual(['SAOC']);
    const key = linked[0].marks?.[0];
    const def = out.markDefs.find((d) => d._key === key);
    expect(def?._type).toBe(MENTION_MARK);
    expect(def?.href).toBe('https://saoc.co.za/');
  });

  test('leaves a span inside an existing link annotation untouched', () => {
    const input = block([{ _key: LINK_KEY, _type: 'link', href: 'https://example.org' }], [LINK_KEY]);
    const [out] = linkMentionsInBlocks([input], ENTITIES) as Block[];
    expect(out.children).toEqual(input.children);
    expect(out.markDefs.some((d) => d._type === MENTION_MARK)).toBe(false);
  });

  test('leaves a span that already carries a mentionLink untouched (idempotent)', () => {
    const once = linkMentionsInBlocks([block([], [])], ENTITIES);
    const twice = linkMentionsInBlocks(once, ENTITIES) as Block[];
    expect(twice[0].children).toEqual((once as Block[])[0].children);
  });

  test('still links a mention in a span that only has a non-link mark', () => {
    const [out] = linkMentionsInBlocks([block([], ['strong'])], ENTITIES) as Block[];
    expect(out.markDefs.some((d) => d._type === MENTION_MARK)).toBe(true);
  });

  test('does not link the entity named by selfId', () => {
    const [out] = linkMentionsInBlocks([block([], [])], ENTITIES, { selfId: 'saoc' }) as Block[];
    expect(out.markDefs.some((d) => d._type === MENTION_MARK)).toBe(false);
  });
});
