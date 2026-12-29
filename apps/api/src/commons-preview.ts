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
  // Callbacks can retain references to both caller-owned inputs.
  const snapshot = structuredClone(selected);
  let approved: CommonsSample | undefined;
  try {
    approved = structuredClone({
      version: sample.version,
      recipe: sample.recipe,
      components: new Map(sample.components),
    });
  } catch {
    // Keep household findings available even if the sample cannot be read.
  }

  const sharing = sharingPreview(snapshot, source);
  if (sharing.withheld.length > 0) return { status: "withheld", sharing };
  if (approved === undefined) return { status: "sample-unavailable", sharing };
  if (approved.version !== versionId(snapshot)) return { status: "sample-mismatch", sharing };

  const page = renderPublicRecipe(approved.recipe, approved.components);
  if (!page.ok) return { status: "sample-unavailable", sharing };
  return { status: "preview", sharing, page };
}
