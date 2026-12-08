#!/usr/bin/env python3
"""SEC-22 static wiring checks (spec stand-link-sec22). Only for what the route-runner cannot
drive: the server-rendered payment page, the admin client control, the revoke route's gate order
and the zero-cost rule. Behaviour is proven by check-sec22-routes.mjs and the golden; these only
pin the wiring the spec names. Reads files and runs `git merge-base`/`git diff`; nothing else.

  python3 .agent/memory/project/specs/stand-link-sec22/checks/check_sec22_static.py --check NAME
  NAME: page | revoke-route | admin-control | admin-detail | zero-cost
  SEC22_REPO_ROOT overrides the repo root.
"""
import argparse
import os
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(os.environ.get('SEC22_REPO_ROOT') or Path(__file__).resolve().parents[6])
PAGE = ROOT / 'app/(nos)/national-show/vendors/payment/page.tsx'
REVOKE = ROOT / 'app/api/admin/vendors/[id]/revoke-payment-link/route.ts'
CONTROL = ROOT / 'components/admin/VendorPaymentLinkControl.tsx'
TABLE = ROOT / 'components/admin/VendorReviewTable.tsx'
DETAIL_PAGE = ROOT / 'app/admin/(shell)/vendors/[id]/page.tsx'
DETAIL_VIEW = ROOT / 'components/admin/VendorSubmissionDetail.tsx'


def code(path: Path) -> str:
    """Source with comments blanked, so a comment can never satisfy a check."""
    text = path.read_text()
    text = re.sub(r'/\*[\s\S]*?\*/', lambda m: re.sub(r'[^\n]', ' ', m.group(0)), text)
    return re.sub(r'//[^\n]*', lambda m: ' ' * len(m.group(0)), text)


def first(src: str, needle: str) -> int:
    return src.find(needle)


def check_page(errors: list[str]) -> None:
    src = code(PAGE)
    approved = first(src, "status !== 'approved'")
    gate = first(src, 'decideStandLinkUse(')
    order_read = first(src, '.collection(VENDOR_STAND_ORDERS_COLLECTION)')
    if gate < 0:
        errors.append('page: resolveUsability must call decideStandLinkUse(')
        return
    if not (0 <= approved < gate < order_read):
        errors.append('page: the link gate must sit after the approved check and before the stand order read')
    call = src[gate:src.find(')', gate) + 1]
    if 'verification.nonce' not in call or 'standPaymentLink' not in call:
        errors.append('page: decideStandLinkUse must receive verification.nonce and the submission standPaymentLink')
    window = src[gate:order_read]
    if not re.search(r'if \(!\w+\.ok\) return fallback;', window):
        errors.append('page: a refused link must return the generic fallback (if (!<decision>.ok) return fallback;)')
    if not re.search(r'awaitingConfirmation:[\s\S]{0,300}isStandAttemptInFlight\(', src):
        errors.append('page: awaitingConfirmation must also be true while isStandAttemptInFlight(')


def check_revoke(errors: list[str]) -> None:
    if not REVOKE.exists():
        errors.append(f'revoke-route: {REVOKE.relative_to(ROOT)} does not exist')
        return
    src = code(REVOKE)
    exported = re.findall(r'export\s+(?:async\s+)?function\s+(\w+)', src)
    exported += re.findall(r'export\s+const\s+(\w+)', src)
    if exported != ['POST']:
        errors.append(f'revoke-route: must export exactly POST, found {exported}')
    order = [first(src, 'refuseCrossSiteAdminRequest(request)'), first(src, 'getAdminSession()'),
             first(src, "'review-vendor-applications'"), first(src, 'getFirestore(')]
    if any(i < 0 for i in order) or order != sorted(order):
        errors.append('revoke-route: order must be refuseCrossSiteAdminRequest -> getAdminSession -> hasCapability(review-vendor-applications) -> getFirestore')
    if 'VENDOR_STAND_ORDERS_COLLECTION' in src:
        errors.append('revoke-route: must never touch vendorStandOrders')
    if 'buildStandPaymentLinkRevocation(' not in src or 'runTransaction(' not in src:
        errors.append('revoke-route: must build the revocation with buildStandPaymentLinkRevocation inside db.runTransaction')
    if re.search(r'\.set\s*\(', src):
        errors.append('revoke-route: writes with update only, never set')
    if 'formRecordVisibleToRequest(' not in src:
        errors.append('revoke-route: must refuse a submission of the other environment (formRecordVisibleToRequest)')


def check_control(errors: list[str]) -> None:
    src = code(CONTROL)
    if not re.search(r'onClick=\{paymentUrl \? onCopyLink : onRequestLink\}', src):
        errors.append('admin-control: once a link is shown, the button must copy it (onCopyLink), never mint again')
    if "'Get new payment link'" not in src:
        errors.append("admin-control: the mint button label is 'Get new payment link'")
    table = code(TABLE)
    if '/revoke-payment-link' not in table:
        errors.append('admin-control: VendorReviewTable must wire the revoke route')
    if not re.search(r'onCopyLink=\{', table):
        errors.append('admin-control: VendorReviewTable must pass onCopyLink')
    if not (ROOT / 'components/admin/VendorPaymentLinkRevokeControl.tsx').exists():
        errors.append('admin-control: components/admin/VendorPaymentLinkRevokeControl.tsx must exist')


def check_detail(errors: list[str]) -> None:
    page = code(DETAIL_PAGE)
    if 'standPaymentLinkAdminView(' not in page:
        errors.append('admin-detail: the detail page must derive the link state with standPaymentLinkAdminView(')
    if 'paymentExceptions' not in page:
        errors.append('admin-detail: the detail page must read the stand order paymentExceptions')
    for path in [DETAIL_PAGE, DETAIL_VIEW, TABLE, CONTROL]:
        if re.search(r'\.nonce\b|\bnonce\s*:', code(path)):
            errors.append(f'admin-detail: {path.relative_to(ROOT)} must never read or pass a link nonce')


def check_zero_cost(errors: list[str]) -> None:
    base = subprocess.run(['git', '-C', str(ROOT), 'merge-base', 'HEAD', 'origin/main'],
                          capture_output=True, text=True, timeout=30)
    if base.returncode != 0:
        errors.append(f'zero-cost: cannot find the merge base: {base.stderr.strip()}')
        return
    paths = ['firestore.indexes.json', 'firestore.rules', 'apphosting.yaml', 'firebase.json']
    diff = subprocess.run(['git', '-C', str(ROOT), 'diff', '--name-only', base.stdout.strip(), '--', *paths],
                          capture_output=True, text=True, timeout=30)
    changed = [line for line in diff.stdout.splitlines() if line.strip()]
    if changed:
        errors.append(f'zero-cost: no index, rule, hosting or scheduler change is allowed; changed {changed}')


CHECKS = {'page': check_page, 'revoke-route': check_revoke, 'admin-control': check_control,
          'admin-detail': check_detail, 'zero-cost': check_zero_cost}


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument('--check', required=True, choices=sorted(CHECKS))
    args = parser.parse_args()
    errors: list[str] = []
    CHECKS[args.check](errors)
    if errors:
        print(f'FAIL: {len(errors)} problem(s)')
        for error in errors:
            print(f'  - {error}')
        return 1
    print(f'PASS: {args.check}')
    return 0


if __name__ == '__main__':
    sys.exit(main())
