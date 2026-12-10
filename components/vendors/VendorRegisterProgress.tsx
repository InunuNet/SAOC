import type { VendorRegisterStepDefinition } from '@/lib/vendor-register-steps';

// "Step n of 4" plus the four step titles; the current one carries aria-current="step". Plain
// markup, no client state: the form passes the current index.
interface VendorRegisterProgressProps {
  steps: readonly VendorRegisterStepDefinition[];
  currentIndex: number;
}

export function VendorRegisterProgress({ steps, currentIndex }: VendorRegisterProgressProps) {
  return (
    <nav aria-label="Registration progress" data-vendor-register-progress="" className="space-y-3">
      <p className="nos-form-label">
        Step {currentIndex + 1} of {steps.length}
      </p>
      <ol className="grid grid-cols-2 gap-2 md:grid-cols-4">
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
