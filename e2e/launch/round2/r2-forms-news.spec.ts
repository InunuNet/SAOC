// Round 2 section F3, token and state tier. Uses only this run's own plus-tagged subscribers,
// reads their state through r2-forms-token.mts (read-only Admin SDK), and sends no email.
import { expect, request } from '@playwright/test';

import { registerCases } from './r2-common';
import {
  ensureResultsFile,
  newsletterEmail,
  postJson,
  postRaw,
  readSubscriberState,
  readSubscriberToken,
  type JsonReply,
  type Site,
} from './r2-forms';

ensureResultsFile();

type Api = Awaited<ReturnType<typeof request.newContext>>;
const OK = 200;
const BAD = 400;
const FORM_TYPE = 'application/x-www-form-urlencoded';
const ONE_CLICK = 'List-Unsubscribe=One-Click';

async function withApi<T>(run: (ctx: Api) => Promise<T>): Promise<T> {
  const ctx = await request.newContext();
  try {
    return await run(ctx);
  } finally {
    await ctx.dispose();
  }
}

async function subscribe(ctx: Api, email: string, group: string, topics?: string[], site: Site = 'saoc'): Promise<JsonReply> {
  const source = site === 'nos' ? 'nos-footer' : 'saoc-footer';
  return postJson(ctx, site, '/api/newsletter/subscribe', { email, source, ...(topics ? { topics } : {}) }, group);
}

const CASES: Array<{ id: string; title: string }> = [
  { id: 'F3-TOK-10', title: 'subscribe twice: identical 200 for new and existing, state unchanged' },
  { id: 'F3-TOK-11', title: 'preferences: narrowing to one topic keeps only that topic' },
  { id: 'F3-TOK-12', title: 'preferences: unknown topic value refused' },
  { id: 'F3-TOK-13', title: 'unsubscribe by token: unsubscribes, repeat is idempotent' },
  { id: 'F3-TOK-14', title: 'preferences on an unsubscribed address reports unsubscribed' },
  { id: 'F3-TOK-15', title: 'one-click with a real token unsubscribes and answers 200' },
  { id: 'F3-TOK-16', title: 'anyone can re-subscribe an unsubscribed address (OBSERVATION single opt-in)' },
  { id: 'F3-TOK-17', title: 'unsubscribe-email by a stranger removes the topic (OBSERVATION no ownership proof)' },
  { id: 'F3-TOK-18', title: 'email case and whitespace normalise to the same subscriber' },
  { id: 'F3-TOK-19', title: 'subscribe and unsubscribe-email share one 5-attempt bucket' },
];

registerCases('forms', CASES.map((c) => ({ ...c, input: c.id })), async (id) =>
  withApi(async (ctx) => {
    const group = `f3-${id}`;
    const email = newsletterEmail('saoc', id.toLowerCase().replace('f3-', ''));
    const both = ['nos', 'saoc'];

    if (id === 'F3-TOK-10') {
      const first = await subscribe(ctx, email, group, both);
      const second = await subscribe(ctx, email, group, both);
      expect(first.status).toBe(OK);
      expect(second.status).toBe(OK);
      expect(second.body).toEqual(first.body);
      expect((await readSubscriberState(email)).topics.sort()).toEqual(both);
      return 'identical replies';
    }

    if (id === 'F3-TOK-18') {
      const upper = email.toUpperCase().replace('E2E', 'e2e');
      const a = await subscribe(ctx, `  ${upper}  `, group, ['saoc']);
      expect(a.status, JSON.stringify(a.body)).toBe(OK);
      const state = await readSubscriberState(email);
      expect(state.status).toBe('subscribed');
      return 'normalised';
    }

    if (id === 'F3-TOK-19') {
      for (let i = 0; i < 4; i += 1) expect((await subscribe(ctx, 'nope', group)).status).toBe(BAD);
      const unsub = await postJson(ctx, 'saoc', '/api/newsletter/unsubscribe-email', { email: 'nope' }, group);
      expect(unsub.status).toBe(BAD);
      const sixth = await postJson(ctx, 'saoc', '/api/newsletter/unsubscribe-email', { email: 'nope' }, group);
      expect(sixth.status).toBe(429);
      return 'shared bucket';
    }

    expect((await subscribe(ctx, email, group, both)).status).toBe(OK);
    const token = await readSubscriberToken(email);

    if (id === 'F3-TOK-11') {
      const reply = await postJson(ctx, 'saoc', '/api/newsletter/preferences', { token, topics: ['saoc'] }, group);
      expect(reply.status, JSON.stringify(reply.body)).toBe(OK);
      expect(reply.body.topics).toEqual(['saoc']);
      expect((await readSubscriberState(email)).topics).toEqual(['saoc']);
    } else if (id === 'F3-TOK-12') {
      const reply = await postJson(ctx, 'saoc', '/api/newsletter/preferences', { token, topics: ['saoc', 'bogus'] }, group);
      expect(reply.status).toBe(BAD);
      expect((await readSubscriberState(email)).topics.sort()).toEqual(both);
    } else if (id === 'F3-TOK-13') {
      const first = await postJson(ctx, 'saoc', '/api/newsletter/unsubscribe', { token }, group);
      expect(first.status).toBe(OK);
      expect((await readSubscriberState(email)).status).toBe('unsubscribed');
      const again = await postJson(ctx, 'saoc', '/api/newsletter/unsubscribe', { token }, group);
      expect(again.status).toBe(OK);
    } else if (id === 'F3-TOK-14') {
      await postJson(ctx, 'saoc', '/api/newsletter/unsubscribe', { token }, group);
      const reply = await postJson(ctx, 'saoc', '/api/newsletter/preferences', { token, topics: ['saoc'] }, group);
      expect(reply.status).toBe(OK);
      expect(reply.body.status).toBe('unsubscribed');
      expect(reply.body.topics).toEqual([]);
    } else if (id === 'F3-TOK-15') {
      const reply = await postRaw(ctx, 'saoc', `/api/newsletter/unsubscribe?token=${token}`, ONE_CLICK, FORM_TYPE, group);
      expect(reply.status).toBe(OK);
      expect((await readSubscriberState(email)).status).toBe('unsubscribed');
    } else if (id === 'F3-TOK-16') {
      await postJson(ctx, 'saoc', '/api/newsletter/unsubscribe', { token }, group);
      const again = await subscribe(ctx, email, group, ['saoc']);
      expect(again.status).toBe(OK);
      const state = await readSubscriberState(email);
      // OBSERVATION: a stranger who knows only the address can re-subscribe it after an unsubscribe.
      return `after anonymous re-subscribe: ${state.status} ${state.topics.join(',')}`;
    } else if (id === 'F3-TOK-17') {
      const reply = await postJson(ctx, 'nos', '/api/newsletter/unsubscribe-email', { email }, group);
      expect(reply.status).toBe(OK);
      const state = await readSubscriberState(email);
      expect(state.topics).toEqual(['saoc']);
      // OBSERVATION: any visitor can remove any address from a list by typing it, no proof of ownership.
      return 'nos topic removed by anonymous request; saoc topic kept';
    }
    return '';
  }),
);
