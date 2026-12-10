import type { VendorRegisterFormState } from '@/lib/vendor-register-form-payload';
import type { VendorOrderSummary } from '@/lib/vendor-order-summary';
import { buildVendorReviewGroups } from '@/lib/vendor-register-review';
import { VendorOrderSummaryFull } from './VendorOrderSummary';

// "Check your answers" at the top of the last page: every answered field, grouped by page, each
// group with a Change button that goes back to that page. The answers stay in the form's state,
// so nothing is lost by going back.
interface VendorCheckAnswersProps {
  state: VendorRegisterFormState;
  /** The full order, shown inside the Your stand group. */
  summary: VendorOrderSummary;
  onChange: (stepIndex: number) => void;
  disabled: boolean;
}

export function VendorCheckAnswers({ state, summary, onChange, disabled }: VendorCheckAnswersProps) {
  const groups = buildVendorReviewGroups(state);
  return (
    <section
      aria-labelledby="vendor-check-answers-heading"
      data-vendor-check-answers=""
      className="space-y-5 border border-rule bg-ivory p-5"
    >
      <h3 id="vendor-check-answers-heading" className="font-serif font-normal text-[20px] text-ink">
        Check your answers
      </h3>
      <p className="font-sans text-[16px] leading-relaxed text-ink">
        Please read through your answers before you send them. Use Change to go back and fix
        anything.
      </p>
      {groups.map((group) => (
        <div key={group.stepId} data-check-group={group.stepId} className="space-y-2">
          <div className="flex items-baseline justify-between gap-4">
            <h4 className="font-sans text-[16px] font-medium text-ink">{group.title}</h4>
            <button
              type="button"
              onClick={() => onChange(group.stepIndex)}
              disabled={disabled}
              aria-label={`Change ${group.title}`}
              className="min-h-11 px-2 font-sans text-[16px] underline underline-offset-4 text-primary-800 disabled:opacity-60"
            >
              Change
            </button>
          </div>
          {group.rows.length === 0 ? (
            <p className="font-sans text-[16px] text-ink">Nothing entered on this page.</p>
          ) : (
            <dl className="space-y-1">
              {group.rows.map((row) => (
                <div key={row.fieldKey} className="sm:grid sm:grid-cols-[14rem_1fr] sm:gap-4">
                  <dt className="nos-form-label">{row.label}</dt>
                  <dd className="font-sans text-[16px] text-ink break-words">{row.value}</dd>
                </div>
              ))}
            </dl>
          )}
          {group.stepId === 'stand' ? <VendorOrderSummaryFull summary={summary} /> : null}
        </div>
      ))}
    </section>
  );
}
