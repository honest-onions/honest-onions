import { buildEquipmentRegistry } from "@honestonions/engines/core";
import { useCallback, useState, type ReactNode } from "react";
import type { Schemas } from "../api/client.ts";
import { useApi } from "../api/context.ts";
import { useLoad } from "../api/useLoad.ts";
import { KitchenEditor } from "./kitchen-editor.tsx";
import { Loaded } from "./loaded.tsx";
import { useWrite } from "./useWrite.ts";

type Requirements = readonly (readonly string[])[];

/** Keep the serve time and recipe choices while editing. A Cook can start once the draft is saved or cancelled. */
export function HouseholdKitchen({
  requirements,
  ready,
  starting,
  children,
}: {
  requirements: Requirements;
  ready: boolean;
  starting: boolean;
  children: ReactNode;
}) {
  const [state, setState] = useState<"closed" | "editing" | "saved">("closed");
  if (state === "editing") {
    return (
      <KitchenForm
        requirements={requirements}
        onCancel={() => {
          setState("closed");
        }}
        onSaved={() => {
          setState("saved");
        }}
      />
    );
  }

  if (!ready) return null;
  return (
    <>
      <button
        type="button"
        disabled={starting}
        onClick={() => {
          setState("editing");
        }}
      >
        Edit household kitchen
      </button>
      {state === "saved" && <p role="status">Household kitchen saved.</p>}
      {children}
    </>
  );
}

function KitchenForm({
  requirements,
  onCancel,
  onSaved,
}: {
  requirements: Requirements;
  onCancel: () => void;
  onSaved: () => void;
}) {
  const api = useApi();
  const load = useLoad(useCallback((signal: AbortSignal) => api.GET("/api/v1/household/kitchen", { signal }), [api]));
  const { saving, message, write } = useWrite();
  const failed = "Couldn't save the kitchen. Try again.";

  return (
    <>
      <Loaded load={load}>
        {({ revision, snapshot, types }) => (
          <>
            <p>
              {revision === null ? "Start with the apartment template." : "This is your household’s saved inventory."}{" "}
              Confirming changes affects new Cooks. Scheduled Cooks keep their equipment.
            </p>
            <fieldset className="kitchen-draft" disabled={saving}>
              <KitchenEditor
                registry={buildEquipmentRegistry(types)}
                snapshot={snapshot}
                requirements={requirements}
                onCancel={onCancel}
                onConfirm={(edited) => {
                  if (saving) return;
                  void write(async () => {
                    const { response } = await api.PUT("/api/v1/household/kitchen", {
                      // Zod allows undefined on optional fields. JSON omits them as the generated type expects.
                      body: { expected: revision, snapshot: edited as Schemas["KitchenSnapshot"] },
                    });
                    if (response.status === 409)
                      return "The household kitchen changed. Cancel and reopen it to review the latest inventory.";
                    if (response.status === 422)
                      return "Check the inventory and keep the total at or below 1,024 items.";
                    if (!response.ok) return failed;
                    onSaved();
                    return undefined;
                  }, failed);
                }}
              />
            </fieldset>
            {saving && <p role="status">Saving kitchen…</p>}
            {message && <p role="alert">{message}</p>}
          </>
        )}
      </Loaded>
      {load.state !== "ready" && (
        <button type="button" onClick={onCancel}>
          Cancel
        </button>
      )}
    </>
  );
}
