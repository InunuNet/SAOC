import {
  buildVendorSubmission,
  validateVendorSubmissionInput,
  type VendorSubmissionDraft,
} from '@/lib/vendor-submissions';
import {
  decideVendorRegistrationRateLimit,
  type VendorRegistrationAttemptRecord,
} from '@/lib/vendor-registration-rate-limit';
import { emailsDiffer } from '@/lib/vendor-email-mismatch';
import { deliverConfirmationEmailAfterCommit } from '@/lib/confirmation-email';
import type { VendorRegistrationConfirmationInput } from '@/lib/vendor-registration-confirmation';
import type { StandPaymentLinkRecord } from '@/lib/vendor-stand-payment-link';
import {
  parseMarketingAssetRefs,
  type MarketingAssetRefs,
} from '@/lib/vendor-staged-marketing-assets';
import type { VendorSubmission } from '@/types/index';

/**
 * Pure orchestrator for POST /api/vendors/register (mission vendor-registration F5). See
 * contracts/golden/vendor-f5-register-route/README.md for the full decision record, every
 * judgement call, and every defeating mutation this contract's checks guard against.
 *
 * Fully injectable -- no Firebase Admin SDK import, no Resend import, no network -- so every
 * load-bearing property (no parallel validation, commit-before-email with a non-fatal email
 * failure, rate-limit-shields-write, zero authorization meaning, no PII in logs) is proven
 * offline against this function directly, never by source-grep.
 */

/** A freshly minted stand-payment link: the SEC-22 record that is stored and the URL that is mailed. */
export interface IssuedPaymentLink {
  record: StandPaymentLinkRecord;
  paymentUrl: string;
}

/** The document the route creates: the submission plus its link record (null when none minted). */
export type VendorRegistrationDocument = Omit<VendorSubmission, 'id'> & {
  standPaymentLink: StandPaymentLinkRecord | null;
};

export interface VendorRegistrationHandlerDeps {
  now: Date;
  rateLimitKey: string;
  getPriorAttempts(key: string): VendorRegistrationAttemptRecord[];
  recordAttempt(key: string, at: Date): void;
  /** Round 1 F2: the id is allocated first so the payment link can be minted for it and stored
   *  in the same create (route: db.collection(...).doc().id). */
  allocateSubmissionId(): string;
  /** Mints the token and builds the SEC-22 record and URL for this id. Null when the signing
   *  secret is unset. A rejection is treated as null: the submission is never refused for it. */
  issuePaymentLink(submissionId: string): Promise<IssuedPaymentLink | null>;
  /** Round 1 F6: promotes the staged logo and photos to this submission's own folder and returns
   *  the path fields to merge into the one create, plus the promoted paths for cleanup if the
   *  write then fails. Called only with refs that matched the strict ref pattern. */
  attachMarketingAssets(
    submissionId: string,
    refs: MarketingAssetRefs,
  ): Promise<
    | { ok: true; patch: Record<string, string | Date>; promotedPaths: string[] }
    | { ok: false; error: string }
  >;
  /** Best-effort delete of promoted copies when the create fails. Must not throw. */
  discardPromotedAssets(paths: string[]): Promise<void>;
  /** Creates the document under the allocated id (route: ref.create(), never set/add). */
  write(submissionId: string, doc: VendorRegistrationDocument): Promise<void>;
  sendConfirmationEmail(input: Omit<VendorRegistrationConfirmationInput, 'env'>): Promise<void>;
  /** Round 1 F2: the payment-link email, fired right after the confirmation email. */
  sendPaymentLinkEmail(input: {
    businessName: string;
    contactPersonName: string;
    contactEmail: string;
    paymentUrl: string;
    /** Total to pay in rand, or null when it could not be priced. */
    amount: number | null;
  }): Promise<void>;
  /** Prices the stored order for the payment-link email. Optional; a throw or null leaves the
   *  amount out of the email, it never blocks the email. */
  quoteOrderAmount?(submission: Record<string, unknown>): Promise<number | null>;
  /** Flags standPaymentLinkEmailFailedAt on the stored submission (best effort). */
  markPaymentLinkEmailFailed(submissionId: string): Promise<void>;
  /** G1 (vendor-flow-notifications) -- admin notice on full registration submitted. Fired
   *  immediately after sendConfirmationEmail, through the SAME onEmailError callback -- no new
   *  error channel. See contracts/golden/vendor-flow-notifications/README.md. */
  sendAdminNotice(input: {
    businessName: string;
    contactPersonName: string;
    vendorSubmissionId: string;
    /** True when the registration email differs from the application's (security PR 2). */
    emailMismatch: boolean;
  }): Promise<void>;
  /** The email on the approved application, or null when it could not be read. Compared with the
   *  registration email (case-insensitive, trimmed); a difference never holds anything. */
  applicationEmail?: string | null;
  /** Transactional notice to the application's own email on a mismatch. Fired after commit,
   *  through onEmailError; never delayed or counted against the courtesy mail budget. */
  sendEmailMismatchNotice?(input: {
    businessName: string;
    applicationEmail: string;
    registrationEmail: string;
  }): Promise<void>;
  onEmailError(error: unknown): void;
}

export interface VendorRegistrationHandlerResult {
  status: number;
  body:
    | { success: true; id: string; paymentUrl?: string; paymentLinkEmailed?: boolean }
    | { error: string; fieldErrors?: string[] }
    | { error: string; retryAfterMs: number };
}

export async function handleVendorRegistration(
  rawInput: unknown,
  deps: VendorRegistrationHandlerDeps,
): Promise<VendorRegistrationHandlerResult> {
  // 1-3. Rate limit is checked, and the attempt recorded, BEFORE any parsing/validation of
  // rawInput -- a rate-limited caller never reaches validation, Firestore, or email.
  const decision = decideVendorRegistrationRateLimit(
    deps.rateLimitKey,
    deps.now,
    deps.getPriorAttempts(deps.rateLimitKey),
  );
  // Recorded unconditionally, whether or not the decision allows the request, so a caller
  // hammering the endpoint during a block keeps re-extending its own retryAfterMs rather than
  // getting a free re-roll once the first window's attempts age out mid-hammer.
  deps.recordAttempt(deps.rateLimitKey, deps.now);

  if (!decision.allowed) {
    return {
      status: 429,
      body: {
        error: 'Too many vendor registration attempts. Please try again later.',
        retryAfterMs: decision.retryAfterMs ?? VENDOR_REGISTER_DEFAULT_RETRY_AFTER_MS,
      },
    };
  }

  // 3a. Round 1 F6: the staged-asset refs are checked against the strict pattern before anything
  // else touches them; an invalid ref is a 400 and nothing is copied.
  const rawAssets =
    typeof rawInput === 'object' && rawInput !== null
      ? (rawInput as Record<string, unknown>)['marketingAssets']
      : undefined;
  const parsedRefs = parseMarketingAssetRefs(rawAssets);
  if (!parsedRefs.ok) {
    return {
      status: 400,
      body: {
        error: 'Invalid vendor registration submission.',
        fieldErrors: [`marketingAssets ${parsedRefs.error}`],
      },
    };
  }

  // 4. The REAL F4 validator -- never a second, hand-written validation routine.
  const validation = validateVendorSubmissionInput(rawInput);
  if (!validation.valid) {
    return {
      status: 400,
      body: { error: 'Invalid vendor registration submission.', fieldErrors: validation.errors },
    };
  }

  // 5. Safe only because step 4 already proved the shape -- no field is re-validated or
  // transformed a second time here.
  const built = buildVendorSubmission(rawInput as VendorSubmissionDraft, deps.now);

  // 6. Round 1 F2: allocate the id, mint the payment link for it, and store both in ONE create.
  // A missing secret or a throwing mint yields no link (flagged below); it never refuses the
  // submission. The link is recorded before it is emailed, so no emailed link is unrecorded.
  const submissionId = deps.allocateSubmissionId();
  let link: IssuedPaymentLink | null = null;
  try {
    link = await deps.issuePaymentLink(submissionId);
  } catch (error) {
    deps.onEmailError(error);
  }
  // Round 1 F6: promote the staged files under this submission id. A failure refuses the
  // submission before anything is written, so the vendor can retry.
  let assetPatch: Record<string, string | Date> = {};
  let promotedPaths: string[] = [];
  if (Object.keys(parsedRefs.refs).length > 0) {
    const attached = await deps.attachMarketingAssets(submissionId, parsedRefs.refs);
    if (!attached.ok) {
      return {
        status: 400,
        body: {
          error: 'Invalid vendor registration submission.',
          fieldErrors: [`marketingAssets ${attached.error}`],
        },
      };
    }
    assetPatch = attached.patch;
    promotedPaths = attached.promotedPaths;
  }
  const emailMismatch = emailsDiffer(deps.applicationEmail, built.contactEmail);
  const document: VendorRegistrationDocument = {
    ...built,
    ...assetPatch,
    standPaymentLink: link === null ? null : link.record,
    contactEmailMismatch: emailMismatch,
  };

  // On a write failure, return 500 immediately and NEVER send any email.
  try {
    await deps.write(submissionId, document);
  } catch {
    if (promotedPaths.length > 0) await deps.discardPromotedAssets(promotedPaths);
    return { status: 500, body: { error: 'Failed to save vendor registration. Please try again.' } };
  }

  // 7. The REAL, already-shipped deliverConfirmationEmailAfterCommit (F10/F11) -- not a
  // reimplementation of "try/catch and swallow." A rejecting sendConfirmationEmail must never
  // change the eventual response.
  await deliverConfirmationEmailAfterCommit(
    () =>
      deps.sendConfirmationEmail({
        businessName: built.businessName,
        contactPersonName: built.contactPersonName,
        contactEmail: built.contactEmail,
        vendorSubmissionId: submissionId,
      }),
    deps.onEmailError,
  );

  // 7a. Round 1 F2: the payment link. No link, or a link email that was not sent, flags the
  // submission so the admin can see it and use "Get new payment link". Exactly one send, no retry.
  let paymentLinkEmailSent = false;
  if (link !== null) {
    const { paymentUrl } = link;
    await deliverConfirmationEmailAfterCommit(async () => {
      let amount: number | null = null;
      try {
        amount = deps.quoteOrderAmount ? await deps.quoteOrderAmount({ ...built }) : null;
      } catch {
        amount = null;
      }
      await deps.sendPaymentLinkEmail({
        businessName: built.businessName,
        contactPersonName: built.contactPersonName,
        contactEmail: built.contactEmail,
        paymentUrl,
        amount,
      });
      paymentLinkEmailSent = true;
    }, deps.onEmailError);
  }
  if (!paymentLinkEmailSent) {
    await deliverConfirmationEmailAfterCommit(
      () => deps.markPaymentLinkEmailFailed(submissionId),
      deps.onEmailError,
    );
  }

  // 7a2. Security PR 2: a different registration email tells the application's own address.
  const applicationEmail = deps.applicationEmail;
  if (emailMismatch && deps.sendEmailMismatchNotice && typeof applicationEmail === 'string') {
    const notify = deps.sendEmailMismatchNotice;
    await deliverConfirmationEmailAfterCommit(
      () =>
        notify({
          businessName: built.businessName,
          applicationEmail,
          registrationEmail: built.contactEmail,
        }),
      deps.onEmailError,
    );
  }

  // 7b. G1 (vendor-flow-notifications) -- a second, independent admin notice, reusing the
  // SAME injected onEmailError. A rejecting sendAdminNotice must never change the eventual
  // response, same reasoning as step 7.
  await deliverConfirmationEmailAfterCommit(
    () =>
      deps.sendAdminNotice({
        businessName: built.businessName,
        contactPersonName: built.contactPersonName,
        vendorSubmissionId: submissionId,
        emailMismatch,
      }),
    deps.onEmailError,
  );

  // 8. Zero authorization meaning: { success, id } (plus the vendor's own payment link), never the submitted payload
  // echoed back, never a status/roles/admin-flavoured key of any kind.
  // The same link that was stored and emailed (one mint, one email) is also shown to the vendor
  // who just submitted, so they can pay now. It is never minted or sent a second time.
  return {
    status: 201,
    body:
      link === null
        ? { success: true, id: submissionId }
        : {
            success: true,
            id: submissionId,
            paymentUrl: link.paymentUrl,
            // Only whether the send worked, so the page does not claim an email that failed.
            paymentLinkEmailed: paymentLinkEmailSent,
          },
  };
}

/** Fallback only -- decideVendorRegistrationRateLimit always returns a non-null retryAfterMs
 *  when allowed is false, so this branch is defensive, not load-bearing. */
const VENDOR_REGISTER_DEFAULT_RETRY_AFTER_MS = 60 * 60 * 1000;
