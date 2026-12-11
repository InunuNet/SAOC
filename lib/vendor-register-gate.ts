// Which screen the gated registration page shows. A visitor who arrives with a link or asks to
// switch is checking a code for a business that may not be the one an earlier session in this
// browser belongs to, so the code check always comes first: a successful check replaces the
// session cookie, and only then is the form shown, for that session's application alone.

export const VENDOR_REGISTER_PATH = '/national-show/vendors/register';
export const VENDOR_REGISTER_SWITCH_PARAM = 'switch';

const CODE_ID_PATTERN = /^\d{4}$/;

/** The approval email's link: a business name and a 4-digit code. */
export function isVendorRegisterLink(businessName: string, codeId: string): boolean {
  return businessName.trim() !== '' && CODE_ID_PATTERN.test(codeId);
}

export interface VendorRegisterViewInput {
  sessionUsable: boolean;
  businessNameParam: string;
  codeParam: string;
  switchRequested: boolean;
}

export function vendorRegisterView(input: VendorRegisterViewInput): 'form' | 'code-entry' {
  if (!input.sessionUsable) return 'code-entry';
  if (input.switchRequested) return 'code-entry';
  if (isVendorRegisterLink(input.businessNameParam, input.codeParam)) return 'code-entry';
  return 'form';
}
