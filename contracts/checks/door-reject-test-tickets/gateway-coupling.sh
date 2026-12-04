#!/usr/bin/env bash
# F4: the stamp, Ozow's IsTest, the amount override and the checkout route must agree on one payment mode. See adapter-guard.mjs.
set -u
node contracts/checks/door-reject-test-tickets/adapter-guard.mjs coupling . || exit 1
node contracts/checks/door-reject-test-tickets/adapter-guard.mjs client-safe . || exit 1
node contracts/checks/door-reject-test-tickets/adapter-guard.mjs checkout . || exit 1
