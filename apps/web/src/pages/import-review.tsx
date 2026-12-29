import { useCallback, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import type { Schemas } from "../api/client.ts";
import { useApi } from "../api/context.ts";
import { useLoad } from "../api/useLoad.ts";
import { recipePath } from "../recipe-path.ts";
import { Loaded } from "../ui/loaded.tsx";
import { Page } from "../ui/page.tsx";
import { PageReview } from "../ui/page-review.tsx";

/** Only captures already staged by the household's local adapter appear here. */
export function PendingPageReviews() {
  const api = useApi();
  const load = useLoad(useCallback((signal: AbortSignal) => api.GET("/api/v1/imports/reviews", { signal }), [api]));
  if (load.state === "failed" && load.status !== 404) {
    return <p role="alert">Couldn't check for cookbook pages to review. Reload to try again.</p>;
  }
  if (load.state !== "ready" || load.data.length === 0) return null;
  return (
    <section aria-label="Cookbook pages">
      <h2>Cookbook pages to review</h2>
      <ul>
        {load.data.map(({ id, title, kind, retrieved }) => (
          <li key={id}>
            <Link to={`/import/pages/${encodeURIComponent(id)}`}>{title}</Link> ({kind === "pdf" ? "PDF" : "photo"},{" "}
            {retrieved})
          </li>
        ))}
      </ul>
    </section>
  );
}

export function ImportReviewPage() {
  const api = useApi();
  const id = useParams().importId ?? "";
  const load = useLoad(
    useCallback(
      (signal: AbortSignal) => api.GET("/api/v1/imports/{id}/review", { params: { path: { id } }, signal }),
      [api, id],
    ),
  );
  return (
    <Page title="Review cookbook import">
      <Loaded
        load={load}
        failure={(status) => (status === 404 ? "This import is no longer waiting for review." : undefined)}
      >
        {(pages) => <Review key={id} id={id} pages={pages} />}
      </Loaded>
    </Page>
  );
}

function Review({ id, pages }: { id: string; pages: Schemas["ReviewPage"][] }) {
  const api = useApi();
  const navigate = useNavigate();
  const [added, setAdded] = useState<Schemas["ImportRecipe"]>();
  return (
    <>
      <PageReview
        pages={pages}
        onSave={async (lines, signal) => {
          const { data, response } = await api.POST("/api/v1/imports/{id}/review", {
            params: { path: { id } },
            body: [...lines],
            signal,
          });
          if (!response.ok || !data) throw new Error("Review was not saved");
          if (!signal.aborted) setAdded(data);
        }}
        onCancel={() => void navigate("/import")}
      />
      {added && (
        <p>
          Imported <Link to={recipePath(added.ref)}>{added.title}</Link>.
        </p>
      )}
    </>
  );
}
