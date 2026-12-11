import type { VendorRegisterStepDefinition } from '@/lib/vendor-register-steps';

// "Step n of 11" (12 with Food) plus the page names; the current one carries aria-current="step".
// `steps` are the numbered pages only: the welcome page is not one of them, and Food is left out
// unless it applies. `currentIndex` is the position in that list, or -1 on the welcome page.
// Plain markup, no client state: the form passes the current position.
interface VendorRegisterProgressProps {
  steps: readonly VendorRegisterStepDefinition[];
  currentIndex: number;
}

export function VendorRegisterProgress({ steps, currentIndex }: VendorRegisterProgressProps) {
  const current = currentIndex >= 0 ? steps[currentIndex] : undefined;
  return (
    <nav aria-label="Registration progress" data-vendor-register-progress="" className="space-y-3">
      <p className="nos-form-label">
        {current ? `Step ${currentIndex + 1} of ${steps.length}: ${current.title}` : 'Before you start'}
      </p>
      <ol className="grid grid-cols-2 gap-2 md:grid-cols-4 lg:grid-cols-6">
        {steps.map((step, index) => (
          <li
            key={step.id}
            aria-current={index === currentIndex ? 'step' : undefined}
            className={`border-t-4 pt-2 font-sans text-[14px] ${
              index <= currentIndex ? 'border-primary text-ink' : 'border-rule text-muted'
            } ${index === currentIndex ? 'font-semibold' : ''}`}
          >
            {step.title}
          </li>
        ))}
      </ol>
    </nav>
  );
}
