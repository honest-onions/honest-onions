import { createContext, useContext } from "react";
import type { ApiClient } from "./client.ts";

export const ApiContext = createContext<ApiClient | undefined>(undefined);

/** A sign-out response belongs to the signed-in shell across navigations. */
export const SessionBlocked = createContext(false);

/** The API client `App` provides. */
export function useApi(): ApiClient {
  const client = useContext(ApiContext);
  if (client === undefined) throw new Error("useApi needs an ApiContext");
  return client;
}
