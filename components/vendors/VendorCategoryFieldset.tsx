import {
  isFoodRetailer,
  type VendorRegisterFieldChangeHandler,
  type VendorRegisterFormState,
} from '@/lib/vendor-register-form-payload';
import { VendorFormField } from './VendorFormField';
import { VendorCheckboxGroupField } from './VendorCheckboxGroupField';
import { VendorPermitFieldset } from './VendorPermitFieldset';

// M2 F13 (vendor-gated-registration-flow) -- Lee-Ann's 26 Aug source form, "VENDOR CATEGORY &
// PRODUCTS" section, 14-item closed set, no 'Other'. Byte-identical (value + order) to
// CATEGORY_LABELS/VENDOR_APPLICATION_CATEGORIES in VendorApplyForm.tsx -- see
// contracts/golden/vendor-gated-registration-flow-m2/README.md "Reconciling the two category
// lists." Superseded the stale 25 Aug-derived 11-item list previously here (see
// goldens/f3-ui-vendor-category-products.md for that earlier mapping, now historical).
interface VendorCategoryFieldsetProps {
  state: VendorRegisterFormState;
  onFieldChange: VendorRegisterFieldChangeHandler;
  disabled: boolean;
}

const VENDOR_CATEGORY_OPTIONS = [
  { value: 'orchids', label: 'Orchids' },
  { value: 'cites-listed-plants', label: 'CITES listed plants' },
  { value: 'indoor-plants', label: 'Indoor plants' },
  { value: 'succulents', label: 'Succulents' },
  { value: 'rare-plants', label: 'Rare plants' },
  { value: 'exotic-plants', label: 'Exotic plants' },
  { value: 'indigenous-plants', label: 'Indigenous plants' },
  { value: 'orchid-growing-supplies', label: 'Orchid growing products and supplies' },
  { value: 'greenhouse-hardware-infrastructure', label: 'Greenhouse, hardware and infrastructure' },
  { value: 'fertilisers-growing-media', label: 'Fertilisers, growing media, plant care products' },
  { value: 'books-publications', label: 'Books, publications' },
  { value: 'art', label: 'Art' },
  { value: 'ceramics', label: 'Ceramics' },
  { value: 'food-beverage-retailer', label: 'Food and beverage retailer' },
];

export function VendorCategoryFieldset({ state, onFieldChange, disabled }: VendorCategoryFieldsetProps) {
  return (
    <div className="space-y-5">
      <VendorCheckboxGroupField
        fieldKey="vendorCategory"
        label="Vendor category (select all that apply)"
        options={VENDOR_CATEGORY_OPTIONS}
        value={state.vendorCategory}
        onChange={(v) => onFieldChange('vendorCategory', v)}
        disabled={disabled}
        required
      />
      <VendorFormField
        fieldKey="productDescription"
        label="Brief description of products/plants to be sold"
        htmlType="textarea"
        value={state.productDescription}
        onChange={(v) => onFieldChange('productDescription', v)}
        disabled={disabled}
        required
        maxLength={2000}
      />
      {isFoodRetailer(state) ? (
        <VendorFormField
          fieldKey="foodItemList"
          label="List of food items to be sold (food retailers only)"
          htmlType="textarea"
          value={state.foodItemList}
          onChange={(v) => onFieldChange('foodItemList', v)}
          disabled={disabled}
          required={false}
          maxLength={1000}
        />
      ) : null}
      <VendorPermitFieldset state={state} onFieldChange={onFieldChange} disabled={disabled} />
    </div>
  );
}
