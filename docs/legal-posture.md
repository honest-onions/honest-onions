# Legal consult brief (G2)

For counsel and the operator preparing for legal review.

**Status: Proposed** ([#88](https://github.com/richard-berg/honest-onions/issues/88)). Questions for a lawyer; nothing here is legal advice, and no lawyer has reviewed our posture. Answers get recorded here ([#89](https://github.com/richard-berg/honest-onions/issues/89)).

**The project.** Honest Onions is a free and open source recipe app (AGPL-3.0 server and apps; MPL-2.0 and MIT libraries), maintained by one individual in the US. Users keep a private recipe library. Later they can publish recipes to a public commons under CC0. Today it serves one household: there is no public service, publish action, or crawler.

**Wanted, in priority order:** questions 1–4 (they gate crawling and publishing), then 5, then 6 and 7.

## 1. Private user imports

**Posture.** A user imports a page, app export, or (later) a photo of a cookbook. We keep the original text in that user's private library, visible to their household. Our server sends it to a third-party LLM to structure it.

**Questions.** Is storing, converting, and sharing within a household defensible for a hosted service? Does the LLM processing change that? Do a source site's terms of service bind us when we fetch one page at the user's request?

**If no.** Store only structured facts and a link, or keep originals only on the user's device.

## 2. Paraphrase and publish

**Posture.** We treat ingredient lists, quantities, and bare procedural facts as unprotected in the US, and prose, photos, and arguably selection and arrangement as protected. Publishing requires a human action, a recipe restructured into our typed graph, rewritten prose (no verbatim sentences; headnotes and stories dropped), our own or openly licensed media, and provenance naming the source. An LLM may draft the rewrite.

**Questions.** Is a recipe rewritten this way free enough of the source to dedicate under CC0? What similarity test should we apply? Does publishing many recipes from one cookbook or site create a compilation claim? Does naming the source help or hurt?

**If no.** Publish only original recipes, or require the source's permission.

## 3. Crawl index (not built)

**Posture.** Index only: URL, title, parsed ingredient facts, a fingerprint, and crawl metadata. No instruction prose and no images. We obey robots.txt, rate-limit, identify ourselves, honor opt-outs, and send users to the original.

**Questions.** Is this safe under US copyright and contract law (terms of service, anti-bot measures)? Are titles and ingredient lists safe to store and show? What must the opt-out process do?

**If no.** Index only sites that permit it, or only pages our users have imported, or drop the index.

## 4. EU database right

**Posture.** We assume the sui generis right (Directive 96/9/EC) can reach systematic extraction from EU-hosted recipe collections even where each recipe's facts are free. We have no rule for it yet beyond the index-only limits above.

**Questions.** Does it apply to a US operator indexing or importing from EU sites? Do the crawl index, or many users each importing from one site, count as substantial or repeated and systematic extraction? Does it affect taking facts into our CC0 data?

**If no** (we are exposed). Exclude EU-hosted sites from the crawl, or cap how much we take from any one source.

## 5. Terms for public submissions

**Posture.** Drafts, not in force: [data contributor terms](legal/data-contributor-terms.md) (CC0 dedication on publish, CC BY 4.0 for the Technique lexicon, and a right to relicense under any other free and open license) and a [CLA](legal/cla.md) for code.

**Questions.** Are the CC0 dedication plus relicense grant enforceable, including where moral rights cannot be waived? Is a click at publish enough assent? What else must the service's terms of use contain (DMCA agent and takedown, minimum age, privacy)? Should an entity, not an individual, be the counterparty, and under which governing law?

**If no.** Revise the drafts before the first outside contribution, and form an entity before public launch.

## 6. Open Food Facts next to CC0 data

**Posture.** Open Food Facts (database under ODbL) stays a separate dataset, joined to our CC0 Products by ID, never merged.

**Question.** Under ODbL §4.5, is this a Collective Database, so share-alike doesn't spread to our data? Or does our ID mapping or a joined API response make a Derivative Database or Produced Work with its own duties?

**If no.** License the mapping under ODbL, or don't use Open Food Facts.

## 7. UCUM (low priority)

**Posture.** We write measurement units as UCUM codes, unmodified, in our own quantity grammar, with our own unit table and NIST conversion factors. We ship no UCUM files. We read [the license](https://ucum.org/license) (§1.3, §2) as allowing software that interoperates with an unmodified UCUM.

**Question.** Does a unit lexicon that maps to UCUM codes, alongside our own named units (clove, pinch), count as "a different standard" the license forbids?

**If no.** Use our own unit IDs and map to QUDT (CC BY 4.0). This changes the recipe format, so we want the answer before the format is widely adopted.

## Background for the content questions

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

## Brand review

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
