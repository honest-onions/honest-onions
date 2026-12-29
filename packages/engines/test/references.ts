import { localReferenceId } from "@honestonions/recipe-schema";

// The initial migration used the original slug as its seed. Keep synthetic records
// and their references aligned without baking a second allocation table into tests.
export const productId = (seed: string) => localReferenceId("p", seed);
export const equipmentId = (seed: string) => localReferenceId("e", seed);
export const techniqueId = (seed: string) => localReferenceId("t", seed);
