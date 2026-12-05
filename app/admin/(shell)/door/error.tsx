'use client';

import { AdminError } from '@/components/admin/AdminError';
import { DOOR_RELOAD_MESSAGE } from '@/lib/door-auth-refusal';

export default function Error(props: { error: Error & { digest?: string }; reset: () => void }) {
  return <AdminError {...props} message={DOOR_RELOAD_MESSAGE} />;
}
