import { type Version, versionId } from "@honestonions/recipe-schema";
import { type PublicComponent, type PublicRecipe, renderPublicRecipe } from "./public-recipe.ts";
import { type ReviewSource, type SharingPreview, sharingPreview } from "./sharing-preview.ts";

/** Independently approved synthetic presentation data for one exact Version, including its Lock. */
export interface CommonsSample {
  readonly version: string;
  readonly recipe: PublicRecipe;
  readonly components: ReadonlyMap<string, PublicComponent>;
}

export type CommonsPreview =
  | { readonly status: "withheld" | "sample-mismatch" | "sample-unavailable"; readonly sharing: SharingPreview }
  | { readonly status: "preview"; readonly sharing: SharingPreview; readonly page: Response };

/**
 * Offline household review only. Keep the open maturity question visible alongside
 * the sample. Rendering neither records consent nor grants publication permission.
 */
export function previewCommons(selected: Version, source: ReviewSource, sample: CommonsSample): CommonsPreview {
  // A review callback may hold a reference to the caller's selection. Review and match one snapshot.
  const snapshot = structuredClone(selected);
  const sharing = sharingPreview(snapshot, source);
  if (sharing.withheld.length > 0) return { status: "withheld", sharing };
  if (sample.version !== versionId(snapshot)) return { status: "sample-mismatch", sharing };

  const page = renderPublicRecipe(sample.recipe, sample.components);
  if (!page.ok) return { status: "sample-unavailable", sharing };
  return { status: "preview", sharing, page };
}
