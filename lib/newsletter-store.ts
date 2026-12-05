import { getFirestore, Timestamp, type DocumentData, type Transaction } from 'firebase-admin/firestore';

import { envOfFormRecord, formRecordVisibleIn, type DeployEnv } from '@/lib/deploy-env';
import { initAdmin } from '@/lib/firebase-admin';
import {
  legacyBetaSubscriberId,
  NEWSLETTER_REMOVAL_VIAS,
  NEWSLETTER_TOPICS,
  subscriberTopics,
  type NewsletterRemovalVia,
  type NewsletterSource,
  type NewsletterSubscriberDoc,
  type NewsletterTopic,
} from '@/lib/newsletter';
import {
  applyRestore,
  applyTopicAdd,
  applyTopicRemoval,
  type RemovalAudit,
  type TopicDocInput,
  type TopicPatch,
} from '@/lib/newsletter-preferences';
import type { NewsletterSubscriber } from '@/types/index';

/**
 * Firestore adapter for `newsletterSubscribers` (Admin SDK only; no client rules). The
 * handlers in lib/newsletter-handler.ts never touch Firestore directly. Every change to a
 * subscriber's topics or status goes through the three transactional writers below
 * (removeSubscriberTopics, addSubscriberTopics, restoreSubscriber), which apply the pure patches
 * from lib/newsletter-preferences.ts. Nothing here ever deletes a document: the record is kept
 * for POPIA.
 */

export const NEWSLETTER_SUBSCRIBERS_COLLECTION = 'newsletterSubscribers';

function toDate(value: unknown): Date | null {
  if (value instanceof Timestamp) return value.toDate();
  return value instanceof Date ? value : null;
}

function sourceOf(data: DocumentData): NewsletterSource {
  return data['source'] === 'nos-footer' ? 'nos-footer' : 'saoc-footer';
}

function topicList(value: unknown): NewsletterTopic[] {
  return Array.isArray(value) ? NEWSLETTER_TOPICS.filter((topic) => value.includes(topic)) : [];
}

function viaOf(value: unknown): NewsletterRemovalVia | null {
  return NEWSLETTER_REMOVAL_VIAS.find((via) => via === value) ?? null;
}

function removalsOf(value: unknown): NewsletterSubscriber['topicRemovals'] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry): NewsletterSubscriber['topicRemovals'] => {
    const record: DocumentData = typeof entry === 'object' && entry !== null ? entry : {};
    const via = viaOf(record['via']);
    const topic = NEWSLETTER_TOPICS.find((candidate) => candidate === record['topic']);
    if (!topic || !via) return [];
    return [{
      topic,
      removedAt: toDate(record['removedAt']),
      via,
      by: typeof record['by'] === 'string' ? record['by'] : null,
    }];
  });
}

/** A legacy unsubscribed document (no `restoreTopics`) restores the topics it still carries. */
function restoreTopicsOf(data: DocumentData): NewsletterTopic[] {
  if (Array.isArray(data['restoreTopics'])) return topicList(data['restoreTopics']);
  if (data['status'] !== 'unsubscribed') return [];
  return subscriberTopics(data['topics'], sourceOf(data));
}

function toSubscriber(id: string, data: DocumentData): NewsletterSubscriber {
  const status = data['status'] === 'unsubscribed' ? 'unsubscribed' : 'subscribed';
  return {
    id,
    email: String(data['email'] ?? ''),
    status,
    source: sourceOf(data),
    topics: status === 'unsubscribed' ? [] : subscriberTopics(data['topics'], sourceOf(data)),
    topicRemovals: removalsOf(data['topicRemovals']),
    restoreTopics: restoreTopicsOf(data),
    subscribedAt: toDate(data['subscribedAt']),
    unsubscribedAt: toDate(data['unsubscribedAt']),
    unsubscribedVia: viaOf(data['unsubscribedVia']),
    unsubscribedBy: typeof data['unsubscribedBy'] === 'string' ? data['unsubscribedBy'] : null,
    unsubscribeToken: String(data['unsubscribeToken'] ?? ''),
  };
}

function collection() {
  return getFirestore(initAdmin()).collection(NEWSLETTER_SUBSCRIBERS_COLLECTION);
}

export function toSubscriberDoc(data: DocumentData): NewsletterSubscriberDoc | null {
  const subscriber = toSubscriber('', data);
  if (subscriber.subscribedAt === null) return null;
  return {
    email: subscriber.email,
    status: subscriber.status,
    source: subscriber.source,
    topics: subscriber.topics,
    topicRemovals: subscriber.topicRemovals.flatMap((entry) =>
      entry.removedAt ? [{ ...entry, removedAt: entry.removedAt }] : []),
    restoreTopics: subscriber.restoreTopics,
    subscribedAt: subscriber.subscribedAt,
    unsubscribedAt: subscriber.unsubscribedAt,
    unsubscribedVia: subscriber.unsubscribedVia,
    unsubscribedBy: subscriber.unsubscribedBy,
    unsubscribeToken: subscriber.unsubscribeToken,
  };
}

export function subscriberRef(id: string) {
  return collection().doc(id);
}

/**
 * A transaction plus the documents it has read or staged this attempt. Firestore forbids a read
 * after a write inside one transaction, so a request that changes the same address twice (add a
 * topic, then remove another) reads it once and layers each patch over that read. Build a fresh
 * one at the top of every transaction callback: a retry re-runs the callback and must re-read.
 */
export interface NewsletterTx {
  tx: Transaction;
  docs: Map<string, DocumentData | null>;
}

export function newsletterTx(tx: Transaction): NewsletterTx {
  return { tx, docs: new Map() };
}

/** Reads a subscriber once per transaction, whatever environment its stamp names. */
async function rawDoc(ntx: NewsletterTx, id: string): Promise<DocumentData | null> {
  if (!ntx.docs.has(id)) {
    const snapshot = await ntx.tx.get(subscriberRef(id));
    ntx.docs.set(id, snapshot.exists ? (snapshot.data() ?? {}) : null);
  }
  return ntx.docs.get(id) ?? null;
}

export interface ResolvedSubscriber {
  /** The document this address's record lives at (or would be created at). */
  id: string;
  /** The record, or null when the address has none in this environment. */
  data: DocumentData | null;
  /** A record sits at the id but carries a stamp this environment may not touch. */
  blocked: boolean;
}

/**
 * The ONE place that answers "which record is this address's, in this environment". Every
 * operation (subscribe, preferences, unsubscribe by email, admin unsubscribe) goes through it
 * inside the transaction where it writes, so an address has one record per environment.
 * Live: its own `live-` id only, never a bare id. Beta and local: the legacy bare-hash record
 * when one exists (an older build's, updated in place), otherwise the `beta-` id.
 */
export async function resolveSubscriber(
  ntx: NewsletterTx,
  id: string,
  env: DeployEnv,
): Promise<ResolvedSubscriber> {
  if (env === 'unknown') return { id, data: null, blocked: true };
  if (env !== 'live') {
    const legacyId = legacyBetaSubscriberId(id);
    if (legacyId !== null) {
      const legacy = await rawDoc(ntx, legacyId);
      if (legacy !== null && formRecordVisibleIn(env, legacy['deployEnv'])) {
        return { id: legacyId, data: legacy, blocked: false };
      }
    }
  }
  const own = await rawDoc(ntx, id);
  if (own === null) return { id, data: null, blocked: false };
  if (formRecordVisibleIn(env, own['deployEnv'])) return { id, data: own, blocked: false };
  return { id, data: null, blocked: true };
}

function stagePatch(ntx: NewsletterTx, id: string, current: DocumentData, patch: TopicPatch): void {
  ntx.tx.update(subscriberRef(id), { ...patch });
  ntx.docs.set(id, { ...current, ...patch });
}

function toTopicDoc(data: DocumentData): TopicDocInput {
  const subscriber = toSubscriber('', data);
  return {
    status: subscriber.status,
    source: subscriber.source,
    // A legacy active document keeps its absent `topics` so the pure rules derive from source.
    topics: Array.isArray(data['topics']) ? subscriber.topics : undefined,
    topicRemovals: subscriber.topicRemovals,
    restoreTopics: subscriber.restoreTopics,
  };
}

export interface TokenLookup {
  id: string;
  /** The environment of the record the token was issued for, whatever host the link is opened on. */
  env: 'live' | 'beta';
  email: string;
  status: 'subscribed' | 'unsubscribed';
  topics: NewsletterTopic[];
  restoreTopics: NewsletterTopic[];
  previousTopics: NewsletterTopic[];
}

function toTokenLookup(id: string, data: DocumentData): TokenLookup {
  const subscriber = toSubscriber(id, data);
  return {
    id,
    env: envOfFormRecord(data['deployEnv']),
    email: subscriber.email,
    status: subscriber.status,
    topics: subscriber.topics,
    restoreTopics: subscriber.restoreTopics,
    previousTopics: NEWSLETTER_TOPICS.filter((topic) =>
      subscriber.topicRemovals.some((entry) => entry.topic === topic)),
  };
}

/**
 * Pass the surrounding transaction so the lookup and the later update are one atomic unit. The
 * lookup is environment-blind: a bearer link finds the record it was issued for on whichever
 * host it is opened, and the caller acts on that record only, with the record's own `env`.
 */
export async function findSubscriberByToken(
  token: string,
  ntx: NewsletterTx | undefined,
): Promise<TokenLookup | null> {
  const query = collection().where('unsubscribeToken', '==', token).limit(1);
  const snapshot = ntx ? await ntx.tx.get(query) : await query.get();
  const doc = snapshot.docs[0];
  if (!doc) return null;
  const data = doc.data();
  ntx?.docs.set(doc.id, data);
  return toTokenLookup(doc.id, data);
}

export async function findSubscriberById(
  id: string,
  ntx: NewsletterTx,
  env: DeployEnv,
): Promise<{ status: 'subscribed' | 'unsubscribed'; topics: NewsletterTopic[] } | null> {
  // A subscriber the admin list would not show in this environment is not found.
  const resolved = await resolveSubscriber(ntx, id, env);
  if (resolved.data === null) return null;
  const subscriber = toSubscriber(resolved.id, resolved.data);
  return { status: subscriber.status, topics: subscriber.topics };
}

/**
 * Every copy of an address this environment may touch, read before any write. Beta and local can
 * hold a legacy bare record AND a `beta-` one for one address (defensive: real data should not);
 * an address operation must reach both so no mailable copy is left. Live has its own id only.
 */
async function copiesOf(
  ntx: NewsletterTx,
  id: string,
  env: DeployEnv,
): Promise<Array<{ id: string; data: DocumentData }>> {
  if (env === 'unknown') return [];
  const candidates = [id];
  const legacyId = env === 'live' ? null : legacyBetaSubscriberId(id);
  if (legacyId !== null) candidates.unshift(legacyId);
  const copies: Array<{ id: string; data: DocumentData }> = [];
  for (const candidate of candidates) {
    const data = await rawDoc(ntx, candidate);
    if (data !== null && formRecordVisibleIn(env, data['deployEnv'])) copies.push({ id: candidate, data });
  }
  return copies;
}

/**
 * The one writer of `topicRemovals` and of `status: 'unsubscribed'` for an operation that starts
 * from an ADDRESS (unsubscribe by email form, admin control). Reads every copy of the address in
 * this environment inside the transaction, then updates each, or writes nothing when none holds
 * the topics (an absent document is a no-op too).
 */
export async function removeSubscriberTopics(
  id: string,
  remove: readonly NewsletterTopic[] | 'all',
  audit: RemovalAudit,
  ntx: NewsletterTx,
  env: DeployEnv,
): Promise<void> {
  const copies = await copiesOf(ntx, id, env);
  for (const copy of copies) {
    const patch = applyTopicRemoval(toTopicDoc(copy.data), remove, audit);
    if (patch) stagePatch(ntx, copy.id, copy.data, patch);
  }
}

/**
 * Token operations (one-click unsubscribe, preferences by link) act on the record the token was
 * issued for: read by its own document id and written there, never through the address resolver.
 */
async function ownRecord(ntx: NewsletterTx, recordId: string): Promise<DocumentData | null> {
  return rawDoc(ntx, recordId);
}

export async function removeRecordTopics(
  recordId: string,
  remove: readonly NewsletterTopic[] | 'all',
  audit: RemovalAudit,
  ntx: NewsletterTx,
): Promise<void> {
  const data = await ownRecord(ntx, recordId);
  if (data === null) return;
  const patch = applyTopicRemoval(toTopicDoc(data), remove, audit);
  if (patch) stagePatch(ntx, recordId, data, patch);
}

/** Puts back topics the record held before; never creates a subscription out of nothing. */
export async function addRecordTopics(
  recordId: string,
  add: readonly NewsletterTopic[],
  ntx: NewsletterTx,
): Promise<void> {
  const data = await ownRecord(ntx, recordId);
  if (data === null) return;
  const patch = applyTopicAdd(toTopicDoc(data), add);
  if (patch) stagePatch(ntx, recordId, data, patch);
}

/** "Subscribe again" on the record the token was issued for. */
export async function restoreRecord(recordId: string, ntx: NewsletterTx): Promise<void> {
  const data = await ownRecord(ntx, recordId);
  if (data === null) return;
  const patch = applyRestore(toTopicDoc(data));
  if (patch) stagePatch(ntx, recordId, data, patch);
}

/**
 * One environment's subscribers, never a mix, one per address. On beta and local a legacy bare
 * record and a `beta-` one of the same address count once: the subscribed copy wins (a still
 * subscribed copy is never hidden behind an unsubscribed one), the legacy record on a tie.
 */
export async function listAllSubscribers(env: DeployEnv): Promise<NewsletterSubscriber[]> {
  const snapshot = await collection().get();
  const byAddress = new Map<string, NewsletterSubscriber>();
  for (const doc of snapshot.docs) {
    if (!formRecordVisibleIn(env, doc.data()['deployEnv'])) continue;
    const row = toSubscriber(doc.id, doc.data());
    const address = legacyBetaSubscriberId(doc.id) ?? doc.id;
    const held = byAddress.get(address);
    byAddress.set(address, held === undefined ? row : preferredCopy(held, row, address));
  }
  return [...byAddress.values()];
}

/** Of two copies of one address: the subscribed one, the legacy bare record on a tie. */
function preferredCopy(
  a: NewsletterSubscriber,
  b: NewsletterSubscriber,
  address: string,
): NewsletterSubscriber {
  if (a.status !== b.status) return a.status === 'subscribed' ? a : b;
  return a.id === address ? a : b;
}

/** The subscribed count the dashboard shows beta and local: exactly the rows the list shows. */
export async function countSubscribedSubscribers(env: DeployEnv): Promise<number> {
  const subscribers = await listAllSubscribers(env);
  return subscribers.filter((subscriber) => subscriber.status === 'subscribed').length;
}
