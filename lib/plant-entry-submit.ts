import { rateLimitKeyOrUnknown } from './client-ip.ts';
import type { DurableLimitDecision, DurableLimitInput } from './durable-rate-limit.ts';
import type { RateLimitDeps } from './newsletter-rate-limit.ts';
import { scopeAttemptsToRequest, type AttemptStore } from './newsletter-rate-store.ts';
import {
  PLANT_ENTRY_FIELD_MAX_LENGTHS,
  PLANT_ENTRY_MAX_PLANTS,
  PLANT_ENTRY_SOCIETIES,
  isValidSubmissionToken,
  validatePlantEntryInput,
  type PlantEntryDraft,
} from './plant-entry.ts';
import {
  isDeclaredLengthWithinLimit,
  readJsonBodyWithinLimit,
  type JsonBodyResult,
} from './request-guards.ts';
import { VENDOR_APPLY_MAX_ATTEMPTS, VENDOR_APPLY_WINDOW_MS } from './vendor-lockout-limits.ts';
import type { PlantEntryConfirmationInput } from './plant-entry-confirmation.ts';
import type { CommitOutcome } from './plant-entry-store.ts';
import {
  PLANT_ENTRY_CLOSED_ERROR,
  PLANT_ENTRY_ERROR_FIELDS,
  PLANT_ENTRY_ERROR_MALFORMED_JSON,
  PLANT_ENTRY_ERROR_RATE_LIMITED,
  PLANT_ENTRY_ERROR_SUBMIT_FAILED,
  PLANT_ENTRY_ERROR_TOO_LARGE,
} from './plant-entry-messages.ts';

/**
 * POST /api/plant-entries, the public submit route (spec section 2). The same guards in the same
 * order as /api/vendors/apply: body size cap, per-IP rate limit at the vendor apply value,
 * streamed JSON read, honeypot, full validation. Then the closing instant, then one transaction
 * that issues the grower code, then the two emails strictly after the commit.
 *
 * Every collaborator is injected so the route wires the real ones and the tests wire fakes. The
 * browser supplies grower fields only: no code, id, status or time is ever read from the body.
 * Logs carry the entry id only, never a name, phone number or email address.
 */

// The body cap is DERIVED from the validation limits, never typed: it is the byte size of the
// largest payload validation can accept. Every text field is filled to its limit with a character
// that JSON writes as a six-byte \uXXXX escape, the worst case for any character a sender may
// choose (a three-byte UTF-8 character is smaller, and so is a surrogate pair per code unit), and
// the plant list is at its row cap. Compact JSON, as JSON.stringify and the form write it.
const WORST_CASE_CHAR = '\u0001';
const LONGEST_SOCIETY_LENGTH = Math.max(...PLANT_ENTRY_SOCIETIES.map((society) => society.name.length));
const WORST_CASE_TOKEN = '00000000-0000-4000-8000-000000000000';

function worstText(length: number): string {
  return WORST_CASE_CHAR.repeat(length);
}

function worstCaseBodyBytes(): number {
  const limits = PLANT_ENTRY_FIELD_MAX_LENGTHS;
  const plant = {
    plantName: worstText(limits.plantName),
    classNumber: worstText(limits.classNumber),
    nationalShowJudging: false,
    saocJudging: false,
  };
  const body = {
    name: worstText(limits.name),
    surname: worstText(limits.surname),
    societyName: worstText(LONGEST_SOCIETY_LENGTH),
    contactCell: worstText(limits.contactCell),
    email: worstText(limits.email),
    plants: Array.from({ length: PLANT_ENTRY_MAX_PLANTS }, () => plant),
    accepted: { diseaseRemoval: true, lateEntries: true, collection: true, declaration: true },
    submissionToken: WORST_CASE_TOKEN,
    _hp: '',
  };
  return new TextEncoder().encode(JSON.stringify(body)).byteLength;
}

export const PLANT_ENTRY_MAX_BODY_BYTES = worstCaseBodyBytes();
export const PLANT_ENTRY_RATE_LIMIT_MAX_ATTEMPTS = VENDOR_APPLY_MAX_ATTEMPTS;
export const PLANT_ENTRY_RATE_LIMIT_WINDOW_MS = VENDOR_APPLY_WINDOW_MS;
export { PLANT_ENTRY_CLOSED_ERROR };

const HTTP_CREATED = 201;
const HTTP_BAD_REQUEST = 400;
const HTTP_FORBIDDEN = 403;
const HTTP_PAYLOAD_TOO_LARGE = 413;
const HTTP_TOO_MANY_REQUESTS = 429;
const HTTP_SERVER_ERROR = 500;

const ERROR_TOO_LARGE = PLANT_ENTRY_ERROR_TOO_LARGE;
const ERROR_RATE_LIMITED = PLANT_ENTRY_ERROR_RATE_LIMITED;
const ERROR_MALFORMED_JSON = PLANT_ENTRY_ERROR_MALFORMED_JSON;
const ERROR_FIELDS = PLANT_ENTRY_ERROR_FIELDS;
const ERROR_WRITE_FAILED = PLANT_ENTRY_ERROR_SUBMIT_FAILED;

export interface PlantEntrySubmitDeps {
  now(): Date;
  /** The route's shared attempt store; the handler scopes it to each request. */
  attempts: AttemptStore;
  isHoneypotHit(body: unknown): boolean;
  /** Firestore-backed per-IP limiter shared by every server instance (lib/durable-rate-limit.ts). */
  consumeDurableRateLimit(input: DurableLimitInput): Promise<DurableLimitDecision>;
  consumeRateLimit(
    deps: RateLimitDeps,
    key: string,
    maxAttempts: number,
    windowMs: number,
  ): { allowed: true } | { allowed: false; retryAfterSeconds: number };
  isPlantEntryOpen(now: Date): boolean;
  /**
   * One transaction. A token that already issued an entry replays it (`replayed`, nothing written;
   * `sameContent` false when the content differs). Only a NEW token meets `isOpen`: past the
   * closing instant it comes back `closed`.
   */
  commitPlantEntry(
    input: PlantEntryDraft,
    now: Date,
    submissionToken: string,
    isOpen: (now: Date) => boolean,
  ): Promise<CommitOutcome>;
  deliverConfirmationEmailAfterCommit(
    send: () => Promise<void>,
    onError: (error: unknown) => void,
  ): Promise<void>;
  sendConfirmation(input: Omit<PlantEntryConfirmationInput, 'env'>): Promise<void>;
  sendAdminNotice(input: { growerCode: string }): Promise<void>;
  logFailure(message: string, error: unknown): void;
}

const ERROR_TOKEN = 'submissionToken is invalid';

function submissionTokenOf(input: unknown): string | undefined {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return undefined;
  // Narrowed to a non-null, non-array object just above; the value read is checked by the guard.
  const value = (input as Record<string, unknown>).submissionToken;
  return isValidSubmissionToken(value) ? value : undefined;
}

function json(body: Record<string, unknown>, status: number, headers?: HeadersInit): Response {
  return Response.json(body, { status, headers });
}

function bodyFailure(result: Extract<JsonBodyResult, { ok: false }>): Response {
  return result.reason === 'too-large'
    ? json({ error: ERROR_TOO_LARGE }, HTTP_PAYLOAD_TOO_LARGE)
    : json({ error: ERROR_MALFORMED_JSON }, HTTP_BAD_REQUEST);
}

function confirmationInput(draft: PlantEntryDraft, growerCode: string, plantIds: string[]) {
  return {
    name: draft.name.trim(),
    surname: draft.surname.trim(),
    societyName: draft.societyName,
    contactCell: draft.contactCell.trim(),
    email: draft.email.trim(),
    growerCode,
    plants: draft.plants.map((plant, index) => ({
      plantName: plant.plantName.trim(),
      classNumber: plant.classNumber.trim(),
      nationalShowJudging: plant.nationalShowJudging,
      saocJudging: plant.saocJudging,
      plantId: plantIds[index],
    })),
  };
}

async function notifyAfterCommit(
  deps: PlantEntrySubmitDeps,
  draft: PlantEntryDraft,
  committed: { growerCode: string; plantIds: string[] },
): Promise<void> {
  const { growerCode, plantIds } = committed;
  await deps.deliverConfirmationEmailAfterCommit(
    () => deps.sendConfirmation(confirmationInput(draft, growerCode, plantIds)),
    (error) => deps.logFailure(`[plant-entries] confirmation email failed for ${growerCode}`, error),
  );
  await deps.deliverConfirmationEmailAfterCommit(
    () => deps.sendAdminNotice({ growerCode }),
    (error) => deps.logFailure(`[plant-entries] admin notice failed for ${growerCode}`, error),
  );
}

export async function handlePlantEntrySubmit(
  request: Request,
  deps: PlantEntrySubmitDeps,
): Promise<Response> {
  if (!isDeclaredLengthWithinLimit(request.headers.get('content-length'), PLANT_ENTRY_MAX_BODY_BYTES)) {
    return json({ error: ERROR_TOO_LARGE }, HTTP_PAYLOAD_TOO_LARGE);
  }
  const ip = rateLimitKeyOrUnknown(request.headers, 'plant-entry');
  // Durable limit first, same numbers as the in-memory one below, which stays as the fallback
  // when the durable store is unavailable. Both are per IP: 10 an hour, never tightened.
  const durable = await deps.consumeDurableRateLimit({
    scope: 'plant-entry',
    key: ip,
    maxAttempts: PLANT_ENTRY_RATE_LIMIT_MAX_ATTEMPTS,
    windowMs: PLANT_ENTRY_RATE_LIMIT_WINDOW_MS,
  });
  if (durable.state === 'denied') {
    return json({ error: ERROR_RATE_LIMITED }, HTTP_TOO_MANY_REQUESTS, {
      'Retry-After': String(durable.retryAfterSeconds),
    });
  }
  const limit = deps.consumeRateLimit(
    { now: deps.now(), ...scopeAttemptsToRequest(deps.attempts) },
    `plant-entry:${ip}`,
    PLANT_ENTRY_RATE_LIMIT_MAX_ATTEMPTS,
    PLANT_ENTRY_RATE_LIMIT_WINDOW_MS,
  );
  if (!limit.allowed) {
    return json({ error: ERROR_RATE_LIMITED }, HTTP_TOO_MANY_REQUESTS, {
      'Retry-After': String(limit.retryAfterSeconds),
    });
  }

  const parsed = await readJsonBodyWithinLimit(request, PLANT_ENTRY_MAX_BODY_BYTES);
  if (!parsed.ok) return bodyFailure(parsed);
  const rawInput = parsed.value;

  // A bot filled the hidden field: answer as if it worked, store and send nothing.
  if (deps.isHoneypotHit(rawInput)) return json({ success: true }, HTTP_CREATED);

  const validation = validatePlantEntryInput(rawInput);
  const token = submissionTokenOf(rawInput);
  const errors = token === undefined ? [...validation.errors, ERROR_TOKEN] : validation.errors;
  if (errors.length > 0 || token === undefined) {
    return json({ error: ERROR_FIELDS, fieldErrors: errors }, HTTP_BAD_REQUEST);
  }

  // One reading of the clock decides both the closing check and the stored submission time. The
  // closing instant is applied inside commitPlantEntry and only to a token with no record, so a
  // retry of an entry committed before the close still gets its code. There is deliberately no
  // pre-check here: it could not tell a replay from a new entry without reading the record.
  const now = deps.now();

  // validatePlantEntryInput accepted this exact value, so it has the PlantEntryDraft shape.
  const draft = rawInput as PlantEntryDraft;
  let committed: CommitOutcome;
  try {
    // One token, one entry, one content. A repeat of a token that already issued an entry (a retry
    // after a lost response, or a double submit) gets that entry's code and ids back only when it
    // carries the same content. The token is used for nothing else and never logged.
    committed = await deps.commitPlantEntry(draft, now, token, deps.isPlantEntryOpen);
  } catch (error) {
    deps.logFailure('[plant-entries] failed to save plant entry', error);
    return json({ error: ERROR_WRITE_FAILED }, HTTP_SERVER_ERROR);
  }
  if (committed.closed) return json({ error: PLANT_ENTRY_CLOSED_ERROR }, HTTP_FORBIDDEN);
  // T2: a token is bound to one content. The form locks its fields while an attempt is unanswered
  // (T1), so an honest client can never reach this branch; a crafted one gets the generic failure
  // with no code or id, and nothing is written or sent.
  if (!committed.sameContent) {
    deps.logFailure('[plant-entries] submission token reused with different content', new Error('token content mismatch'));
    return json({ error: ERROR_WRITE_FAILED }, HTTP_SERVER_ERROR);
  }

  // Emails go once per entry, not once per attempt.
  if (!committed.replayed) await notifyAfterCommit(deps, draft, committed);
  // Rule: nothing the client submitted is copied into an error, a response body or a log line.
  // The only values derived from a submission that leave the server are the issued grower code
  // (initials + number + society code) and plant ids, which the grower must be shown and emailed
  // (spec.md section 1 item 3 and section 2, grower code format, Lee-Ann note 4). Built from
  // `committed` only, never from the body.
  return json(
    { success: true, growerCode: committed.growerCode, plantIds: committed.plantIds },
    HTTP_CREATED,
  );
}
