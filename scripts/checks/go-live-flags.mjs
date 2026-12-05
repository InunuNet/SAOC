// Pins the LAUNCHED state of apphosting.yaml. Reason: go-live PR #334 (Brad merges); before it,
// these flags had to be absent. After it, each must be declared exactly once, value "true",
// availability RUNTIME only (a BUILD entry would bake the value into the bundle), and no other
// switch (TICKETING_PAYMENTS_LIVE, NEXT_PUBLIC_ variants of the two names) may exist.
// Usage: node scripts/checks/go-live-flags.mjs [path/to/apphosting.yaml]  (exit 0 pass, 1 fail)
import { readFileSync } from 'node:fs';

const REQUIRED = ['SITE_PUBLIC_LAUNCH', 'LIVE_PAYMENTS_ENABLED'];
const FORBIDDEN_NAME = /^(TICKETING_PAYMENTS_LIVE|NEXT_PUBLIC_\w*(SITE_PUBLIC_LAUNCH|LIVE_PAYMENTS_ENABLED)\w*)$/;
const DECLARATION = /^\s*- variable:\s*(\S+)\s*$/;

function parseBlocks(text) {
  const blocks = [];
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\s+$/, '');
    if (/^\s*#/.test(line) || line === '') continue;
    const declared = DECLARATION.exec(line);
    if (declared) {
      blocks.push({ name: declared[1], value: undefined, availability: [], secret: false });
    } else if (blocks.length > 0) {
      const block = blocks[blocks.length - 1];
      const value = /^\s+value:\s*"([^"]*)"\s*$/.exec(line);
      const item = /^\s+- ([A-Z]+)\s*$/.exec(line);
      if (value) block.value = value[1];
      else if (/^\s+secret:/.test(line)) block.secret = true;
      else if (item) block.availability.push(item[1]);
    }
  }
  return blocks;
}

export function checkGoLiveFlags(text) {
  const blocks = parseBlocks(text);
  const problems = [];
  for (const name of REQUIRED) {
    const found = blocks.filter((block) => block.name === name);
    if (found.length !== 1) {
      problems.push(`${name} must be declared exactly once (found ${found.length})`);
      continue;
    }
    const [block] = found;
    if (block.secret || block.value !== 'true') problems.push(`${name} must have value "true"`);
    if (block.availability.length !== 1 || block.availability[0] !== 'RUNTIME') {
      problems.push(`${name} availability must be exactly RUNTIME (got ${block.availability.join(',') || 'none'})`);
    }
  }
  for (const block of blocks) {
    if (FORBIDDEN_NAME.test(block.name)) problems.push(`${block.name} must not be declared`);
  }
  return problems;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const problems = checkGoLiveFlags(readFileSync(process.argv[2] ?? 'apphosting.yaml', 'utf8'));
  if (problems.length > 0) {
    console.error(problems.join('\n'));
    process.exit(1);
  }
  console.log('go-live flags pinned: SITE_PUBLIC_LAUNCH and LIVE_PAYMENTS_ENABLED "true", RUNTIME only');
}
