import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { GaReportError, main, parseArgs, stripQuery, table, validateOutPath } from "./ga-report.mjs";

const SECRET = "ya29.SECRET-TOKEN-VALUE";
const NOW = new Date("2026-12-09T10:00:00Z");

function row(dims, mets) {
  return {
    dimensionValues: dims.map((value) => ({ value })),
    metricValues: mets.map((value) => ({ value })),
  };
}

function okFetch(calls = []) {
  return async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, init, body });
    const dims = body.dimensions.map((d) => d.name).join(",");
    let rows = [];
    if (dims === "") rows = [row([], ["10", "8", "12", "40", "0.5", "125"])];
    else if (dims === "date") rows = [row(["20261207"], ["5", "20"])];
    else if (dims === "landingPage") {
      rows = [row(["/a?x=1&email=a@b.co"], ["3", "3"]), row(["/b"], ["2", "2"])];
    } else if (dims === "hostName,pagePath") rows = [row(["saoc.co.za", "/a?q=1"], ["9", "4"])];
    else if (dims === "eventName") rows = [row(["purchase"], ["2", "300.5"])];
    else rows = [row(Array(body.dimensions.length).fill("v"), ["1", "1", "1"])];
    return { ok: true, status: 200, json: async () => ({ rows }) };
  };
}

const deps = (fetchImpl) => ({ fetch: fetchImpl, getToken: () => SECRET, now: NOW });

test("renders markdown sections and data notes", async () => {
  const md = await main([], deps(okFetch()));
  for (const h of ["## Headline", "## Channels", "## Key events", "## Data notes"]) {
    assert.ok(md.includes(h), h);
  }
  assert.ok(md.includes("| Engagement rate | 50.0% |"));
  assert.ok(md.includes("2m 05s"));
  assert.ok(md.includes("2026-12-07"));
  assert.ok(md.includes("Purchase revenue: R 300.50"));
});

test("strips query strings and merges landing pages", async () => {
  const md = await main([], deps(okFetch()));
  assert.equal(stripQuery("/a?x=1#f"), "/a");
  assert.ok(!md.includes("email=") && !md.includes("?q=1"));
  assert.ok(md.includes("| /a | 3 | 3 |") && md.includes("| /b | 2 | 2 |"));
});

test("sends quota project header and host filter", async () => {
  const calls = [];
  await main(["--host", "nos"], deps(okFetch(calls)));
  assert.equal(calls[0].init.headers["x-goog-user-project"], "saoc-webapp");
  assert.deepEqual(calls[0].body.dimensionFilter.filter.inListFilter.values, ["nos.saoc.co.za"]);
});

test("403 gives the Viewer fix", async () => {
  const fetch403 = async () => ({ ok: false, status: 403, json: async () => ({}) });
  await assert.rejects(main([], deps(fetch403)), (err) => {
    assert.ok(err instanceof GaReportError);
    assert.match(err.message, /lacks Viewer/);
    assert.ok(!err.message.includes(SECRET));
    return true;
  });
});

test("token never appears in output", async () => {
  const md = await main([], deps(okFetch()));
  assert.ok(!md.includes(SECRET));
});

test("rejects bad arguments", () => {
  assert.throws(() => parseArgs(["--from", "yesterday"]), GaReportError);
  assert.throws(() => parseArgs(["--host", "x"]), GaReportError);
});

test("landing query uses landingPage and never sums users", async () => {
  const calls = [];
  await main([], deps(okFetch(calls)));
  const names = calls.flatMap((c) => c.body.dimensions.map((d) => d.name));
  assert.ok(names.includes("landingPage"));
  assert.ok(!names.includes("landingPagePlusQueryString"));
});

test("table escapes pipes and newlines", () => {
  const out = table(["H"], [["a|b\nc\r\nd"]]);
  assert.ok(out.includes("| a\\|b c d |"));
});

test("non-403 HTTP error and empty response", async () => {
  const f500 = async () => ({ ok: false, status: 500, json: async () => ({}) });
  await assert.rejects(main([], deps(f500)), /HTTP 500/);
  const empty = async () => ({ ok: true, status: 200, json: async () => ({}) });
  const md = await main([], deps(empty));
  assert.ok(md.includes("_No data in this range._"));
  assert.ok(md.includes("| Active users | 0 |"));
});

test("--out argument validation", () => {
  assert.throws(() => parseArgs(["--out", ""]), GaReportError);
  assert.throws(() => parseArgs(["--out", "--from"]), GaReportError);
});

test("--out writes inside an allowed root and refuses elsewhere", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ga-report-"));
  const file = join(dir, "r.md");
  const d = { ...deps(okFetch()), allowedRoots: [dir], isTracked: () => false };
  const msg = await main(["--out", file], d);
  assert.match(msg, /Report written/);
  assert.ok(readFileSync(file, "utf8").includes("## Headline"));
  const bad = join(tmpdir(), "..", "etc-ga-report.md");
  await assert.rejects(main(["--out", bad], d), /must be inside/);
  await assert.rejects(main(["--out", join(dir, "r.txt")], d), /\.md/);
  assert.ok(!existsSync(bad));
});

test("--out refuses tracked files", () => {
  const dir = mkdtempSync(join(tmpdir(), "ga-report-"));
  assert.throws(() => validateOutPath(join(dir, "x.md"), [dir], () => true), /tracked/);
});
