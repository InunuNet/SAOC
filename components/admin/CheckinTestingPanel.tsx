'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';

import { StatusPill } from '@/components/admin/StatusPill';
import { BUTTON_PRIMARY, BUTTON_SECONDARY, CARD_CLASS, FOCUS_RING } from '@/components/admin/tokens';
import { FormErrorAlert } from '@/components/ui/FormErrorAlert';
import { formatAdminDateTime } from '@/lib/admin-format';

const ENDPOINT = '/api/admin/checkin-testing';
// Hour choices offered for the testing period; the route accepts any whole number from 1 to 336.
const DURATION_HOURS_CHOICES = [1, 4, 8, 24, 48, 72, 168, 336] as const;
const DEFAULT_DURATION_HOURS = 24;
// WORDING GAP (offline-door-checkin spec T4/W4): the switch has no approved wording yet. Until the
// designer and the owner settle it, every printed word below is an existing admin label: "Door
// scanner" (admin nav item, lib/admin-nav-config.ts), "On" and "Off" (payment settings history,
// PaymentSettingsPanel.tsx), and "Failed to save. Please try again." There is no caption for the
// hours choice, no confirmation prompt and no "testing is on until" sentence.
const CONTROL_LABEL = 'Door scanner';
const ON_LABEL = 'On';
const OFF_LABEL = 'Off';
const SAVE_FAILED = 'Failed to save. Please try again.';

interface CheckinTestingPanelProps {
  initialOn: boolean;
  /** ISO end of the current testing period, or null when testing is off. */
  initialEndsAt: string | null;
}

interface SwitchAnswer {
  on: boolean;
  endsAt: string | null;
}

function isSwitchAnswer(value: unknown): value is SwitchAnswer {
  if (typeof value !== 'object' || value === null) return false;
  const { on, endsAt } = value as { on?: unknown; endsAt?: unknown }; // fields checked below
  return typeof on === 'boolean' && (endsAt === null || typeof endsAt === 'string');
}

export function CheckinTestingPanel({ initialOn, initialEndsAt }: CheckinTestingPanelProps) {
  const router = useRouter();
  const [on, setOn] = useState(initialOn);
  const [endsAt, setEndsAt] = useState<string | null>(initialEndsAt);
  const [durationHours, setDurationHours] = useState<number>(DEFAULT_DURATION_HOURS);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function change(next: boolean) {
    setSaving(true);
    setError(null);
    try {
      const res = await fetch(ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(next ? { on: true, durationHours } : { on: false }),
      });
      if (!res.ok) throw new Error('Request failed');
      const answer: unknown = await res.json();
      if (!isSwitchAnswer(answer)) throw new Error('Unexpected response');
      setOn(answer.on);
      setEndsAt(answer.endsAt);
      router.refresh();
    } catch {
      setError(SAVE_FAILED);
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className={CARD_CLASS}>
      <div className="flex items-center gap-3">
        <h2 className="font-sans text-[15px] text-ink">{CONTROL_LABEL}</h2>
        <StatusPill status={on ? 'pending' : 'neutral'} label={on ? ON_LABEL : OFF_LABEL} />
        {on && endsAt ? (
          <span className="font-sans text-[13px] text-muted">{formatAdminDateTime(endsAt)}</span>
        ) : null}
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <select
          aria-label={CONTROL_LABEL}
          value={durationHours}
          disabled={saving}
          onChange={(e) => setDurationHours(Number(e.target.value))}
          className={`min-h-[44px] rounded-[2px] border border-rule bg-ivory px-3 font-sans text-[15px] text-ink ${FOCUS_RING}`}
        >
          {DURATION_HOURS_CHOICES.map((hours) => (
            <option key={hours} value={hours}>
              {hours}
            </option>
          ))}
        </select>
        <button
          type="button"
          disabled={saving}
          onClick={() => void change(true)}
          className={BUTTON_PRIMARY}
        >
          {ON_LABEL}
        </button>
        <button
          type="button"
          disabled={saving || !on}
          onClick={() => void change(false)}
          className={BUTTON_SECONDARY}
        >
          {OFF_LABEL}
        </button>
      </div>
      {error ? (
        <div className="mt-3">
          <FormErrorAlert>{error}</FormErrorAlert>
        </div>
      ) : null}
    </section>
  );
}
