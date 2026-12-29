import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { flushSync } from "react-dom";
import { Link, useBlocker, useLocation, useNavigate, useParams } from "react-router";
import type { Schemas } from "../api/client.ts";
import { useApi } from "../api/context.ts";
import { useLoad } from "../api/useLoad.ts";
import { recipePath } from "../recipe-path.ts";
import { Loaded } from "../ui/loaded.tsx";
import { Page } from "../ui/page.tsx";
import { CAPTURE_HEADER, PageCapture } from "../ui/page-capture.tsx";
import { PageReview, type PageReviewDraft } from "../ui/page-review.tsx";

const REVIEW_HEADER = "X-Page-Review-Scope";
const PRIVATE_REQUEST = { mode: "same-origin", redirect: "error", cache: "no-store" } as const;

function pageScope(response: Response, header: string) {
  const scope = response.headers.get(header);
  return scope && /^[a-f0-9]{64}$/u.test(scope) ? scope : undefined;
}

/** Remove private markup before the browser can freeze this document. A restored
 * visit mounts a fresh reader, even when the browser delivers only pageshow. */
function usePageVisit() {
  const [visit, setVisit] = useState<number | null>(0);
  const { pathname } = useLocation();
  const [destination, setDestination] = useState(pathname);

  // The router can leave and return before React commits either navigation. Unmount the
  // reader on departure, including its capture or review form, without blocking the route.
  useBlocker(({ currentLocation, nextLocation }) => {
    if (currentLocation.pathname !== nextLocation.pathname) {
      flushSync(() => {
        setDestination(nextLocation.pathname);
      });
    }
    return false;
  });

  useLayoutEffect(() => {
    function hide() {
      flushSync(() => {
        setVisit(null);
      });
    }
    function show(event: PageTransitionEvent) {
      if (!event.persisted) return;
      flushSync(() => {
        setVisit((previous) => (previous ?? 0) + 1);
      });
    }
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", show);
    return () => {
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", show);
    };
  }, []);
  return destination === pathname ? visit : null;
}

export function CookbookImports() {
  const visit = usePageVisit();
  return visit === null ? null : <PendingReviews key={visit} />;
}

/** Pending reviews remain available even if local capture is disabled. */
function PendingReviews() {
  const api = useApi();
  const [unavailable, setUnavailable] = useState(false);
  const load = useLoad(
    useCallback(
      async (signal: AbortSignal) => {
        const { data, response } = await api.GET("/api/v1/imports/reviews", {
          signal,
          ...PRIVATE_REQUEST,
        });
        if (response.status !== 200 || !Array.isArray(data)) return { response };
        return { response, data: { pending: data, scope: pageScope(response, CAPTURE_HEADER) } };
      },
      [api],
    ),
  );
  if (unavailable)
    return <p role="alert">Page capture is unavailable or your account changed. Reload Import to check.</p>;
  if (load.state === "failed" && load.status !== 404) {
    return <p role="alert">Couldn't check for cookbook pages to review. Reload to try again.</p>;
  }
  if (load.state !== "ready") return null;
  const { pending, scope } = load.data;
  return (
    <>
      {scope && typeof crypto.randomUUID === "function" && (
        <PageCapture
          key={scope}
          scope={scope}
          onUnavailable={() => {
            setUnavailable(true);
          }}
        />
      )}
      {pending.length > 0 && (
        <section aria-label="Cookbook pages">
          <h2>Cookbook pages to review</h2>
          <ul>
            {pending.map(({ id, title, kind, retrieved }) => (
              <li key={id}>
                <Link to={`/import/pages/${encodeURIComponent(id)}`}>{title}</Link> ({kind === "pdf" ? "PDF" : "photo"},{" "}
                {retrieved})
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}

export function ImportReviewPage() {
  const id = useParams().importId ?? "";
  return (
    <Page title="Review cookbook import">
      <ReviewVisits key={id} id={id} />
    </Page>
  );
}

type Edits = { scope: string; draft: PageReviewDraft };

function ReviewVisits({ id }: { id: string }) {
  const visit = usePageVisit();
  const edits = useRef<Edits | undefined>(undefined);
  return visit === null ? null : <Review key={visit} id={id} edits={edits} />;
}

function Review({ id, edits }: { id: string; edits: RefObject<Edits | undefined> }) {
  const api = useApi();
  const navigate = useNavigate();
  const [added, setAdded] = useState<Schemas["ImportRecipe"]>();
  const [unavailable, setUnavailable] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const load = useLoad(
    useCallback(
      async (signal: AbortSignal) => {
        const { data, response } = await api.GET("/api/v1/imports/{id}/review", {
          params: { path: { id } },
          signal,
          ...PRIVATE_REQUEST,
        });
        if (response.status !== 200 || !Array.isArray(data)) return { response };
        // Older servers have no scope. Never carry edits between visits without a match.
        const scope = pageScope(response, REVIEW_HEADER);
        if (!scope && response.headers.has(REVIEW_HEADER)) return { response };
        const draft = scope && scope === edits.current?.scope ? edits.current.draft : undefined;
        return { response, data: { pages: data, scope, draft } };
      },
      [api, id, edits, attempt],
    ),
  );
  if (unavailable) return <p role="alert">The review or your account changed. Reload Import to check.</p>;
  if (load.state === "failed" && (load.status === 0 || load.status >= 500))
    return (
      <p role="alert">
        Couldn't check this review.{" "}
        <button
          type="button"
          onClick={() => {
            setAttempt((current) => current + 1);
          }}
        >
          Try again
        </button>
      </p>
    );

  return (
    <Loaded
      load={load}
      failure={(status) => (status === 404 ? "This import is no longer waiting for review." : undefined)}
    >
      {({ pages, scope, draft }) => (
        <>
          <PageReview
            pages={pages}
            draft={draft}
            onDraft={(updated) => {
              edits.current = scope && updated ? { scope, draft: updated } : undefined;
            }}
            onSave={async (lines, signal) => {
              const { data, response } = await api.POST("/api/v1/imports/{id}/review", {
                params: { path: { id }, header: scope ? { [REVIEW_HEADER]: scope } : {} },
                body: [...lines],
                signal,
                ...PRIVATE_REQUEST,
              });
              signal.throwIfAborted();
              if ([401, 403, 404, 409].includes(response.status)) setUnavailable(true);
              if (!response.ok || !data) throw new Error("Review was not saved");
              setAdded(data);
            }}
            onCancel={() => {
              edits.current = undefined;
              void navigate("/import");
            }}
          />
          {added && (
            <p>
              Imported <Link to={recipePath(added.ref)}>{added.title}</Link>.
            </p>
          )}
        </>
      )}
    </Loaded>
  );
}
