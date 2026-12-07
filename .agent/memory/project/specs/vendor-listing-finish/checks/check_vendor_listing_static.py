#!/usr/bin/env python3
"""Static checks for vendor-listing-finish F1 (paid vendor listing).

Usage: python3 check_vendor_listing_static.py --check <name> [--root <dir>]
  names: table | boundary | scope | schema | docs
Read-only: parses source text of the tree under test. No server, build, network or subprocess.
The behaviour is proven by check-vendor-listing.mts; these checks cover what a render without a
browser cannot reach (the 'use client' review drawer), the client/server import boundary, and the
no-invention and no-scope-creep limits.
"""
import argparse
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
GOLDENS = os.path.join(HERE, '..', 'goldens')
SERVER_ONLY_LISTING = ('vendor-listing-sync', 'vendor-listing-sanity', 'vendor-listing-logo-source')

failures = []


def fail(check, msg):
    failures.append(f'{check}: {msg}')


def read(root, rel):
    path = os.path.join(root, rel)
    if not os.path.exists(path):
        return None
    with open(path, encoding='utf-8') as handle:
        return handle.read()


def strip_comments(src):
    src = re.sub(r'/\*.*?\*/', '', src, flags=re.S)
    return re.sub(r'(^|[^:])//[^\n]*', r'\1', src)


def imports_of(src):
    """(names, specifier) for every import statement."""
    found = []
    for match in re.finditer(r"import\s+(type\s+)?(.*?)\s+from\s+['\"]([^'\"]+)['\"]", src, flags=re.S):
        found.append((match.group(2), match.group(3), bool(match.group(1))))
    return found


def check_table(root):
    c = 'table'
    src = read(root, 'components/admin/VendorReviewTable.tsx')
    if src is None:
        fail(c, 'components/admin/VendorReviewTable.tsx missing')
        return
    code = strip_comments(src)
    imps = imports_of(code)
    status_import = [i for i in imps if i[1] == '@/lib/vendor-listing-status' and 'listingStatusLines' in i[0] and not i[2]]
    if not status_import:
        fail(c, "VendorReviewTable must value-import listingStatusLines from '@/lib/vendor-listing-status'")
    if not re.search(r'listingStatusLines\(\s*row\s*\)', code):
        fail(c, 'the review drawer must render listingStatusLines(row) for the selected vendor')
    if not re.search(r'\.map\(\s*\(?\s*line\b[^)]*\)?\s*=>[\s\S]{0,300}?line\.text', code):
        fail(c, 'the status lines must be rendered (map over the lines, render line.text)')
    if 'isVendorListingEligible' in code:
        fail(c, 'button visibility must not use the paid predicate: an unpaid vendor still sees Publish and gets the refusal message')
    if not re.search(r'isVendorListingCandidate\(', code):
        fail(c, 'listing controls must be gated by isVendorListingCandidate')
    fetches = re.findall(r'fetch\(\s*`/api/admin/vendors/\$\{id\}/publish-listing`[\s\S]{0,400}?\)', code)
    if not fetches or not any(re.search(r'JSON\.stringify\(\{[^}]*\bmode\b', f) for f in fetches):
        fail(c, 'the publish-listing fetch must send mode in its JSON body')
    if not re.search(r"handlePublishListing\([^)]*['\"]refresh['\"]\s*\)", code):
        fail(c, "a control must call the publish-listing handler with mode 'refresh'")
    if "'Refresh listing'" not in code and '"Refresh listing"' not in code and '>Refresh listing<' not in code:
        fail(c, 'the refresh control must be labelled Refresh listing')
    if not re.search(r'setError\(\s*body\.error', code):
        fail(c, 'a 409 refusal must surface body.error (the route message) in the error banner')
    # Every warning code the route can return (logo-not-copied, logo-not-owned) reaches the banner:
    # either each code is named, or the returned codes are looked up in LISTING_STATUS_TEXT.
    generic = re.search(r'warnings[\s\S]{0,200}?in\s+LISTING_STATUS_TEXT', code) and re.search(r'setError\(\s*LISTING_STATUS_TEXT\[', code)
    named = all(re.search(rf"warnings\??\.includes\(\s*['\"]{w}['\"]\s*\)", code) for w in ('logo-not-copied', 'logo-not-owned'))
    if not (generic or named):
        fail(c, 'every logo warning in the publish response (logo-not-copied, logo-not-owned) must be shown to the admin')


def use_client(src):
    head = strip_comments(src).lstrip()
    return head.startswith("'use client'") or head.startswith('"use client"')


def check_boundary(root):
    c = 'boundary'
    for base in ('app', 'components', 'lib'):
        for dirpath, _dirs, files in os.walk(os.path.join(root, base)):
            if 'node_modules' in dirpath:
                continue
            for name in files:
                if not name.endswith(('.ts', '.tsx')):
                    continue
                path = os.path.join(dirpath, name)
                with open(path, encoding='utf-8') as handle:
                    src = handle.read()
                if not use_client(src):
                    continue
                for _names, spec, is_type in imports_of(strip_comments(src)):
                    if is_type:
                        continue
                    if any(spec.endswith(mod) for mod in SERVER_ONLY_LISTING) or spec.startswith('firebase-admin'):
                        fail(c, f'{os.path.relpath(path, root)} is a client module importing server-only {spec}')
    for rel in ('lib/vendor-listing.ts', 'lib/vendor-listing-status.ts'):
        src = read(root, rel)
        if src is None:
            fail(c, f'{rel} missing')
            continue
        for _names, spec, is_type in imports_of(strip_comments(src)):
            if is_type:
                continue
            if spec.startswith('firebase-admin') or spec.startswith('@sanity/client') or any(spec.endswith(m) for m in SERVER_ONLY_LISTING):
                fail(c, f'{rel} must stay pure (client-safe); it imports {spec}')
    # ADR: no listing write on the public, unauthenticated upload route.
    upload = read(root, 'app/api/vendors/[id]/marketing-asset/route.ts') or ''
    handler = read(root, 'lib/vendor-marketing-upload-handler.ts') or ''
    for rel, src in (('marketing-asset route', upload), ('marketing upload handler', handler)):
        if re.search(r"vendor-listing", strip_comments(src)):
            fail(c, f'the {rel} must not reach the listing (no Sanity write behind a public upload)')
    # The automatic path lives only in the shared payment-notification handler.
    note = read(root, 'lib/vendor-stand-payment-notification.ts') or ''
    if not re.search(r"from\s+['\"]@/lib/vendor-listing-sync['\"]", note):
        fail(c, 'lib/vendor-stand-payment-notification.ts must use lib/vendor-listing-sync')
    for rel in ('app/api/vendors/stand-payment/ozow-itn/route.ts', 'app/api/vendors/stand-payment/payfast-itn/route.ts'):
        src = read(root, rel) or ''
        if 'vendor-listing' in strip_comments(src):
            fail(c, f'{rel} must stay a thin route; the listing hook belongs in the shared handler')


def class_tokens(class_names):
    tokens = set()
    for name in class_names:
        tokens.update(name.split())
    return tokens


def check_scope(root):
    c = 'scope'
    bio = read(root, 'lib/vendor-bio.ts') or ''
    if not re.search(r'export const BIO_MIN_WORDS = 20;', bio) or not re.search(r'export const BIO_MAX_WORDS = 100;', bio):
        fail(c, 'lib/vendor-bio.ts word limits must stay 20 and 100 (the blurb is the existing bio)')
    baseline = json.load(open(os.path.join(GOLDENS, 'vendor-grid-baseline.json')))
    grid = read(root, 'components/vendors/VendorGrid.tsx')
    if grid is None:
        fail(c, 'components/vendors/VendorGrid.tsx missing')
        return
    code = strip_comments(grid)
    allowed = class_tokens(baseline['classNames'])
    used = re.findall(r'className=(?:"([^"]*)"|\{`([^`]*)`\}|\{\s*\'([^\']*)\'\s*\})', code)
    for groups in used:
        for token in ''.join(groups).split():
            if token not in allowed:
                fail(c, f'VendorGrid uses class token {token!r} that it did not use before (no new visual design)')
    if re.search(r'\bstyle=\{', code):
        fail(c, 'VendorGrid must not add inline styles')
    if f'className="{baseline["logoClassName"]}"' not in code:
        fail(c, 'the logo keeps its exact class string (unchanged box)')
    if not re.search(r'<Image\s+\{\.\.\.vendorLogoImage\(', code):
        fail(c, 'the logo <Image> must take its props from vendorLogoImage(...)')
    if re.search(r'urlFor\(', code):
        fail(c, 'VendorGrid must not build logo URLs itself; vendor-logo.ts owns the 2x request')
    # JSX text children: prose between tags (code fragments like `0 ? (` are not text).
    texts = [t.strip() for t in re.findall(r'>([^<>{}]+)<', code) if re.fullmatch(r"\s*[A-Za-z][A-Za-z0-9 ,.'’:-]*\s*", t)]
    texts += [m for m in re.findall(r"\?\?\s*'([^']+)'", code)]
    for t in texts:
        if t not in baseline['allowedTextLiterals']:
            fail(c, f'VendorGrid shows new visible text {t!r} (no new institutional copy)')
    for rel in ('lib/vendor-listing.ts', 'lib/vendor-listing-sync.ts', 'lib/vendor-stand-payment-notification.ts'):
        src = strip_comments(read(root, rel) or '')
        if re.search(r'onSchedule|pubsub\.schedule|CloudScheduler|setInterval\(', src):
            fail(c, f'{rel} adds a scheduled or repeating job (Firebase must cost zero)')
    for dirpath, _dirs, files in os.walk(os.path.join(root, 'functions')):
        if 'node_modules' in dirpath:
            continue
        for name in files:
            if name.endswith(('.ts', '.js')):
                with open(os.path.join(dirpath, name), encoding='utf-8') as handle:
                    body = handle.read()
                if 'vendorNursery' in body or 'vendor-listing' in body:
                    fail(c, f'functions/{name} touches the listing (no new Cloud Function)')


def check_schema(root):
    c = 'schema'
    src = read(root, 'sanity/schemas/documents/vendorNursery.ts')
    if src is None:
        fail(c, 'vendorNursery schema missing')
        return
    code = strip_comments(src)
    block = None
    for match in re.finditer(r'defineField\(\{(.*?)\}\)', code, flags=re.S):
        if re.search(r"name:\s*'listingPaid'", match.group(1)):
            block = match.group(1)
    if block is None:
        fail(c, "vendorNursery must declare a 'listingPaid' field")
        return
    if not re.search(r"type:\s*'boolean'", block):
        fail(c, 'listingPaid must be a boolean')
    if not re.search(r'readOnly:\s*true', block):
        fail(c, 'listingPaid must be readOnly in the Studio (only the admin pipeline sets it)')
    types = read(root, 'types/index.ts') or ''
    for field in ('listingSyncedAt', 'listingLogoSyncedAt', 'listingPaid', 'listingHasBio', 'listingHasLogo', 'listingLogoWidthPx', 'listingLogoHeightPx', 'deployEnv'):
        if not re.search(rf'\b{field}\?:', types):
            fail(c, f'VendorSubmission (types/index.ts) must declare {field}')


def check_docs(root):
    c = 'docs'
    doc = read(root, 'docs/vendor-listing.md')
    if doc is None:
        fail(c, 'docs/vendor-listing.md missing')
        return
    low = doc.lower()
    needles = {
        'paid gate': r'paymentreceived',
        'automatic publish on payment': r'payment notification|payment-notification',
        'payment never fails because of the listing': r'never (fails?|rolls? back|blocks?)',
        'refresh': r'refresh listing',
        'test records': r'test record|beta',
        'public filter': r'string::startswith|listingpaid',
        'logo copy and sharpness': r'2x|fit=max|fit\(.max.\)',
        'warnings': r'warning',
        'studio drafts': r'draft',
    }
    for label, pattern in needles.items():
        if not re.search(pattern, low):
            fail(c, f'docs/vendor-listing.md does not cover {label}')
    readme = read(root, 'README.md') or ''
    claude = read(root, 'CLAUDE.md') or ''
    if 'docs/vendor-listing.md' not in readme and 'docs/vendor-listing.md' not in claude:
        fail(c, 'README.md or CLAUDE.md must link docs/vendor-listing.md')


CHECKS = {'table': check_table, 'boundary': check_boundary, 'scope': check_scope, 'schema': check_schema, 'docs': check_docs}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--check', required=True, choices=sorted(CHECKS))
    parser.add_argument('--root', default=os.getcwd())
    args = parser.parse_args()
    CHECKS[args.check](os.path.abspath(args.root))
    if failures:
        print(f'FAIL {args.check}')
        for item in failures:
            print(f'  - {item}')
        sys.exit(1)
    print(f'PASS {args.check}')


if __name__ == '__main__':
    main()
