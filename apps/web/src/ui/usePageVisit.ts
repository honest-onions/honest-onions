import { useLayoutEffect, useState } from "react";
import { flushSync } from "react-dom";
import { useBlocker, useLocation, type Location } from "react-router";

/** Unmount private readers and forms before the browser can freeze them, or a
 * pair of router transitions can leave and return before React commits either.
 * A restored visit mounts a fresh reader even if it receives only pageshow. */
export function usePageVisit(includeSearch = false) {
  const path = ({ pathname, search }: Location) => (includeSearch ? pathname + search : pathname);
  const here = path(useLocation());
  const [visit, setVisit] = useState<{ path: string | null; id: number }>({ path: here, id: 0 });

  function enter(destination: string | null) {
    flushSync(() => {
      setVisit(({ id }) => ({ path: destination, id: id + 1 }));
    });
  }

  useBlocker(({ currentLocation, nextLocation }) => {
    if (path(currentLocation) !== path(nextLocation)) enter(path(nextLocation));
    return false;
  });

  useLayoutEffect(() => {
    function hide() {
      enter(null);
    }
    function show(event: PageTransitionEvent) {
      if (event.persisted) enter(here);
    }
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", show);
    return () => {
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", show);
    };
  }, [here]);
  return visit.path === here ? visit.id : null;
}
