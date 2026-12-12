'use client';

import { useRef, useState, type FormEvent } from 'react';
import {
  getAuth,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut,
  GoogleAuthProvider,
} from 'firebase/auth';

import type { FederatedProviderId } from '@/app/admin/login/page';
import { FederatedSignInButtons } from '@/app/admin/login/FederatedSignInButtons';
import { LoginFormFields } from '@/app/admin/login/LoginFormFields';
import {
  GENERIC_SIGN_IN_ERROR,
  NETWORK_ERROR_MESSAGE,
  federatedSignInErrorMessage,
  firebaseErrorCode,
  passwordSignInErrorMessage,
  requestPasswordReset,
} from '@/lib/admin-login-errors';
import { BETA_SESSION_PATH } from '@/lib/beta-wall/policy';
import { testerMessage, testerResetMessage } from '@/lib/beta-wall/tester-messages';
import { ENV_ORIGINS, type SiteId } from '@/lib/deploy-env';
import { getFirebaseApp } from '@/lib/firebase';

const EYEBROW = 'Beta test site';
const INTRO = 'This is the test version of the website. Please sign in to continue.';
const SIGNED_IN = 'Signed in. Opening the page…';
const NOT_ON_LIST =
  'This email address is not on the list for the test site. Please ask the SAOC website team to add it, or sign in with a different address.';
const UNAVAILABLE = 'Signing in to the test site is not working right now. Please try again later.';
const PUBLIC_SITE_LEAD = 'Looking for the public website?';
const PUBLIC_SITE_LINK: Record<SiteId, string> = {
  saoc: 'Go to saoc.co.za',
  nos: 'Go to nos.saoc.co.za',
};

const STATUS_FORBIDDEN = 403;
const STATUS_UNAVAILABLE = 503;

// A refusal the page words itself; anything else falls back to the shared sign-in messages.
class PassRefusedError extends Error {
  constructor(readonly userMessage: string) {
    super('Beta pass refused');
  }
}

/**
 * The one function every sign-in path converges on: POSTs the Firebase ID token to the beta
 * session route, never the admin one. The refusal reason stays server-side; only the status is
 * logged here.
 */
async function mintPass(idToken: string): Promise<void> {
  let response: Response;
  try {
    response = await fetch(BETA_SESSION_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken }),
    });
  } catch {
    console.error('mintPass failed', { status: 'network' });
    throw new PassRefusedError(NETWORK_ERROR_MESSAGE);
  }
  if (response.ok) return;
  console.error('mintPass failed', { status: response.status });
  if (response.status === STATUS_FORBIDDEN) throw new PassRefusedError(NOT_ON_LIST);
  if (response.status === STATUS_UNAVAILABLE) throw new PassRefusedError(UNAVAILABLE);
  throw new PassRefusedError(GENERIC_SIGN_IN_ERROR);
}

export function BetaWallSignIn({ site }: { site: SiteId }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [emailError, setEmailError] = useState('');
  const [notice, setNotice] = useState('');
  const [loading, setLoading] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [federatedLoading, setFederatedLoading] = useState<FederatedProviderId | null>(null);
  const [signedIn, setSignedIn] = useState(false);
  // A ref as well as state: two clicks in one tick both see resetting === false.
  const resetInFlight = useRef(false);

  // The pass cookie is set. This origin keeps no Firebase user, so sign it out (best effort), then
  // reload the address the tester asked for: the proxy now lets it through.
  async function finishSignIn(): Promise<void> {
    setSignedIn(true);
    setNotice(SIGNED_IN);
    try {
      await signOut(getAuth(getFirebaseApp()));
    } catch (err: unknown) {
      console.error('Beta sign-out failed', { code: firebaseErrorCode(err) });
    }
    window.location.reload();
  }

  async function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError('');
    setEmailError('');
    setNotice('');
    setLoading(true);
    try {
      const userCredential = await signInWithEmailAndPassword(
        getAuth(getFirebaseApp()),
        email,
        password,
      );
      await mintPass(await userCredential.user.getIdToken());
      await finishSignIn();
    } catch (err: unknown) {
      console.error('Beta password sign-in failed', { code: firebaseErrorCode(err) });
      setError(
        testerMessage(
          err instanceof PassRefusedError ? err.userMessage : passwordSignInErrorMessage(err),
        ),
      );
    } finally {
      setLoading(false);
    }
  }

  async function handleForgotPassword() {
    if (resetInFlight.current) return;
    resetInFlight.current = true;
    setResetting(true);
    setError('');
    setEmailError('');
    setNotice('');
    try {
      const { status, message } = await requestPasswordReset(email, (address) =>
        sendPasswordResetEmail(getAuth(getFirebaseApp()), address),
      );
      if (status === 'prompt') setEmailError(testerResetMessage(status, message));
      else setNotice(testerResetMessage(status, message));
    } finally {
      resetInFlight.current = false;
      setResetting(false);
    }
  }

  async function handleFederatedSignIn(id: FederatedProviderId) {
    setError('');
    setNotice('');
    setFederatedLoading(id);
    try {
      const userCredential = await signInWithPopup(
        getAuth(getFirebaseApp()),
        new GoogleAuthProvider(),
      );
      await mintPass(await userCredential.user.getIdToken());
      await finishSignIn();
    } catch (err: unknown) {
      console.error('Beta federated sign-in failed', { provider: id, code: firebaseErrorCode(err) });
      setError(
        testerMessage(
          err instanceof PassRefusedError ? err.userMessage : federatedSignInErrorMessage(err),
        ),
      );
    } finally {
      setFederatedLoading(null);
    }
  }

  const disabled = loading || resetting || federatedLoading !== null || signedIn;

  return (
    <div className="flex min-h-screen items-center justify-center bg-parchment px-4 py-16">
      <div className="w-full max-w-[400px] border border-rule bg-ivory p-8">
        <p className="font-mono text-[11px] text-muted">{EYEBROW}</p>
        <h1 className="mt-1 font-serif text-[28px] font-normal leading-tight text-ink">Sign in</h1>
        <p className="mt-3 font-sans text-[16px] leading-[23.25px] text-ink">{INTRO}</p>

        <LoginFormFields
          email={email}
          onEmailChange={(value) => {
            setEmail(value);
            setEmailError('');
          }}
          password={password}
          onPasswordChange={setPassword}
          error={error}
          emailError={emailError}
          notice={notice}
          onForgotPassword={handleForgotPassword}
          disabled={disabled}
          loading={loading}
          onSubmit={handleSubmit}
        />

        <FederatedSignInButtons
          onSignIn={handleFederatedSignIn}
          disabled={disabled}
          federatedLoading={federatedLoading}
        />

        <p className="mt-6 font-sans text-[14px] text-muted">
          {PUBLIC_SITE_LEAD}{' '}
          <a
            className="inline-link inline-flex min-h-[44px] items-center whitespace-nowrap focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[3px] focus-visible:outline-primary"
            href={ENV_ORIGINS.live[site]}
          >
            {PUBLIC_SITE_LINK[site]}
          </a>
        </p>
      </div>
    </div>
  );
}
