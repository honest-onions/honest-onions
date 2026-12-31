import { useLayoutEffect, useRef, useState } from "react";
import { useBlocker, useNavigate } from "react-router";
import { recipePath } from "../recipe-path.ts";
import type { Write } from "./useWrite.ts";

/** Return to the recipe only if this visit and the submitted draft are still current. */
export function useEditorWrite(recipeRef: string, { saving, write }: Write) {
  const navigate = useNavigate();
  const [mode, setMode] = useState<"draft" | "refactor" | "stale">("draft");
  const current = useRef<"unchanged" | "edited" | "left">("unchanged");

  // A quick trip away and back can happen before React commits either navigation.
  useBlocker(({ currentLocation, nextLocation }) => {
    if (currentLocation.pathname !== nextLocation.pathname) current.current = "left";
    return false;
  });
  useLayoutEffect(
    () => () => {
      current.current = "left";
    },
    [],
  );

  // Extract and inline operate on the saved head. Preserve local edits if the request fails.
  // Track typing before blur as well as edits made with buttons or the recipe graph.
  function edited() {
    if (saving && current.current === "unchanged") current.current = "edited";
  }

  function writeAndReturn(
    kind: "draft" | "refactor",
    send: () => Promise<string | undefined>,
    failed = "Couldn't save. Try again.",
  ) {
    setMode(kind);
    current.current = "unchanged";
    return write(async () => {
      const refusal = await send();
      if (refusal !== undefined || current.current === "left") return refusal;
      if (current.current === "edited") {
        setMode("stale");
        return "The recipe changed while you were editing. Copy your edits before reloading the new version.";
      }
      void navigate(recipePath(recipeRef));
      return undefined;
    }, failed);
  }

  return { writeAndReturn, edited, locked: saving && mode === "draft", stale: mode === "stale" };
}
