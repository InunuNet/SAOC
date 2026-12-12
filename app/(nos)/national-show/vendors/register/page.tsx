import { buildVendorRegisterPrefill, type VendorRegisterPrefill } from '@/lib/vendor-register-prefill';
import { getSecret } from '@/lib/secrets';
import type { Metadata } from 'next';
import { cookies, headers } from 'next/headers';
import { getFirestore } from 'firebase-admin/firestore';

import { initAdmin } from '@/lib/firebase-admin';
import { NosHero } from '@/components/nos/NosHero';
import { NosSection } from '@/components/nos/NosSection';
import { VendorRegisterForm, VendorRegistrationCodeEntryForm } from '@/components/vendors';
import { VENDOR_APPLICATIONS_COLLECTION } from '@/lib/vendor-applications';
import { mapStoredSubmissionToFormState } from '@/lib/vendor-register-edit-prefill';
import { isRegistrationClosedForCreate } from '@/lib/vendor-code-reissue';
import { hostContextOfHeaders } from '@/lib/request-deploy-env';
import {
  boundEditSubmissionId,
  isBoundSubmissionUsable,
  isEditWindowOpen,
} from '@/lib/vendor-registration-edit';
import { VENDOR_SUBMISSIONS_COLLECTION } from '@/lib/vendor-submissions';
import type { VendorRegisterFormState } from '@/lib/vendor-register-form-payload';
import { verifyVendorRegistrationToken } from '@/lib/vendor-registration-token';
import { VENDOR_REGISTRATION_SESSION_COOKIE_NAME } from '@/lib/vendor-registration-code-verify-handler';
import { resolveVendorStandPriceQuotes } from '@/lib/vendor-stand-price-quotes-now';
import { vendorRegisterDraftKey } from '@/lib/vendor-register-draft-key';
import { vendorRegisterFormBinding } from '@/lib/vendor-register-form-binding';
import {
  VENDOR_REGISTER_PATH,
  VENDOR_REGISTER_SWITCH_PARAM,
  vendorRegisterView,
} from '@/lib/vendor-register-gate';
import { buildPageMetadata } from '@/lib/seo';
import { nosOgImage } from '@/app/(nos)/national-show/og-image';

/**
 * F23 (vendor-gated-registration-flow, M4) -- REWRITTEN from the M1/F7 `?token=` gate. The
 * full registration form is still deliberately NOT linked from any public nav/page (F8), and
 * still reachable only through the vendor-gated flow -- but the gate itself is now the
 * internal, HttpOnly-cookie-delivered session artifact minted by
 * POST /api/vendors/register/verify-code, not a public-facing search-param token. See
 * contracts/golden/vendor-gated-registration-flow-m4/README.md's "Migration" for why this is a
 * page-level swap of what gets checked, not a rewrite of F3's HMAC module (repointed, not
 * rewritten) or F7's already-proven single-use claim (reused as-is by
 * app/api/vendors/register/route.ts).
 *
 * Server component: reads the session cookie, verifies it (F3's verifyVendorRegistrationToken),
 * THEN looks up the linked VendorApplication and checks status === 'approved' and
 * registrationTokenConsumedAt is unset -- renders VendorRegisterForm ONLY on that exact success
 * path. Every other outcome -- no cookie, malformed, bad signature, expired, application not
 * found, wrong status, already consumed -- renders the two-field code-entry form instead. Fails
 * closed: the default branch is the gate, not access.
 *
 * `?name=&code=` search params (carried by the approval email's convenience link) fill the
 * code-entry form's two inputs and the form submits them once on load -- through the same
 * rate-limited verify-code endpoint a typed code uses; the link is never itself a bypass, and
 * a failed check leaves the form and its error on screen.
 */
// noIndex: this route is reachable only behind the gate described above, so it is not public
// content and has nothing to rank for. It is also excluded from the sitemap, and carries no
// Event or Offer markup — Google excludes invitation-gated events from the event experience
// (M6/B8c).
export const metadata: Metadata = buildPageMetadata({
  title: 'Vendor registration',
  image: nosOgImage('Vendor registration — National Orchid Show'),
  description: 'Register your business as a vendor at the 2027 National Orchid Show.',
  path: '/national-show/vendors/register',
  noIndex: true,
});

// This page reads a cookie and calls Firestore at request time -- must never be prerendered at
// build time (FIREBASE_ADMIN_* secrets are runtime-only), mirroring app/admin/vendors/page.tsx's
// own `dynamic = 'force-dynamic'` rationale.
export const dynamic = 'force-dynamic';

interface VendorRegisterPageProps {
  searchParams: Promise<{
    name?: string | string[];
    code?: string | string[];
    switch?: string | string[];
  }>;
}

export default async function VendorRegisterPage({ searchParams }: VendorRegisterPageProps) {
  const resolvedSearchParams = await searchParams;
  const initialBusinessName =
    typeof resolvedSearchParams.name === 'string' ? resolvedSearchParams.name : '';
  const initialCodeId =
    typeof resolvedSearchParams.code === 'string' ? resolvedSearchParams.code : '';

  const session = await readVendorRegistrationSession();
  // A link or a switch request is a code check for a business that may not be the one this
  // browser's live session belongs to: the check runs first and replaces the session. The form
  // only ever shows for the session's own application.
  const view = vendorRegisterView({
    sessionUsable: session.usable,
    businessNameParam: initialBusinessName,
    codeParam: initialCodeId,
    switchRequested: resolvedSearchParams[VENDOR_REGISTER_SWITCH_PARAM] !== undefined,
  });
  // Known limitation (by design): these prices are a preview computed once per server render.
  // A tab left open while the prices change shows a stale bold figure. The vendor pays later,
  // after admin approval, and the payment page re-prices server-side at that moment, so a gap
  // exists however fresh the form is.
  const standPrices = session.usable && view === 'form' && !session.original ? await readStandPrices() : null;

  return (
    <>
      {/* F11 (nos-design-system, M3): restraint scales with transaction risk — this is the
          gate in front of the full registration form, so it gets the same conventional
          hero treatment as every other NOS page and nothing more decorative. The gate/form
          below is entirely SAOC-owned and untouched. */}
      <NosHero
        route="/national-show/vendors/register"
        title="Vendor registration"
        crumbLabel="Vendor registration"
        lede="Register your business as a vendor at the 2027 National Orchid Show."
        priority
      />

      <NosSection>
        <div className="max-w-4xl">
          {session.usable && view === 'form' ? (
            <>
            <p className="mb-6 font-sans text-[16px] text-ink">
              <a
                href={`${VENDOR_REGISTER_PATH}?${VENDOR_REGISTER_SWITCH_PARAM}=1`}
                className="min-h-11 inline-flex items-center underline underline-offset-4 text-primary-800"
              >
                Registering a different business? Enter its code instead.
              </a>
            </p>
            <VendorRegisterForm
              initialBusinessName={session.verifiedBusinessName}
              standPrices={standPrices}
              draftKey={session.draftKey}
              formBinding={session.formBinding}
              initialBoothSize={session.initialBoothSize}
              initialAnswers={session.prefill}
              edit={session.original ? { original: session.original } : undefined}
            />
            </>
          ) : (
            <VendorRegistrationCodeEntryForm
              initialBusinessName={initialBusinessName}
              initialCodeId={initialCodeId}
            />
          )}
        </div>
      </NosSection>
    </>
  );
}

/**
 * Read-only gate check -- does NOT consume anything (a vendor must be able to reload the form
 * mid-fill without being locked out). Single-use consumption still happens once, atomically,
 * inside the POST /api/vendors/register handler on a successful write (F7, unchanged). Returns
 * false on ANY failure mode so the page always falls back to the same code-entry form, never a
 * distinguishing outcome. On success it also returns the business name stored on the verified
 * application (never the `?name=` param, which is attacker-editable) for the form to prefill.
 */
type VendorRegistrationSession =
  | { usable: false }
  | {
      usable: true;
      verifiedBusinessName: string;
      draftKey: string;
      formBinding: string;
      initialBoothSize: string;
      prefill: VendorRegisterPrefill;
      /** Set when an admin reopened the form: the stored registration to correct. */
      original?: VendorRegisterFormState;
    };

/** The application's stand count (1, 2 or 3) as the registration form's size value. */
const BOOTH_SIZE_BY_COUNT: Readonly<Record<number, string>> = {
  1: 'single',
  2: 'double',
  3: 'triple',
};

const SESSION_UNUSABLE: VendorRegistrationSession = { usable: false };

async function readVendorRegistrationSession(): Promise<VendorRegistrationSession> {
  const secret = getSecret('VENDOR_REGISTRATION_TOKEN_SECRET');
  if (!secret) {
    console.error(
      '[vendors/register/page] VENDOR_REGISTRATION_TOKEN_SECRET is unset; refusing all registration sessions.'
    );
    return SESSION_UNUSABLE;
  }

  const cookieStore = await cookies();
  const sessionToken = cookieStore.get(VENDOR_REGISTRATION_SESSION_COOKIE_NAME)?.value;
  if (!sessionToken) {
    return SESSION_UNUSABLE;
  }

  const verification = verifyVendorRegistrationToken({
    token: sessionToken,
    secret,
    now: new Date(),
  });
  if (!verification.ok) {
    return SESSION_UNUSABLE;
  }

  const db = getFirestore(initAdmin());
  const snapshot = await db
    .collection(VENDOR_APPLICATIONS_COLLECTION)
    .doc(verification.applicationId)
    .get();

  if (!snapshot.exists) {
    return SESSION_UNUSABLE;
  }

  // The session must still name the CURRENT registration-code generation. A reissue bumps it,
  // so a session minted from a superseded code falls back to the code-entry form here, exactly
  // as POST /api/vendors/register refuses it inside its claim transaction. A session with no
  // generation at all predates generation binding and is refused too -- fail closed.
  if (verification.generation === null) {
    return SESSION_UNUSABLE;
  }
  const data = snapshot.data();
  const currentGeneration =
    typeof data?.registrationCodeGeneration === 'number' &&
    Number.isFinite(data.registrationCodeGeneration)
      ? (data.registrationCodeGeneration as number)
      : 0;
  if (currentGeneration !== verification.generation) {
    return SESSION_UNUSABLE;
  }

  // The one test the create route and its claim share: a registered application (token or
  // older code stamp), or one reopened for corrections, only ever gets the correction form.
  if (data && isRegistrationClosedForCreate(data)) {
    return readEditSession(db, secret, verification.applicationId, verification.generation, data);
  }
  if (data?.status !== 'approved') {
    return SESSION_UNUSABLE;
  }
  return {
    usable: true,
    verifiedBusinessName: typeof data.businessName === 'string' ? data.businessName : '',
    draftKey: vendorRegisterDraftKey(verification.applicationId),
    formBinding: vendorRegisterFormBinding(secret, verification.applicationId),
    initialBoothSize: typeof data.indicativeBoothCount === 'number'
      ? (BOOTH_SIZE_BY_COUNT[data.indicativeBoothCount] ?? '')
      : '',
    prefill: buildVendorRegisterPrefill(data),
  };
}

/** Same `now` and cutoff source as the payment page; null (sizes shown without prices) on failure. */
async function readStandPrices() {
  try {
    return await resolveVendorStandPriceQuotes(new Date());
  } catch (error) {
    console.error(
      '[vendors/register/page] stand prices could not be resolved; showing sizes without prices.',
      error instanceof Error ? error.name : 'unknown',
    );
    return null;
  }
}

/**
 * A registered vendor whose form an admin reopened: the stored registration, ready to correct.
 * Anything short of an open window, or a bound registration that cannot be found, no longer
 * belongs to this application, or belongs to the other environment, is the gate.
 */
async function readEditSession(
  db: FirebaseFirestore.Firestore,
  secret: string,
  applicationId: string,
  generation: number,
  application: Record<string, unknown>,
): Promise<VendorRegistrationSession> {
  if (!isEditWindowOpen(application, generation)) return SESSION_UNUSABLE;
  // The exact submission the admin reopened, and only while it still belongs to this application.
  const submissionId = boundEditSubmissionId(application);
  if (submissionId === null) return SESSION_UNUSABLE;
  const found = await db.collection(VENDOR_SUBMISSIONS_COLLECTION).doc(submissionId).get();
  const stored = found.exists ? found.data() : undefined;
  // Both records must belong to this host's environment (live or beta), as the edit route checks.
  const { env } = hostContextOfHeaders(await headers());
  if (
    !stored ||
    !isBoundSubmissionUsable({ env, applicationId, application, submission: stored })
  ) {
    return SESSION_UNUSABLE;
  }
  const businessName = typeof application.businessName === 'string' ? application.businessName : '';
  return {
    usable: true,
    verifiedBusinessName: businessName,
    draftKey: vendorRegisterDraftKey(`${applicationId}:edit:${generation}`),
    formBinding: vendorRegisterFormBinding(secret, applicationId),
    initialBoothSize: '',
    prefill: buildVendorRegisterPrefill(application),
    original: mapStoredSubmissionToFormState(stored),
  };
}
