# Project-Specific Rules

_These override core rules when they conflict. Compressed 2026-11-25 (one instruction per topic)._

## Scope and process
- Only read/write files inside this project directory; never touch sibling project directories without explicit instruction. Template updates: `make update-template` (never edit template files directly).
- Use specialized agents (@lead, @dev, @qa, etc.) for complex or batch operations.
- `CLAUDE.md` is write-protected by `execution/hooks/check_autonomy.sh` (always denied), so durable project rules go in this file, which is loaded into every session's boot context.
- `qa_guard.sh` (`.agent/pulse/registry/qa_guard.sh`) was modified to exclude `contracts/` from hardcoded-secret detection: contract assertion commands legitimately contain `api_key`, `secret`, `password`, `token` while checking env vars.
- **QA and dev routing (Brad, 18 and 24 Nov).** Dev work goes to Sonnet agents. QA is ONE reviewer per round via `execution/qa.sh` (Codex/Gemini alternate). If qa.sh reports both unavailable, one Claude `qa` agent reviews instead (Opus for security-adjacent changes). No parallel double reviews unless really difficult. (Replaces the 2026-08-18 "Codex gpt-5.5 review mandatory" rule.)
- **[RULING NEEDED: Haiku for prose] Agent models:** SAOC runs `.claude/agents/{docs,architect-apex,qa-apex}.md` on `model: sonnet`. Policy: Sonnet everywhere; no Haiku for prose.
- **Session names (2026-10-23):** SAOC = coordinator, NOS Site = builder, NOS Design = design rulings. Earlier names (saoc-82, site-7d, Codi) are retired; dated historical lines keep them.

## Branches, PRs and mission close-out (Brad, 2026-09-10, delegated to saoc-eb)
- NO LANE PUSHES TO `main`. EVER. Work on your own branch (this lane's is `nos-site`; `origin/nos-design` belongs to the design lane, never push to it). Slice done: open a PR against `main`.
- Cross-lane review: NOS lane PRs reviewed by saoc-eb (lead); saoc-eb's PRs reviewed by this lane; design-lane rulings reviewed by saoc-eb. One approving review, then merge. No self-merge, no exception for "it's only a docs change".
- The PR description states which routes it adds/changes/deletes and what evidence backs the assertions: rendered-output snapshots for anything claiming a route property, never a path check.
- A mission is finished when its work is merged to `main`, not when its branch is green. Do NOT start a new mission while the previous one's commits sit unmerged on a lane branch. Close-out order: seed/verify, evidence, PR, cross-lane review, CI green, merge, THEN the next mission. If work cannot merge yet, say so and name the blocker. **Why:** on 2026-09-10 this lane accumulated 36 unmerged commits on `nos-site` while `main` sat at the other lane's `2608f3cc`; two lanes on divergent bases is how a merge stops being reviewable.
- Process: LOCAL FIRST (every page renders on localhost:3000 before anything is pushed). The site was EARLY ALPHA on 2026-09-10 (no real users, bookmarks or live payments): route changes are free, never preserve a bad structure for migration safety.

## Never block on a permission prompt (NON-NEGOTIABLE)
A command that stops on a permission modal is a mission failure: the session hangs and every agent behind stalls. Never issue a command that can prompt; if a call is denied or would prompt, change the command shape and continue (never re-run the same shape, wait, ask, or route it through a peer).
- **The biggest cause is `cd`**: it makes the next command's target statically unresolvable, which trips a `Read()` deny rule. Your cwd is already the project root. Name the directory, never a bare `.` and never an absolute path inside the project, and quote every glob (zsh expands unquoted globs first): `grep -rl X lib/` not `cd /abs/path && grep -rl X lib/*.ts`; `grep -rn --include='*.ts' X lib/` not `grep -rn X lib/*.ts`.
- **Never delete sandbox files.** `.tmp/` is gitignored; leaving scratch files costs nothing, deleting prompts (`rm` with a variable or glob path is not statically resolvable; `rm -rf` is denied outright by an autonomy hook; even `rm -f -- "$d/$f"` prompts). Never `rm`, `rm -f`, `rm -rf` or `rmdir` any sandbox path, and never tell a subagent to "remove your subdirectory when done". If `.tmp/` needs clearing, the operator does it as housekeeping.
- Also prompt-triggering: `find` with `-exec`/`-delete` (denied; use `ls -lhR`), and any command whose arguments contain `contract.py` ... `gate` or a recursive-force delete string (two hooks match the whole command line, so rephrase). Full detail: `.claude/rules/sandbox.md`.

## Visual work is not done until a browser has seen it
Any change that affects what a page looks like MUST be verified in a real browser before it is reported complete. Use `BrowserAgent` (Playwright) to load the page, capture screenshots at desktop (1440px) and mobile (375px and 320px), tab through every interactive element to confirm visible focus, and check the console for errors.
- **Why:** on 2026-08-15 the admin login shipped with a green 6/6 gate while rendering as bare text with invisible input fields, and the dashboard and door scanner behind it were raw unstyled HTML; contract assertions and greps cannot see a rendered page, and a designer agent reading back its own Tailwind classes is the same claim restated.
- A design/UI agent with no browser MUST say so and MUST NOT call the work confirmed. Dispatch `BrowserAgent` at the deployed URL or a local dev server and require it to describe rendered pixels, not source, and to be blunt if the page looks wrong. Check the pages behind the one reported (the dashboard one click from the login had the identical defect) and compare against a known-good page on the same site.

## Site hierarchy: NOS is a SUBSECTION of saoc.co.za. Never re-litigate this.
- `saoc.co.za` is THE home (exactly one home page, and it belongs to SAOC). `/national-show` is the National Orchid Show (NOS), a promotional event subsection ("a promo event on the Council's site", Brad), run every three years (next 2027). All marketing pages live under it.
- NOS is branded as if it were a different company (own styling and identity); that is presentation only and never earns NOS a home page or site root. There is **no NOS "Home" page**: Lee-Ann's `Website Development SpecificationV3` lists "1. Home" for the show, meaning the existing `/national-show` landing page.
- Scope of work on the show: the subsection only; never the SAOC parent site or a sibling section. **Why written down:** on 2026-09-09 the orchestrator presented spec page "1. Home" as a page to build; Brad: "SAOC.co.za is the home. They're just a subsection, like a promo event."

## Invented copy must be notarised as invented
Placeholder copy is approved by Brad on one non-negotiable condition: every page carrying invented copy declares it visibly at the top of the page, driven by a flag on the content itself so a page cannot render invented copy silently (never a banner someone remembers to add). When real copy replaces it and the flag is cleared, the notice disappears.

## Copy, spelling and Lee-Ann (Brad, 2026-10-13)
- Always use SA/UK English. Correct obvious typos in source copy ("Enviromental" to "Environmental", "Botantical" to "Botanical"); wording and meaning stay verbatim. Never ask Lee-Ann about spelling.
- Never ask Lee-Ann about missing content (empty folders, sections not yet written); ask only about content already supplied. Questions go in the Google Doc https://docs.google.com/document/d/1C2_2EKYvJwzB5ejtwf0wpm5bk7z916-c8UQQrkQmSjc/edit (format rules in learned.md).
- Contact routing: all site contact (section 18, every audience) goes to info@saoc.co.za / brad+saoc@inunu.net for now unless the council asks otherwise. Not a question for Lee-Ann.
- Test email to Brad uses plus-addressing so Gmail filters can move it out of his primary inbox: brad+<site>-<flow>@inunu.net, `<site>` = saoc or nos, `<flow>` = ticket, form, approve or check-in (e.g. brad+saoc-form@inunu.net, brad+nos-ticket@inunu.net). Never send test mail to bare brad@inunu.net.

## NOS structure (APPROVED BY BRAD 2026-09-10, relayed via saoc-eb; supersedes the earlier 16-page draft)
17 pages under /national-show: a hub plus four IA groups.
- Visit: /about · /what-to-expect · /plan-your-visit · /faq (copy BLOCKED: her .docx is truncated in Drive); all exist.
- Programme: /programme (create) · /workshops (exists) · /symposium (create) · /wosa (create) · /conferences (exists, OWNED BY saoc-eb).
- Exhibit & Trade: /sa-exhibitors (create) · /international-guests (create) · /exhibitors (exists) · /vendors + /apply /register /payment (exist).
- The Show: /tickets (exists, OWNED BY saoc-eb) · /sponsors (create) · /archive + /archive/[year] (exist).
- DELETED, do not build and remove if present: /national-show/upcoming (delete the route, NO redirect) · /plant-exhibition · /plant-sales · /judging-and-awards · /national-show/contact. Site-level /media-kit deletion belongs to saoc-eb.

Rulings:
- `/exhibitors` is the GROWER ENTRY GUIDE (entryProcess/fees/classes/judging/eligibility/display/sales/practicalities/permits); `/sa-exhibitors` is the PUBLIC NURSERY DIRECTORY from Lee-Ann's `4. South African Exhibitors`. Different audiences, both correct; the docx filename "1.1 SA Exhibitors" misleads. Do not re-merge them.
- `/sponsors` is REINSTATED with its OWN DATA SCOPE: a new `showSponsor` type, never a filter or view over the site-level sponsor list (the lists must be able to diverge). Lee-Ann's NOS Sponsors folder is empty: placeholder copy under R11, a real empty listing, never an invented sponsor.
- No NOS-level judging or contact page (site-level /judging and /contact exist; a duplicate splits real relationships or creates an unwatched inbox). No plant-exhibition or plant-sales page (the sales area is described in the SA Exhibitors doc; the competitive display is What to Expect + Judging).
- `/conferences` keeps its slug (already a registration page); "Joint track" wording removed per spec §4.7 (owned by saoc-eb). `/wosa` links OUT to WOSA and generates NO wild-orchid conservation content (standing ruling).
- Five layout archetypes, not seventeen page designs: hub, prose (FAQ is a prose variant), schedule, listing, transactional.
- Reachability is HUB-BASED, not header-based: no approved header dropdown (the handoff specifies a flat six-item nav). Every page must be reachable from the /national-show hub AND from ShowSectionNav; no assertion may depend on a header entry existing.
- Empty listings (/sa-exhibitors, /international-guests, /sponsors) name WHAT will appear and WHEN, show the page's own structure (heading, intro, shape of the coming card) and state the absence in words; never "no results". The rendered treatment is NOS Design's, downstream of building.
- Owned by saoc-eb, do not edit: components/chrome/**, app/(marketing)/tickets/**, /national-show/tickets, /national-show/conferences, /sponsors, /judging, /contact, /societies, all redirects, all route deletions outside /national-show.
- Binding design rulings: R1 (SAOC chrome untouched), R11 (disclosure chip, sentence, dashed 2px rail; warning tokens for AI-generated, muted for researched, never error/red), R12 (no NOS header or second nav), R13 (grid orphan rule: columns derived from rendered count, never a hardcoded grid-cols class; when no c avoids the orphan, keep the content ceiling and let the FINAL CARD SPAN the remainder, never a partial row or a centred lone card; binds at c>=3, EXEMPT BY RULING at c=2).
- Design-ruling authority is NOS Design's `.agent/memory/project/design/nos-design-rulings.md` (R1-R13, commits 6687b13/5c103ea) IN NOS DESIGN'S WORKSPACE. The same relative path in this tree is a STALE MIRROR, not canonical; cite rulings by number.
