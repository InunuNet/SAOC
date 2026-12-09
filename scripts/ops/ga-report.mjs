#!/usr/bin/env node
// One-command GA4 traffic report. Keyless: impersonates ga-reader via gcloud.
// The access token is held in memory only and is never printed or written.
import { execFileSync } from "node:child_process";
import { existsSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const PROPERTY_ID = "540706122";
export const QUOTA_PROJECT = "saoc-webapp";
export const SERVICE_ACCOUNT = "ga-reader@saoc-webapp.iam.gserviceaccount.com";
export const SCOPE = "https://www.googleapis.com/auth/analytics.readonly";
export const DEFAULT_FROM = "2026-12-07";
const REPORT_URL = `https://analyticsdata.googleapis.com/v1beta/properties/${PROPERTY_ID}:runReport`;
const TOP_PAGES = 20;
const ROW_LIMIT = 25;
const KEY_EVENTS = [
  "page_view",
  "generate_lead",
  "view_item_list",
  "view_item",
  "begin_checkout",
  "add_payment_info",
  "purchase",
];
const HOSTS = {
  saoc: ["saoc.co.za", "www.saoc.co.za"],
  nos: ["nos.saoc.co.za"],
};

export class GaReportError extends Error {
  constructor(message) {
    super(message);
    this.name = "GaReportError";
  }
}

export function getAccessToken() {
  try {
    return execFileSync(
      "gcloud",
      [
        "auth",
        "print-access-token",
        `--impersonate-service-account=${SERVICE_ACCOUNT}`,
        `--scopes=${SCOPE}`,
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
  } catch {
    throw new GaReportError(
      "gcloud impersonation failed: IAM not propagated yet or gcloud not signed in. " +
        "Fix: run `gcloud auth login`, wait a few minutes after the grant, then retry.",
    );
  }
}

export function parseArgs(argv) {
  const opts = { from: DEFAULT_FROM, to: "today", host: "all", out: null };
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    const value = argv[i + 1];
    if (!["--from", "--to", "--host", "--out"].includes(key) || value === undefined) {
      throw new GaReportError(
        "Usage: ga-report.mjs [--from YYYY-MM-DD] [--to YYYY-MM-DD|today] " +
          "[--host saoc|nos|all] [--out file.md]",
      );
    }
    opts[key.slice(2)] = value;
  }
  if (opts.out !== null && (opts.out.trim() === "" || opts.out.startsWith("--"))) {
    throw new GaReportError("--out needs a file path (got an empty value or another flag).");
  }
  const dateOk = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d);
  if (!dateOk(opts.from) || (opts.to !== "today" && !dateOk(opts.to))) {
    throw new GaReportError("Dates must be YYYY-MM-DD (or `today` for --to).");
  }
  if (!["saoc", "nos", "all"].includes(opts.host)) {
    throw new GaReportError("--host must be saoc, nos or all.");
  }
  return opts;
}

export function stripQuery(path) {
  return String(path).split("?")[0].split("#")[0] || "/";
}

function hostFilter(host) {
  if (host === "all") return undefined;
  return {
    filter: {
      fieldName: "hostName",
      inListFilter: { values: HOSTS[host] },
    },
  };
}

function buildRequest(opts, dims, mets, extra = {}) {
  const body = {
    dateRanges: [{ startDate: opts.from, endDate: opts.to }],
    dimensions: dims.map((name) => ({ name })),
    metrics: mets.map((name) => ({ name })),
    limit: ROW_LIMIT,
    ...extra,
  };
  const filter = hostFilter(opts.host);
  if (filter) body.dimensionFilter = filter;
  return body;
}

export async function runReport(fetchImpl, token, body) {
  const res = await fetchImpl(REPORT_URL, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "x-goog-user-project": QUOTA_PROJECT,
    },
    body: JSON.stringify(body),
  });
  if (res.status === 403) {
    throw new GaReportError(
      `403 from GA4: ga-reader lacks Viewer on the property. Fix: add ${SERVICE_ACCOUNT} ` +
        `as Viewer on GA4 property ${PROPERTY_ID}, then retry.`,
    );
  }
  if (!res.ok) {
    throw new GaReportError(`GA4 API returned HTTP ${res.status}.`);
  }
  const json = await res.json();
  return (json.rows ?? []).map((r) => [
    ...(r.dimensionValues ?? []).map((v) => v.value),
    ...(r.metricValues ?? []).map((v) => v.value),
  ]);
}

const num = (v) => Number(v).toLocaleString("en-ZA").replace(/ /g, " ");
const pct = (v) => `${(Number(v) * 100).toFixed(1)}%`;
const secs = (v) => {
  const s = Math.round(Number(v));
  return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
};
const gaDate = (d) => `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`;

export function table(headers, rows) {
  if (rows.length === 0) return "_No data in this range._\n";
  const esc = (c) => String(c).replace(/[\r\n]+/g, " ").replace(/\|/g, "\\|");
  const line = (cells) => `| ${cells.map(esc).join(" | ")} |`;
  return [
    line(headers),
    line(headers.map(() => "---")),
    ...rows.map(line),
  ].join("\n") + "\n";
}

export async function collect(fetchImpl, token, opts) {
  const run = (dims, mets, extra) =>
    runReport(fetchImpl, token, buildRequest(opts, dims, mets, extra));
  const byMetric = (name) => [{ metric: { metricName: name }, desc: true }];
  return {
    headline: await run(
      [],
      [
        "activeUsers",
        "newUsers",
        "sessions",
        "screenPageViews",
        "engagementRate",
        "averageSessionDuration",
      ],
    ),
    byHost: await run(
      ["hostName"],
      ["activeUsers", "sessions", "screenPageViews"],
      { orderBys: byMetric("screenPageViews") },
    ),
    byDay: await run(["date"], ["activeUsers", "screenPageViews"], {
      orderBys: [{ dimension: { dimensionName: "date" } }],
      limit: 400,
    }),
    channels: await run(["sessionDefaultChannelGroup"], ["sessions", "activeUsers"], {
      orderBys: byMetric("sessions"),
    }),
    pages: await run(["hostName", "pagePath"], ["screenPageViews", "activeUsers"], {
      orderBys: byMetric("screenPageViews"),
      limit: TOP_PAGES,
    }),
    landing: await run(["landingPage"], ["sessions", "activeUsers"], {
      orderBys: byMetric("sessions"),
    }),
    referrers: await run(["sessionSource", "sessionMedium"], ["sessions", "activeUsers"], {
      orderBys: byMetric("sessions"),
    }),
    devices: await run(["deviceCategory"], ["sessions", "activeUsers"], {
      orderBys: byMetric("sessions"),
    }),
    countries: await run(["country"], ["sessions", "activeUsers"], {
      orderBys: byMetric("sessions"),
    }),
    cities: await run(["city"], ["sessions", "activeUsers"], {
      orderBys: byMetric("sessions"),
    }),
    events: await run(["eventName"], ["eventCount", "purchaseRevenue"], {
      limit: 500,
    }),
  };
}

const pairRows = (rows) => rows.map(([a, b, c]) => [a, num(b), num(c)]);

export function renderMarkdown(data, opts, generatedAt = new Date()) {
  const h = data.headline[0] ?? ["0", "0", "0", "0", "0", "0"];
  const sast = generatedAt.toLocaleString("en-ZA", { timeZone: "Africa/Johannesburg" });
  const eventMap = new Map(data.events.map(([n, c, r]) => [n, [c, r]]));
  const eventRows = KEY_EVENTS.map((n) => [n, num(eventMap.get(n)?.[0] ?? 0)]);
  const revenue = Number(eventMap.get("purchase")?.[1] ?? 0);
  const sections = [
    `# SAOC website traffic report`,
    `Period: ${opts.from} to ${opts.to === "today" ? "today" : opts.to} (SAST). ` +
      `Host filter: ${opts.host}. Generated ${sast} SAST.`,
    `## Headline\n` +
      table(
        ["Measure", "Value"],
        [
          ["Active users", num(h[0])],
          ["New users", num(h[1])],
          ["Sessions", num(h[2])],
          ["Page views", num(h[3])],
          ["Engagement rate", pct(h[4])],
          ["Average session duration", secs(h[5])],
        ],
      ),
    `## By site\n` +
      table(["Host", "Users", "Sessions", "Page views"], data.byHost.map(([a, ...r]) => [a, ...r.map(num)])),
    `## By day (SAST)\n` +
      table(["Date", "Users", "Page views"], data.byDay.map(([d, u, v]) => [gaDate(d), num(u), num(v)])),
    `## Channels\n` + table(["Channel", "Sessions", "Users"], pairRows(data.channels)),
    `## Top ${TOP_PAGES} pages\n` +
      table(
        ["Host", "Page", "Views", "Users"],
        data.pages.map(([host, p, v, u]) => [host, stripQuery(p), num(v), num(u)]),
      ),
    `## Landing pages (query strings removed)\n` +
      table(
        ["Landing page", "Sessions", "Users"],
        data.landing.map(([p, s, u]) => [stripQuery(p), num(s), num(u)]),
      ),
    `## Referrers\n` +
      table(
        ["Source / medium", "Sessions", "Users"],
        data.referrers.map(([s, m, se, u]) => [`${s} / ${m}`, num(se), num(u)]),
      ),
    `## Devices\n` + table(["Device", "Sessions", "Users"], pairRows(data.devices)),
    `## Countries\n` + table(["Country", "Sessions", "Users"], pairRows(data.countries)),
    `## Cities\n` + table(["City", "Sessions", "Users"], pairRows(data.cities)),
    `## Key events\n` +
      table(["Event", "Count"], eventRows) +
      `\nPurchase revenue: R ${revenue.toFixed(2)}\n`,
    `## Data notes\n` +
      [
        "- The GA tag went live on 7 Dec 2026 at about 12:30 SAST, on public pages only.",
        "- Funnel events (view_item_list onwards) have been recorded since 7 Dec at about 22:20 SAST.",
        "- Beta and dev sites are never tracked.",
        "- Johannesburg and Sandton counts are mostly mobile-carrier geolocation, not real visitor location.",
      ].join("\n"),
  ];
  return sections.join("\n\n") + "\n";
}

function repoScratchRoots() {
  try {
    const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return [join(dirname(common), ".agent", "memory", "scratch")];
  } catch {
    return [];
  }
}

function defaultAllowedRoots() {
  return [...repoScratchRoots(), tmpdir(), "/tmp", "/private/tmp"];
}

function gitTracks(file) {
  try {
    execFileSync("git", ["ls-files", "--error-unmatch", basename(file)], {
      cwd: dirname(file),
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

const real = (p) => (existsSync(p) ? realpathSync(p) : p);

export function validateOutPath(out, allowedRoots = defaultAllowedRoots(), isTracked = gitTracks) {
  const target = resolve(out);
  if (!target.endsWith(".md")) {
    throw new GaReportError("--out must be a .md file.");
  }
  const dir = real(dirname(target));
  const inside = allowedRoots.some((root) => {
    const r = real(resolve(root));
    return dir === r || dir.startsWith(r + sep);
  });
  if (!inside) {
    throw new GaReportError(
      "--out must be inside .agent/memory/scratch/ or the OS temp directory.",
    );
  }
  const finalPath = join(dir, basename(target));
  if (isTracked(finalPath)) {
    throw new GaReportError("--out refuses to overwrite a file tracked by git.");
  }
  return finalPath;
}

export async function main(argv, deps = {}) {
  const fetchImpl = deps.fetch ?? fetch;
  const tokenGetter = deps.getToken ?? getAccessToken;
  const opts = parseArgs(argv);
  const outPath = opts.out
    ? validateOutPath(opts.out, deps.allowedRoots, deps.isTracked)
    : null;
  const token = tokenGetter();
  const data = await collect(fetchImpl, token, opts);
  const md = renderMarkdown(data, opts, deps.now);
  if (outPath) {
    writeFileSync(outPath, md);
    return `Report written to ${outPath}\n`;
  }
  return md;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2))
    .then((out) => process.stdout.write(out))
    .catch((err) => {
      const msg = err instanceof GaReportError ? err.message : `Unexpected error: ${err.message}`;
      process.stderr.write(`ga-report: ${msg}\n`);
      process.exit(1);
    });
}
