'use client';

import type { FederatedProviderId } from './page';
import { GoogleSignInButton } from './GoogleSignInButton';

interface FederatedSignInButtonsProps {
  onSignIn: (id: FederatedProviderId) => void;
  disabled: boolean;
  federatedLoading: FederatedProviderId | null;
}

/**
 * Presentational only — the federated sign-in button under the "or" divider (rendered
 * by GoogleSignInButton). Extracted
 * purely to keep page.tsx under the project's 150-line component cap (see F5 architect
 * brief); no fetch/session logic lives here — that stays in page.tsx's
 * handleFederatedSignIn / mintSession, so there is exactly one session-mint path.
 */
export function FederatedSignInButtons({
  onSignIn,
  disabled,
  federatedLoading,
}: FederatedSignInButtonsProps) {
  return (
    <div className="space-y-3">
      <GoogleSignInButton
        onClick={() => onSignIn('google.com')}
        disabled={disabled}
        loading={federatedLoading === 'google.com'}
      />
    </div>
  );
}
