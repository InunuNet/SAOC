import { VendorSelectField } from './VendorSelectField';

// A whole-number question as a drop-down instead of a number box: easier on a phone and for
// vendors who find a keyboard fiddly. The empty choice reads "None" and keeps the field empty,
// exactly as an untouched number box did. A value outside 1..max that arrived from an older
// draft stays selectable so nothing the vendor typed is lost. id contract as VendorSelectField.
interface VendorCountSelectFieldProps {
  fieldKey: string;
  label: string;
  max: number;
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
  hint?: string;
}

export function VendorCountSelectField({ max, value, ...rest }: VendorCountSelectFieldProps) {
  const counts = Array.from({ length: max }, (_, index) => String(index + 1));
  const kept = value !== '' && value !== '0' && !counts.includes(value) ? [value] : [];
  const options = [...counts, ...kept].map((count) => ({ value: count, label: count }));
  return (
    <VendorSelectField
      {...rest}
      value={value === '0' ? '' : value}
      placeholder="None"
      options={options}
    />
  );
}
