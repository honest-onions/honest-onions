# Honest Onions — product requirements (v0, from interview 2026-10-11)

The product name is **Honest Onions**; `grapheaty` was the codename (see [Branding](#branding)).

Decisions marked **Settled** stand unless the user reopens them. Items marked **Open** are listed in [Open design gaps](#open-design-gaps).

## Positioning
- **Recipes as code.** Recipes are versioned, composable, typed dependency graphs, but most users never see that. They see a cooking experience that is calmer and more accurate than a flat list of steps.
- **Lichess model**, the same as Tactus (a sibling project in its own repository):
  - one flagship hosted instance, free and funded by donations;
  - self-hosting is possible but secondary;
  - licenses: AGPL-3.0-only app, MIT schema/SDK, CC0 public recipe and reference data (see [Licensing](#licensing-and-content)).
- **Beachhead (Settled): households first.** The first goal is to get the operator's family off Paprika. A public commons grows later on top of the same data model.
  - Day one is private-first, offline-capable, and family-shared.
  - A wiki/GitHub-style commons comes after.
- **Effort (Settled; revised 2026-12-19, roadmap D7):** a side project with heavy AI delegation, like Tactus. M0 runs now, in parallel with Tactus, as an autonomous agent loop limited by machines and credits rather than operator time.
- **TAM caveat:**
  - The addressable market is large, but recipe apps are crowded, free, and hard to monetize.
  - The differentiators appeal to a niche: engineers and Wikipedia-editor-level hobbyists. That niche is the contributor base.
  - The mass audience will only notice what the graph produces: focus mode, accurate timelines, smart mise-en-place, and shopping lists.
  - **Every pillar must pay off in plain UX, or it is just a hobby.**

## Pillars (the differentiators)
1. **First-class versioning:**
   - history, branches, forks, change requests ("PRs"), and merges;
   - sub-recipe dependencies are **pinned by default**, in a lockfile;
   - upstream updates arrive as suggestions;
   - floating is opt-in.
2. **Generality and composition:**
   - A multi-course meal is a recipe whose nodes are dishes.
   - Any inline step can be **extracted** into a sub-recipe, and a sub-recipe can be **inlined** back. These are refactors, like extract-function in code.
   - *Settled:* a step is not automatically a first-class versioned entity (option A in the interview). It gains its own identity only when it is extracted.
3. **The recipe is a DAG, not a list.**
   - Operations consume and produce typed intermediates.
   - Explicit edges remove ambiguity, as in "add the marinade" (meat? liquid? both?).
   - This unlocks:
     - accurate sequencing and timing;
     - resource conflict detection (oven, burners);
     - dependency visualization;
     - zooming from meal overview to step detail.
4. **Import, then refactor gradually.**
   - A traditional recipe imports into a valid, low-maturity graph (L0).
   - A refactor "linter" suggests improvements step by step. See [maturity levels](domain-model.md#maturity-levels).
5. **A DRY culture around Products and Implementations** (*Settled*).
   - Parents depend on an abstract **Product** ("whipped cream, soft peaks"), not on a specific recipe.
   - Each **Implementation** (by hand, in a stand mixer, in a blender) is a recipe that produces that Product. It has its own time, equipment, yield, and technique.
   - The parent decides which implementation to use, which version, and whether to pin or float.
   - A parent can buy the Product instead: store-bought stock vs homemade. Buying is a pin, not an Implementation ([domain model](domain-model.md)).
6. **Real units and scaling.**
   - Conversion facts live on the Product: "cups of chopped onion ↔ grams ↔ medium onions".
   - Yield loss lives on the Implementation.
   - The parent's demand sets the quantity it needs from each child.
   - Time can depend on quantity: constant, linear, or stepping up by batch capacity.
7. **Focus mode and real timing data.**
   - Topological scheduling lets the app show one step at a time without hiding parallel work.
   - Taps into and out of a step can record its real duration. This is opt-in.
   - That data feeds per-user and commons time estimates.
8. **Intelligent grouping:**
   - mise en place grouped by scale-taring and shared bowls;
   - container counts;
   - burner and oven concurrency;
   - missing implicit steps ("wash the spatula, it's needed again").
9. **First-class equipment.** Households declare what they own, e.g. N spatulas, 1 oven, 4 burners.

## v1 scope (Settled at interview; see gap G1 on scope risk)
- **Platforms:**
  - responsive web;
  - native iOS and Android (Expo), listed in the app stores;
  - **offline-first**, with the full library on the device.
- **Paprika floor:**
  - a family-shared library;
  - URL import (schema.org JSON-LD);
  - **Paprika export import** (`.paprikarecipes`);
  - scaling and unit conversion;
  - timers;
  - grocery list;
  - meal planner;
  - pantry;
  - photo/OCR import (a cookbook page).
- **Also in v1** (they were not marked "out" at the interview; flagged in G1):
  - nutrition;
  - voice control;
  - video per step.
- **Editor:** WYSIWYG is required. The DSL/AST is never required reading for users.
- **Locale:** English only, with US customary and metric units both first-class.
- **Scheduling:**
  - single cook, with equipment constraints: burners, oven temperature and capacity, containers, and cleaning;
  - multiple cooks later.
- **Collaboration:** no live co-editing of recipes. Collaboration works like git: branches and merges (see G4 on shared lists).
- **AI:**
  - The operator's budget pays for imports and conversion.
  - Each user has a fair-use quota; patrons get higher quotas.
  - Every vendor sits behind an adapter, and self-hosting defaults to open-weight models.
- **Timing telemetry:**
  - opt-in and private by default;
  - an anonymized aggregate feeds commons time estimates.

## v2+ backlog (track, don't build in v1)
- Cost and price tracking
- Grocery delivery integration
- Social features: follow, comments, ratings
- Ads (would need a reasoned change to the Lichess positioning)
- Assigning work across multiple cooks
- Live shared Cook sessions (family devices following one Cook's progress and timers)
- Import from social video (TikTok, Reels, YouTube)
- Multilingual support and translation of commons content
- A public commons with SEO-rendered pages, curation, and moderation tooling
- A commercial-scale fork workflow (batching, new equipment)

## Content, scraping, and legal
- **Correction to an interview premise:** "Recipes cannot be copyrighted" is only partly true. Treat the following as the working model until a lawyer confirms it (see G2):
  - **Not protected (US):**
    - ingredient lists;
    - quantities;
    - the bare facts of a procedure.
  - **Protected:**
    - expressive prose (headnotes, stories, and arguably vivid instructions);
    - photos and video;
    - arguably the selection and arrangement of a compilation.
  - **Other constraints:**
    - the **EU sui generis database right**, which applies to substantial extraction from EU-hosted collections;
    - site **terms of service and anti-bot measures** (a contract claim, not copyright);
    - **reputation:** food bloggers are openly hostile to aggregators. Since the generative-AI answer boxes arrived, this is a live grievance.
- **Settled posture:**
  - **User-initiated imports** keep the original text in the user's private library, the way Paprika and every other app does. They are private by default and can be shared within the household.
  - **Bulk crawl is index-only:**
    - Store the URL, title, parsed ingredient facts, a fingerprint, and crawl metadata.
    - Store **no instruction prose and no images**.
    - The index helps users find the original. It's a search pointer.
    - Obey robots.txt, crawl politely, and honor opt-out requests.
  - **Publishing to the commons** requires a refactor to at least L2 and paraphrased prose. A human must take the publish action. Provenance is mandatory and shown as attribution. This is a platform norm: CC0 doesn't require attribution downstream.
  - **Narrative prose** (origin stories, headnotes) is always dropped from published content.
  - **Instructional non-recipe prose** (variations, substitutions, make-ahead notes, sourcing) is paraphrased, then folded into the data model as alternatives, hold windows, and product notes.
  - **Provenance** is recorded per node, not just per recipe: which source span produced it, the source URL and author, and the retrieval date.

## Licensing and content
- **App and servers** use AGPL-3.0-only. See the [license map](../README.md#license).
- **Specification text** uses CC BY 4.0. **Schema, SDK, conformance data and format converters** use MIT. Other apps should be able to adopt the format freely. That is how it becomes a de facto standard.
- **Engines:** MPL-2.0 (*Settled*, roadmap D5). See [technical-design](technical-design.md) ADR-008.
- **Public recipe data:** **CC0** (*Settled* 2026-10-11; replaces CC BY-SA 4.0). This is the Lichess model: Lichess publishes its game database under CC0. The moat is the community and the service, not the license.
  - Attribution is a platform norm, shown through provenance, not a legal condition.
  - Content that must stay share-alike (e.g. Wikibooks Cookbook, CC BY-SA) can't be published to the commons. It can be linked to, or imported privately.
- **Reference data** (Products, conversion facts, equipment types): **CC0**. **Technique lexicon:** CC BY 4.0. See [technical-design](technical-design.md) ADR-008.
- **Private recipes:** owned by the user. The ToS grants only the licenses needed to operate the service, plus a CC0 dedication on an explicit publish action.
- **Relicense clause in the data contributor terms** (*Settled* 2026-10-11): contributors also grant the operator the right to relicense their contributions under any other free and open license, as in the OSM contributor terms.
  - Why: OSM's 2012 move from CC BY-SA to ODbL had to drop data from contributors who didn't agree.
  - Code contributions are covered by the CLA instead.
- **App stores and the CLA (G3):** *Settled* (roadmap D2).
  - **App store distribution vs AGPL:** an AGPL §7 additional permission ([LICENSE.app-store](../LICENSE.app-store), applied) and a CLA. The CLA must be adopted **before the first outside contribution** ([#77](https://github.com/richard-berg/honest-onions/issues/77)).
  - A CLA also keeps relicensing or sale possible, which addresses the interview concern about selling the project later. Tactus should adopt the same.

## Sunset protocol
*Settled* 2026-10-11 (D4). This is a commitment made up front, so users and contributors are never stranded.
1. **Notice:** the hosted instance gives **at least 90 days' notice** before shutting down, in the app and by email.
2. **Export:** throughout the notice period and afterwards, every user can export everything: the native format with full history, schema.org JSON-LD, and Cooklang. Export already works at any time (pillar 1).
3. **Commons:** a full dump of the public recipe data and reference data (CC0) and the Technique lexicon (CC BY) is deposited in a durable archive, e.g. Zenodo or the Internet Archive, with a DOI.
4. **Code** stays available in the public Honest Onions repository. Archive it with a clear status note and retain the package licenses (ADR-015).
5. **Handoff:** if a credible maintainer or organization offers to continue the hosted instance, prefer a handoff to shutting down. The CLA makes relicensing to them possible.

## Branding
- **Settled (2026-10-11): the name is Honest Onions.**
  - **Domains:**
    - honestonions.org is canonical and **owned** (bought 2026-10-11). It fits the Lichess and donation posture: "honest" with no commercial motive.
    - honestonions.com redirects to it.
    - honestonions.app is optional, for deep links and short links.
    - Defensively register honestonion.org and honestonion.app. The singular .com has been registered by someone else since October 2025, with expiry in October 2027; watch it in case it lapses.
  - **Forms:**
    - The brand is plural: "Honest Onions". Use a singular verb, as with "Whole Foods is".
    - The **Honest Onion** (singular) is the mascot.
    - Code, the CLI and the file extension use `hon`. Never use "HO", "Onions" or bare "Honest" as the short form.
    - The npm scope is `@honestonions`, because `@hon` is already taken on npm.
    - The recipe format id is the vendor-neutral `recipe-graph/<version>`, independent of the app name (ADR-015), so that other apps can adopt it.
  - **Fallback:** Seventh Clove.
  - **Baker gap:** use laminated dough as secondary imagery, e.g. a croissant cross-section beside the onion rings. The timing-honesty promise covers baking too: hidden overnight chills, proofing "until doubled", and nonlinear scaling.
  - **⚠️ Open:** Richard's review of the [preliminary name search](#preliminary-name-search) ([#90](https://github.com/richard-berg/honest-onions/issues/90)) and the price of each domain at registration ([#91](https://github.com/richard-berg/honest-onions/issues/91)).
  - **Renamed 2026-10-11:** the repo, folder, packages and fixtures moved from the codename `grapheaty` (roadmap R9).
- **Owned domains (pre-decision):** grapheaty.com and sporkanddagger.com.
- **Constraint when naming:** the general audience doesn't care about graph theory, so the name should sell calm and accurate cooking, not data structures. Nerd puns can live in sub-brands, e.g. the CLI or the format name.
- When naming, check trademarks in class 9/42 and app-store collisions. "Fork"-based names are crowded (Forkable, forkify, Recipe-Fork…).
- **Naming filter (2026-10-11):**
  - The name should be a playful cook's in-joke in the style of "doublethegarlic", which the user wanted but which was long taken.
  - It should be a **noun compound with no verb**. Verbs blur into ordinary sentences and recipe advice.
  - It must not be an existing culinary term.
  - It must be spellable after hearing it once.
  - It needs clean short forms for both fans and code.
  - It must appeal to bakers as well as savory cooks.
  - Short single words are exhausted: every one checked was taken on .com and .org.
- **Shortlist (historical).** Both names were unregistered on .com, .org and .app as of 2026-10-11 (an RDAP check only, before price, premium or trademark checks).
  1. **Honest Onions** (chosen):
     - It's the catchiest. "Honest ___" is an unexpected pairing, which makes it memorable.
     - "Honest" is the brand promise: real cooking times, real quantities, visible history. It also mocks recipes that understate how long onions take to caramelize.
     - The onion cross-section works as the visual identity. Concentric rings suggest layers (sub-recipes) and growth rings (history). "Onion architecture" is a bonus nod for developers.
     - Risk: a folksy tone. Counter it with a sleek secondary identity: a lowercase geometric wordmark in monochrome.
     - Short forms: people say the full name. Code, the CLI and the file extension use `hon`.
     - Avoid "HO" (slang), "Onions" (The Onion; Tor onion routing) and bare "Honest" (see [The Honest Company and Honest Tea](#selected-records-for-richard)).
     - Gap: the mascot is savory.
  2. **Seventh Clove:**
     - It passes every filter and sorts well alphabetically. The joke: "the recipe said one clove."
     - Short forms: "7C" / `clove`.
     - It's bland and savory-only.
- **Rejected:**
  - **Double the Butter:** it's an imperative phrase that matches common baking advice and searches. People would shorten it to "Double Butter", but doublebutter.com is a Denver furniture store. "DTB" has slang meanings, and `.dtb` is the Linux device-tree file extension.
  - **Onion Hour:** feels random, and onions aren't polarizing enough.
  - **Daughter Sauce:** a real culinary term. "DS" collides with Nintendo DS, data science and design systems.
  - **Extra Clove / Spare Clove:** ordinary recipe phrases.
  - **Garlic Orchard:** "GO" collides with the Go language.
  - **Roux Grove:** fails the hear-once spelling test.
  - **Honest Butter / Honest Honey:** too predictable after "Honest", so too folksy.

### Preliminary name search

**2026-12-27 · ⚠️ R9 remains open.** Neither register returned the proposed name or mascot in classes 9 or 42. No matching title surfaced in the US store results. **Honest Cooking Kitchen** is the closest app found. It shares the first word, audience and recipe tools. **HONEST GREENS** and **HONEST ABOUT INGREDIENTS** also pair “Honest” with food-related software.

#### Search coverage

The common search terms were `Honest Onions`, `Honest Onion`, `HonestOnions`, `HonestOnion` and `The Honest Onion`. Counts include unrelated results.

- **[USPTO Trademark Search](https://tmsearch.uspto.gov/) (2026-12-27).** US federal marks, live and dead. `CM:"<term>" AND IC:(009 OR 042)` returned no results for any of the five terms. Neither did `CM:(honest* AND onion*)` or `CM:honestonion*` with the same classes. Also checked `Honest Cooking`, `Honest Greens`, `Honest Label Foods`, `The Honest Company` and `Honest Tea`, including `CM:honest` with `ON:"the honest company"` or `ON:"honest tea"` and an all-class search for `Honest Tea`. Broadened to `CM:honest` with `GS:(recipe* OR cooking)` and, for live marks, `GS:(food OR nutrition OR meal OR recipes OR kitchen OR cooking)`.
- **EUIPO eSearch plus (2026-12-27).** All-class searches returned zero trade marks for [plural](https://euipo.europa.eu/eSearch/#basic/1+1+1+1/100+100+100+100/Honest%20Onions), [singular](https://euipo.europa.eu/eSearch/#basic/1+1+1+1/100+100+100+100/Honest%20Onion) and the other three forms. Also checked `Honest Cooking`, `The Honest Company`, `Honest Co` and `Honest Tea`. The class filter returned unrelated classes. To identify marks in class 9 or 42, we checked the Nice classes displayed on all 294 [records with Honest in the name](https://euipo.europa.eu/eSearch/#advanced/trademarks/1/100/n1=MarkVerbalElementText&v1=Honest&o1=AND&c1=CONTAINS&sf=ApplicationNumber&so=asc), including international registrations designating the EU.
- **Apple App Store (2026-12-27).** US software catalog, limit 50 per query. [Plural](https://itunes.apple.com/search?term=Honest%20Onions&entity=software&country=us&limit=50) and [singular](https://itunes.apple.com/search?term=Honest%20Onion&entity=software&country=us&limit=50) returned 1 and 2 apps, with 7, 7 and 5 for the remaining terms in order. Both surfaced [Sassy Onion](https://apps.apple.com/us/app/sassy-onion/id6762931159) (SASSY ONION INC., Food & Drink), a restaurant ordering app.
- **Google Play (2026-12-27).** US English, Apps, first page. [Plural](https://play.google.com/store/search?q=Honest%20Onions&c=apps&hl=en&gl=US) and [singular](https://play.google.com/store/search?q=Honest%20Onion&c=apps&hl=en&gl=US) each returned 30 listings, including onion browsers and VPNs. Both joined forms explicitly returned no results. `The Honest Onion` returned 30 listings.
- **Additional searches in both stores** included `Honest Onions Recipes`, `Honest Food` and `Honest Recipes`. The last query returned Kalle Bergman's **Honest Cooking Kitchen** on [Apple](https://apps.apple.com/us/app/honest-cooking-kitchen/id6753175603) and [Google Play](https://play.google.com/store/apps/details?id=com.honestcooking.honest_cooking). Both Food & Drink listings advertise recipe search, shopping lists and guided cooking. Features are from the listings only.

#### Selected records for Richard

| Listed mark and owner | Status and overlap on 2026-12-27 |
|---|---|
| HONEST GREENS · Honest Greens Barcelona, S.A.U. | [EU 017084641](https://euipo.europa.eu/eSearch/#details/trademarks/017084641) registered for food and ordering publications (9), software development and hosted order management (42). Similar “Honest + vegetable” name. Its Food & Drink apps [Honest Greens](https://play.google.com/store/apps/details?id=com.srhonestgreen) and [Hg - Eat Real](https://apps.apple.com/us/app/hg-eat-real/id1236188773) focus on restaurant orders. |
| HONEST ABOUT INGREDIENTS · Transparency Initiative, LLC | [US 98374822](https://tsdr.uspto.gov/#caseNumber=98374822&caseSearchType=US_APPLICATION&caseType=DEFAULT&searchType=statusSearch) registered, [EU 019055203](https://euipo.europa.eu/eSearch/#details/trademarks/019055203) withdrawn. The class 9 app explains ingredients to shoppers by reading labels. Honest Onions also presents ingredient information to cooks. |
| THE HONEST CO. THE HONEST CO. · The Honest Company, Inc. | [US 86788804](https://tsdr.uspto.gov/#caseNumber=86788804&caseSearchType=US_APPLICATION&caseType=DEFAULT&searchType=statusSearch) registered, [EU designation 1281277](https://euipo.europa.eu/eSearch/#details/trademarks/W01281277) removed from the register. The class 9 apps cover family information and shopping, a different use of mobile software. [HONEST OMNI-ANALYTICS](https://tsdr.uspto.gov/#caseNumber=90449028&caseSearchType=US_APPLICATION&caseType=DEFAULT&searchType=statusSearch) (US, class 42 business analytics software) was abandoned. |
| HONEST TEA · Honest Tea, Inc. | [US 86179374](https://tsdr.uspto.gov/#caseNumber=86179374&caseSearchType=US_APPLICATION&caseType=DEFAULT&searchType=statusSearch) registered for tea drinks (30), [EU 005134507](https://euipo.europa.eu/eSearch/#details/trademarks/005134507) registered for food, beverages and hospitality (30, 32, 43). The [expired EU HONEST TEA REAL TEA . REAL TASTE . HONEST . T COMMUNITY GREEN design](https://euipo.europa.eu/eSearch/#details/trademarks/002511343) covered cafés and restaurants in class 42. The overlap is food branding. |
| EAT HONEST, EAT BEAUTIFUL · Food Feedback, Inc. | [US 86046621](https://tsdr.uspto.gov/#caseNumber=86046621&caseSearchType=US_APPLICATION&caseType=DEFAULT&searchType=statusSearch) and [FOOD FEEDBACK EAT HONEST, EAT BEAUTIFUL](https://tsdr.uspto.gov/#caseNumber=86046662&caseSearchType=US_APPLICATION&caseType=DEFAULT&searchType=statusSearch) both cancelled. Class 9 software for sharing and discussing meals and cooking overlaps directly with recipe communities. |
| FD FARMERS DIRECT HONEST COFFEE · FarmersDirect Holding B.V. | [EU 018429417](https://euipo.europa.eu/eSearch/#details/trademarks/018429417) registered. Class 9 includes mobile apps, messaging and online shopping software. The name pairs “Honest” with a food product. |
| HONEST LABEL FOODS · Honest Label Foods, LLC | [US 85190811](https://tsdr.uspto.gov/#caseNumber=85190811&caseSearchType=US_APPLICATION&caseType=DEFAULT&searchType=statusSearch) cancelled, [EU designation 1086602](https://euipo.europa.eu/eSearch/#details/trademarks/W01086602) removed. Class 9 software for looking up and contributing product data. |
| ONION OBSESSION · Peri & Sons Farms, Inc. | [US 97259667](https://tsdr.uspto.gov/#caseNumber=97259667&caseSearchType=US_APPLICATION&caseType=DEFAULT&searchType=statusSearch) registered. Found via `CM:(onion OR onions) AND IC:(009 OR 042) AND GS:(recipe* OR cooking OR meal* OR ingredient*)`. Its class 9 downloadable recipe newsletters share “Onion” and the cooking audience. |

**⚠️ Limits and domain decision ([#91](https://github.com/richard-berg/honest-onions/issues/91)).** These public results cannot establish legal clearance or reserve a store title. EU member states’ national registers, unregistered uses, phonetic and logo similarities, and other storefronts remain unchecked. Ranked results can change. Richard retains naming and legal decisions, including whether to consider Seventh Clove (unscreened). For both singular and plural domains, weigh the cooking app and food marks above separately from availability and price.

## Open design gaps
- **G1. v1 scope is far too large for a hobby project.**
  - **What it adds up to:**
    - the Paprika floor;
    - six new engines: graph, versioning, units, scaling, scheduler, linter;
    - native apps;
    - offline-first;
    - OCR;
    - nutrition;
    - voice;
    - video.

    That isn't a v1; it's a roadmap.
  - The **original proposal** included a PWA for M0 and suggested deferring voice and video per step unless a cheap way to support them emerged. Video adds storage and egress costs.
  - **Scope settled by [roadmap D1](roadmap.md#decision-log) (2026-10-11)**
    - **M0 "dogfood"** covers an online-only [web client](https://github.com/richard-berg/honest-onions/issues/103) for one household, Paprika and URL import, LLM conversion to L2 with review, the library, recipe view, scaling, focus mode with the scheduler and a grocery list.
    - **v1.0 store launch** groups the remaining v1 features, including native apps and offline access. **v1.x** includes voice and video per step.
  - **Continuous development (roadmap D13, 2026-12-26, [#177](https://github.com/richard-berg/honest-onions/issues/177))**
    - Family use provides ongoing feedback. File individual problems as they arise, with the affected workflow and steps to reproduce them.
    - Milestones group features we'd like to release together. Independent work can start and land across milestones once its prerequisites are met. No trial period, alpha sign-off, coordinated release or completed milestone is required. External actions still need separate authorization.
- **G2. Legal review** ([#88](https://github.com/richard-berg/honest-onions/issues/88), [#89](https://github.com/richard-berg/honest-onions/issues/89)) of the crawl posture, EU database right, ToS (including the CC0 publish dedication and the relicense clause), and the paraphrase-and-publish flow. Get a cheap, scoped consult before crawling anything at scale. The questions are in [legal-posture.md](legal-posture.md).
- **G3. Licensing:** *Settled* (roadmap D2): a CLA plus an AGPL §7 app-store permission. Tactus should follow.
- **G4. Shared mutable household state** ([#105](https://github.com/richard-berg/honest-onions/issues/105)).
  - Grocery lists, pantry, and meal plans are edited concurrently, e.g. two people in a store, so they need near-real-time sync.
  - Git-style branch and merge is wrong for them.
  - **Settled** in [ADR-005](technical-design.md#adr-005-two-sync-models-settled). Keep M0 online-only. Base offline household sync on server-ordered changes to individual fields. For example, a phone can tick an item while a tablet renames it, and both changes survive. Revisit the [prototype's limits](research/household-sync.md) before an offline release.
- **G5. Cold start of the commons** ([#54](https://github.com/richard-berg/honest-onions/issues/54)).
  - DRY only pays once canonical Products exist.
  - **Hypothesis:** usage follows a Zipf curve. A few hundred Products ("onion, diced", "garlic, minced", "butter, softened", "whipped cream, soft peaks") cover most recipe intermediates.
  - Validate this with corpus analysis (R3, [#54](https://github.com/richard-berg/honest-onions/issues/54)).
  - First run (2026-12-22, *Proposed*): not supported on 263 recipes, where 80% of uses takes 1087 base × state names, or 479 base foods ([conversion spike](research/conversion-spike.md#intermediate-products-and-the-zipf-test-g5-54)).
- **G6. LLMs undercut the curated-DAG value** ([#49](https://github.com/richard-berg/honest-onions/issues/49), [#99](https://github.com/richard-berg/honest-onions/issues/99)).
  - Competitors (KitchenCadence) already convert a URL into an overlap-aware plan at import time.
  - **Our answer:**
    - LLM conversion is the *importer*, not the product.
    - What persists:
      - human corrections, versioned;
      - real timing data;
      - DRY sub-recipes that improve everywhere they're used;
      - household equipment and preferences;
      - reproducibility, since the same version gives the same plan.
  - The day-one auto-conversion still has to be good enough to compete with those apps.
- **G7. Readability under composition** ([#34](https://github.com/richard-berg/honest-onions/issues/34)).
  - Transcluding "sweat onions" into a parent must read naturally ("sweat the onions and celery in the Dutch oven"). That needs parameterized child prose and a renderer that compiles to a flat, printable recipe.
  - Over-DRY is also a risk, the "left-pad problem". Commons norms should discourage trivial extractions.
- **G8. Scaling non-linearity** ([#5](https://github.com/richard-berg/honest-onions/issues/5)).
  - Problem areas: baking chemistry, pan geometry and bake time, seasoning, and discrete units (eggs).
  - **v1:** linear by default, with rules declared by the child (fixed, step-function, round to a practical unit) and warnings. Make no accuracy promises for baking scale-ups.
  - **Pan geometry, v1** (*Settled* by the operator 2026-10-31, [#5](https://github.com/richard-berg/honest-onions/issues/5)): advisory. The app warns when the batter scale doesn't fit the pans and suggests the area-matched scale; the cook confirms. It never changes pans or bake time.
  - **Numbers a cook sees** (*Settled* by the operator 2026-10-31, #5): only halves, thirds, quarters, and eighths, or a rounded percentage ("scale down about 15%"), never a figure like 27/32. See [domain model › Units](domain-model.md#quantities-units-and-scaling).
- **G9. Equipment entry burden** ([#110](https://github.com/richard-berg/honest-onions/issues/110)). Users won't enter an inventory. Offer kitchen profile templates ("typical US apartment kitchen") with quick edits, and infer from Cooks where possible.
- **G10. Timing-model data sparsity** ([#111](https://github.com/richard-berg/honest-onions/issues/111)).
  - Per-user models need a lot of data.
  - **v1:** a commons prior × a per-user speed multiplier, with Bayesian shrinkage.
  - Off-app distraction shows up as outliers, so use robust estimators.
- **G11. Hands-free in the kitchen** ([#101](https://github.com/richard-berg/honest-onions/issues/101), [#116](https://github.com/richard-berg/honest-onions/issues/116)). Tapping to time steps conflicts with messy hands. Voice is in v1 per the interview, but see G1. The alternatives are large tap targets, a knuckle-friendly "next" area, and possibly proximity or gesture input.
- **G12. Meal planner = planned Cooks.** *Settled* (roadmap D3): a planner entry *is* a Cook with a scheduled serve time. See [domain-model](domain-model.md).
- **G13. Product taxonomy design** ([#58](https://github.com/richard-berg/honest-onions/issues/58)).
  - Is "diced onion" a specialization of "chopped onion"?
  - How are states (raw, chopped, sweated) composed?
  - How does it map to USDA FoodData Central foods?
  - This is the hardest data-modeling problem and the biggest risk to DRY.
  - *Proposed* (driver 2026-12-22): independent state dimensions, and no implied satisfaction between values. See [domain model › Product › State algebra](domain-model.md#product-the-interface).
