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
REVOKE_CONTROL = ROOT / 'components/admin/VendorPaymentLinkRevokeControl.tsx'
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
    if not REVOKE_CONTROL.exists():
        errors.append('admin-control: components/admin/VendorPaymentLinkRevokeControl.tsx must exist')
        return
    check_revoke_control(errors, code(REVOKE_CONTROL))
    check_link_actions_exclusive(errors, table)


def function_body(src: str, signature: str) -> str:
    """The text of the function that starts at `signature`, up to its matching closing brace."""
    start = src.find(signature)
    if start < 0:
        return ''
    depth, i = 0, src.find('{', start)
    while i < len(src):
        depth += {'{': 1, '}': -1}.get(src[i], 0)
        if depth == 0:
            return src[start:i + 1]
        i += 1
    return src[start:]


def check_revoke_control(errors: list[str], src: str) -> None:
    """QA r2: the revoke control honours `disabled` in every state and sends one request per click
    burst (synchronous single-flight, as TicketVoidControl)."""
    if not re.search(r'useRef\(createSingleFlight\(\)\)', src):
        errors.append('admin-control: the revoke control must hold a single-flight guard (useRef(createSingleFlight()))')
    submit = function_body(src, 'async function submit()')
    if not re.search(r'if \(disabled\) return;', submit):
        errors.append('admin-control: submit() must return at once while disabled')
    if not re.search(r'await runSingle\(', submit) or not re.search(r'await onRevoke\(\)', submit):
        errors.append('admin-control: submit() must send the revoke through the single-flight guard')
    if len(re.findall(r'disabled=\{disabled \|\| busy\}', src)) < 2:
        errors.append('admin-control: the Disable link and Cancel buttons must use disabled={disabled || busy}')


def check_link_actions_exclusive(errors: list[str], table: str) -> None:
    """QA r2: resend and revoke for one vendor never run at once (a late response cannot overwrite
    newer state): both claim the same synchronous per-vendor guard and release it when done."""
    for name in ('handleResendPaymentLink', 'handleRevokePaymentLink'):
        body = function_body(table, f'async function {name}(')
        if not re.search(r'if \(!claimLinkAction\(id\)\) return', body):
            errors.append(f'admin-control: {name} must start by claiming the per-vendor link action guard')
        if not re.search(r'finally \{\s*releaseLinkAction\(id\);', body):
            errors.append(f'admin-control: {name} must release the link action guard in finally')
    if not re.search(r'useRef\(new Set<string>\(\)\)', table):
        errors.append('admin-control: the link action guard must be a synchronous ref, not React state')
    if not re.search(r'<VendorPaymentLinkRevokeControl[\s\S]{0,200}disabled=\{busy\}', table):
        errors.append('admin-control: the revoke control must be disabled while any action for the row is pending')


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
