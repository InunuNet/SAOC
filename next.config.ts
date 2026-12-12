import type { NextConfig } from 'next';

import imageWidths from './lib/image-widths.json';

// Server traces must carry only what the server reads. lib/data/show-pages.ts is the one
// runtime fs reader (content/drive-recovered); everything below is private, tooling, or
// client source documents and must never reach the App Hosting image.
const NEVER_SHIP = [
  'content/drive-source/**',
  'content/drive-watch/**',
  'documents/**',
  'docs/**',
  'execution/**',
  'contracts/**',
  'template/**',
  'scripts/**',
  'design/**',
  'design spec/**',
  'branding/**',
  'Plans/**',
  'MEMORY/**',
  'e2e/**',
  'functions/**',
  'test-results/**',
  '.agent/**',
  '.claude/**',
  '.gemini/**',
  '.grok/**',
  '.golden/**',
  '.github/**',
  '.tmp/**',
  '.anti/**',
  '.scratch-render/**',
  '.vscode/**',
  '.firebaserc',
  '*.md',
  '*.sh',
  'contract*.yaml',
  'apphosting*.yaml',
  'issues.json',
  'WORKSPACE',
  'Makefile',
  '**/*.docx',
  '**/.env*',
  '**/*.pem',
  '**/*.key',
  '.sops.yaml',
];

// Report-only: violations log to the browser console, nothing is blocked. Verbatim from the F5
// golden (csp-report-only.txt) plus the two report directives at the end. No enforcing CSP and no COOP (it breaks Firebase Auth popups).
const CONTENT_SECURITY_POLICY_REPORT_ONLY =
  "default-src 'self'; script-src 'self' 'unsafe-inline' https://apis.google.com https://www.gstatic.com https://www.googletagmanager.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' data: https://fonts.gstatic.com; img-src 'self' data: blob: https://cdn.sanity.io https://firebasestorage.googleapis.com https://www.googletagmanager.com https://*.google-analytics.com; connect-src 'self' https://*.sanity.io https://*.apicdn.sanity.io https://*.googleapis.com https://*.firebaseapp.com wss://*.sanity.io https://www.googletagmanager.com https://*.google-analytics.com https://*.analytics.google.com; frame-src 'self' https://*.firebaseapp.com https://accounts.google.com https://*.sanity.io; form-action 'self' https://www.payfast.co.za https://sandbox.payfast.co.za https://pay.ozow.com https://stagingpay.ozow.com; frame-ancestors 'self'; object-src 'none'; base-uri 'self'; report-uri /api/csp-report; report-to csp-endpoint";

const SECURITY_HEADERS = [
  // No includeSubDomains or preload: old cPanel subdomains still exist.
  { key: 'Strict-Transport-Security', value: 'max-age=31536000' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
  // camera=(self) is required: the /admin/door scanner uses getUserMedia.
  { key: 'Permissions-Policy', value: 'camera=(self), microphone=(), geolocation=()' },
  { key: 'Content-Security-Policy-Report-Only', value: CONTENT_SECURITY_POLICY_REPORT_ONLY },
  // Names the endpoint that the report-to directive above points at (Reporting API browsers).
  { key: 'Reporting-Endpoints', value: 'csp-endpoint="/api/csp-report"' },
];

// /tickets/recover carries a bearer token in its query: the global strict-origin-when-cross-origin
// still sends the full URL as Referer to same-origin requests, so this route sends none, and it
// is never cached or indexed. Two disjoint rules (this and the catch-all excluding it) so no
// result depends on how Next merges duplicate keys.
const RECOVER_HEADERS = [
  ...SECURITY_HEADERS.filter(({ key }) => key !== 'Referrer-Policy'),
  { key: 'Referrer-Policy', value: 'no-referrer' },
  { key: 'Cache-Control', value: 'private, no-store, max-age=0' },
  { key: 'X-Robots-Tag', value: 'noindex, nofollow' },
];

const FIREBASE_AUTH_UPSTREAM = 'https://saoc-webapp.firebaseapp.com';

const nextConfig: NextConfig = {
  outputFileTracingRoot: process.cwd(),
  outputFileTracingExcludes: {
    '/**': NEVER_SHIP,
  },
  outputFileTracingIncludes: {
    '/national-show/*': ['content/drive-recovered/**/content.md'],
    // ticket-pdf: fonts and logos are read from disk at runtime by lib/ticket-pdf.ts (the route and
    // the ITN email attachment); an untraced file would crash on App Hosting.
    '/api/tickets/**': ['lib/ticket-pdf-assets/**'],
    // Media kit files live outside public/ and are streamed from disk by the admin-gated route.
    '/api/admin/media-kit/**': ['private/media-kit/**'],
    // firebase-admin/auth reaches semver through jsonwebtoken; the trace kept semver/index.js
    // but dropped most of semver/functions/*, so those routes crashed with
    // "Cannot find module './functions/valid'" on App Hosting.
    '/**': ['node_modules/.pnpm/semver@*/node_modules/semver/**/*.js'],
  },
  // Local dev is reached at https://dev.saoc.co.za (see scripts/install-dev-domain.sh and
  // the `dev:secure` script); the NOS site is reached at http://nos.localhost:<port>. Without this, Next refuses that origin's dev requests because
  // it is not localhost. Dev-only — it has no effect on a production build.
  allowedDevOrigins: ['dev.saoc.co.za', 'nos.localhost'],
  // `next dev` writes an agent-rules block into AGENTS.md when it detects an AI agent, and
  // AGENTS.md is the harness clone source. Dev-only — build and deploy are unaffected.
  agentRules: false,
  images: {
    // Custom loader, not the optimiser: App Hosting's adapter disables the optimiser unless a
    // loader is set (docs/image-delivery.md). Widths are capped at 2048.
    loader: 'custom',
    loaderFile: './lib/image-loader.ts',
    formats: ['image/avif', 'image/webp'],
    deviceSizes: imageWidths.deviceSizes,
    imageSizes: imageWidths.imageSizes,
    // Next 16 allows only quality 75 unless listed: 88 is the home hero's (rHB).
    qualities: [75, 88],
    remotePatterns: [
      {
        protocol: 'https',
        hostname: 'firebasestorage.googleapis.com',
      },
      {
        protocol: 'https',
        hostname: 'cdn.sanity.io',
      },
    ],
  },
  async headers() {
    return [
      { source: '/tickets/recover', headers: RECOVER_HEADERS },
      { source: '/:path((?!tickets/recover/?$).*)', headers: SECURITY_HEADERS },
    ];
  },
  // Firebase Auth "custom auth domain": the sign-in handler and its init config are served from
  // our own host, proxied to the Firebase-hosted copy. proxy.ts lets these paths past the wall and
  // removes the visitor's cookies and Authorization header first, because Next forwards the
  // request headers upstream. Any new off-site rewrite needs the same: see
  // lib/proxy-firebase-auth.test.ts.
  async rewrites() {
    return {
      beforeFiles: [
        { source: '/__/auth/:path*', destination: `${FIREBASE_AUTH_UPSTREAM}/__/auth/:path*` },
        {
          source: '/__/firebase/:path*',
          destination: `${FIREBASE_AUTH_UPSTREAM}/__/firebase/:path*`,
        },
      ],
      afterFiles: [],
      fallback: [],
    };
  },
  async redirects() {
    return [
      {
        source: '/events.ics',
        destination: '/api/events.ics',
        permanent: false,
      },
      {
        // Lee-Ann (B8): International guests is removed; vendors, local and international, are on /vendors.
        source: '/national-show/international-guests',
        destination: '/national-show/vendors',
        permanent: true,
      },
    ];
  },
};

export default nextConfig;
