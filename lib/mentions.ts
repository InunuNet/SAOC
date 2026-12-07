// =============================================================
// lib/mentions.ts
// The one mention linker behind Brad's rulings "every mention of SAOC in NOS copy links to the SAOC
// site" (19 Nov 2026) and "YES, every mention" of a society, partner or sponsor (Dec 2026). Pure:
// callers inject the entity table (lib/mention-entities.ts builds it), so a check can run it with
// fixture data. Plain strings are split into segments; Sanity portable text gets each mention moved
// into its own span carrying a `mentionLink` mark whose markDef holds the href.
// =============================================================

export const MENTION_MARK = 'mentionLink';

/** Marks that already make a span a link: a mention inside one would nest anchors. */
export const LINK_MARK_TYPES: ReadonlySet<string> = new Set(['link', 'saocLink', MENTION_MARK]);

export type MentionKind = 'saoc' | 'partner' | 'society' | 'sponsor';

export interface MentionEntity {
  id: string;
  kind: MentionKind;
  /** Every spelling that counts as a mention, matched case-sensitively as whole words. */
  names: readonly string[];
  href: string;
}

export interface MentionSegment {
  text: string;
  entityId: string | null;
  href: string | null;
}

export interface MentionOptions {
  /** The entity whose own page this is: its mentions stay plain text (no self-link). */
  selfId?: string | null;
}

const MIN_NAME_LENGTH = 3;
const SPACE_RUN = /[\s ]+/g;

function normalise(name: string): string {
  return name.replace(SPACE_RUN, ' ').trim();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// A space in a name matches any run of whitespace or no-break spaces, so wrapped copy still matches.
function namePattern(name: string): string {
  return name.split(' ').map(escapeRegExp).join('[\\s\\u00A0]+');
}

interface Matcher {
  pattern: RegExp;
  byName: Map<string, MentionEntity>;
}

const matcherCache = new WeakMap<readonly MentionEntity[], Matcher | null>();

function matcherFor(entities: readonly MentionEntity[]): Matcher | null {
  const cached = matcherCache.get(entities);
  if (cached !== undefined) return cached;
  const byName = new Map<string, MentionEntity>();
  for (const entity of entities) {
    for (const raw of entity.names) {
      const name = normalise(raw);
      if (name.length < MIN_NAME_LENGTH || byName.has(name)) continue;
      byName.set(name, entity);
    }
  }
  let matcher: Matcher | null = null;
  if (byName.size > 0) {
    // Longest first, so "Wild Orchids of Southern Africa (WOSA)" wins over "WOSA" at the same place.
    const names = [...byName.keys()].sort((a, b) => b.length - a.length);
    const pattern = new RegExp(
      `(?<![\\p{L}\\p{N}_])(?:${names.map(namePattern).join('|')})(?![\\p{L}\\p{N}_])`,
      'gu',
    );
    matcher = { pattern, byName };
  }
  matcherCache.set(entities, matcher);
  return matcher;
}

/** Splits `text` into plain and mention segments, in order; joined, the texts equal `text`. */
export function splitMentions(
  text: string,
  entities: readonly MentionEntity[],
  options: MentionOptions = {},
): MentionSegment[] {
  if (text === '') return [];
  const matcher = matcherFor(entities);
  if (!matcher) return [{ text, entityId: null, href: null }];
  const segments: MentionSegment[] = [];
  let plain = '';
  let cursor = 0;
  for (const match of text.matchAll(matcher.pattern)) {
    const start = match.index ?? 0;
    const entity = matcher.byName.get(normalise(match[0]));
    plain += text.slice(cursor, start);
    cursor = start + match[0].length;
    if (!entity || entity.id === options.selfId) {
      plain += match[0];
      continue;
    }
    if (plain !== '') segments.push({ text: plain, entityId: null, href: null });
    plain = '';
    segments.push({ text: match[0], entityId: entity.id, href: entity.href });
  }
  plain += text.slice(cursor);
  if (plain !== '') segments.push({ text: plain, entityId: null, href: null });
  return segments;
}

interface SpanLike {
  _type: 'span';
  text: string;
  marks?: string[];
}

interface MarkDefLike {
  _key: string;
  _type: string;
  href?: string;
  entity?: string;
}

interface BlockLike {
  _type: string;
  _key?: string;
  children?: unknown[];
  markDefs?: MarkDefLike[];
}

function isSpan(child: unknown): child is SpanLike {
  if (typeof child !== 'object' || child === null) return false;
  const candidate = child as { _type?: unknown; text?: unknown }; // narrowed by the checks below
  return candidate._type === 'span' && typeof candidate.text === 'string';
}

function hasLinkMark(span: SpanLike, markDefs: readonly MarkDefLike[]): boolean {
  return (span.marks ?? []).some((mark) =>
    markDefs.some((def) => def._key === mark && LINK_MARK_TYPES.has(def._type)),
  );
}

/**
 * Returns the blocks with every mention in a span moved into its own span carrying a `mentionLink`
 * mark. Blocks without a mention, and spans already inside a link, are returned untouched.
 */
export function linkMentionsInBlocks<T extends { _type: string }>(
  blocks: readonly T[],
  entities: readonly MentionEntity[],
  options: MentionOptions = {},
): T[] {
  return blocks.map((original) => {
    const block = original as unknown as BlockLike; // portable text blocks are open-shaped Sanity data
    if (block._type !== 'block' || !Array.isArray(block.children)) return original;
    const sourceDefs = block.markDefs ?? [];
    const markDefs = [...sourceDefs];
    const children: unknown[] = [];
    let changed = false;
    block.children.forEach((child, childIndex) => {
      if (!isSpan(child) || hasLinkMark(child, sourceDefs)) {
        children.push(child);
        return;
      }
      const segments = splitMentions(child.text, entities, options);
      if (!segments.some((segment) => segment.href !== null)) {
        children.push(child);
        return;
      }
      changed = true;
      segments.forEach((segment, segmentIndex) => {
        const key = `${block._key ?? 'b'}-m-${childIndex}-${segmentIndex}`;
        if (segment.href !== null && segment.entityId !== null) {
          markDefs.push({ _key: key, _type: MENTION_MARK, href: segment.href, entity: segment.entityId });
        }
        children.push({
          ...child,
          _key: key,
          text: segment.text,
          marks: segment.href !== null ? [...(child.marks ?? []), key] : child.marks,
        });
      });
    });
    if (!changed) return original;
    return { ...block, markDefs, children } as unknown as T; // same shape, mentions split into marked spans
  });
}
