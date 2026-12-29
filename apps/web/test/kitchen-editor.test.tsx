// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { buildEquipmentRegistry, resolveEquipment } from "@honestonions/engines/core";
import { localReferenceId, EquipmentSnapshot, EquipmentTypes, parseStrictJson } from "@honestonions/recipe-schema";
import { KitchenEditor } from "../src/ui/kitchen-editor.tsx";

const directory = join(import.meta.dirname, "../../../packages/reference-data");

function readJson(path: string): unknown {
  return parseStrictJson(readFileSync(join(directory, path), "utf8"));
}

const registry = buildEquipmentRegistry(EquipmentTypes.parse(readJson("equipment-types.json")).equipment_types);

function typical() {
  return EquipmentSnapshot.parse(readJson("kitchens/typical-us-apartment.json"));
}

function setup(snapshot = typical()) {
  const onConfirm = vi.fn<(value: EquipmentSnapshot) => void>();
  const onCancel = vi.fn<() => void>();
  const props = {
    registry,
    snapshot,
    requirements: ["food-processor", "skillet", "bowl"].map((slug) => localReferenceId("e", slug)),
    onConfirm,
    onCancel,
  };
  const view = render(<KitchenEditor {...props} />);
  return { ...view, props, onConfirm, onCancel };
}

function change(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

function button(name: string) {
  return screen.getByRole("button", { name });
}

afterEach(() => {
  cleanup();
});

it("shows the typical kitchen and previews a missing requirement and substitution", () => {
  setup();
  expect(registry.issues).toEqual([]);
  expect(screen.getByLabelText("Stovetop burner count")).toHaveProperty("value", "4");
  expect(screen.getByText("Missing Food processor")).toBeDefined();
  expect(screen.getByText("Skillet available")).toBeDefined();

  fireEvent.click(button("Remove Skillet (size large)"));
  fireEvent.click(button("Remove Skillet (surface nonstick)"));
  expect(screen.getByText("Use Cast-iron skillet for Skillet")).toBeDefined();

  fireEvent.click(button("Undo"));
  expect(screen.getByText("Skillet available")).toBeDefined();
});

it("resolves an alias to its type ID and preserves overrides and attributes", () => {
  expect(registry.byName.get("mixing-bowl")?.id).toBe(localReferenceId("e", "bowl"));
  const snapshot = typical();
  snapshot.items = [
    {
      type: localReferenceId("e", "bowl"),
      holds: 3,
      unattended: false,
      attributes: { size: "small" },
      note: "Household bowl",
    },
  ];
  const original = structuredClone(snapshot);
  const { onConfirm } = setup(snapshot);

  expect(screen.getByText("Mixing bowl available")).toBeDefined();
  change("Mixing bowl (size small) count", "2");
  fireEvent.click(button("Confirm kitchen"));

  const saved = onConfirm.mock.calls[0]?.[0];
  if (!saved) throw new Error("Expected a confirmed kitchen");

  expect(saved.items).toEqual([{ ...original.items[0], count: 2 }]);
  expect(saved.items[0]?.attributes).not.toBe(snapshot.items[0]?.attributes);
  expect(resolveEquipment(saved, registry).items).toEqual([
    {
      type: localReferenceId("e", "bowl"),
      count: 2,
      holds: 3,
      unattended: false,
      attributes: { size: "small" },
    },
  ]);
  expect(snapshot).toEqual(original);
});

it.each(["", "0", "-1", "1.5", "1e2", " 2", "9007199254740992"])(
  "blocks invalid count %j even on direct form submission",
  (value) => {
    const { onConfirm } = setup();
    change("Oven count", value);
    expect(screen.getByRole("alert").textContent).toContain("positive whole number");
    expect(button("Confirm kitchen").hasAttribute("disabled")).toBe(true);
    fireEvent.submit(screen.getByRole("form", { name: "Kitchen equipment" }));
    expect(onConfirm).not.toHaveBeenCalled();
  },
);

it("undoes count changes and cancels without publishing edits", () => {
  const snapshot = typical();
  const { onCancel, onConfirm } = setup(snapshot);
  change("Oven count", "3");
  fireEvent.click(button("Undo"));
  expect(screen.getByLabelText("Oven count")).toHaveProperty("value", "1");

  fireEvent.click(button("Remove Oven"));
  fireEvent.click(button("Cancel"));
  expect(onCancel).toHaveBeenCalledOnce();
  expect(onConfirm).not.toHaveBeenCalled();
  expect(screen.getByLabelText("Oven count")).toHaveProperty("value", "1");
  expect(snapshot).toEqual(typical());
});

it("supports keyboard editing, removal, undo and confirmation", async () => {
  const user = userEvent.setup();
  const snapshot = typical();
  snapshot.items = [{ type: localReferenceId("e", "oven"), count: 1 }];
  const { onConfirm } = setup(snapshot);

  await user.tab();
  await user.tab();
  expect(document.activeElement).toBe(screen.getByLabelText("Oven count"));
  await user.keyboard("{End}{Backspace}3{Tab}{Enter}");
  expect(screen.queryByLabelText("Oven count")).toBeNull();
  expect(document.activeElement).toBe(button("Undo"));

  await user.keyboard("{Enter}{Tab}{Enter}");
  expect(onConfirm).toHaveBeenCalledWith({
    ...snapshot,
    items: [{ type: localReferenceId("e", "oven"), count: 3 }],
  });
});

it("adds a missing type to the draft and can undo it without changing the template", async () => {
  const user = userEvent.setup();
  const snapshot = { ...typical(), items: [] };
  const { onConfirm } = setup(snapshot);
  const select = screen.getByLabelText("Equipment to add");
  await user.selectOptions(select, localReferenceId("e", "food-processor"));
  await user.keyboard("{Tab}{Enter}");
  expect(screen.getByLabelText("Food processor count")).toHaveProperty("value", "1");
  expect(screen.queryByRole("option", { name: "Food processor" })).toBeNull();
  await user.click(button("Undo"));
  expect(screen.queryByLabelText("Food processor count")).toBeNull();
  expect(screen.getByText("Missing Food processor")).toBeDefined();
  expect(snapshot.items).toEqual([]);
  expect(onConfirm).not.toHaveBeenCalled();
});

it("reopens an existing Cook with its original equipment after household edits", () => {
  const snapshot = typical();
  const cook = resolveEquipment(snapshot, registry);
  const original = structuredClone(cook);
  const { props, rerender, onConfirm } = setup(snapshot);

  change("Stovetop burner count", "2");
  fireEvent.click(button("Remove Oven"));
  fireEvent.click(button("Confirm kitchen"));

  const saved = onConfirm.mock.calls[0]?.[0];
  if (!saved) throw new Error("Expected a confirmed kitchen");

  rerender(<KitchenEditor {...props} snapshot={saved} />);
  expect(screen.queryByLabelText("Oven count")).toBeNull();
  expect(screen.getByLabelText("Stovetop burner count")).toHaveProperty("value", "2");

  rerender(<KitchenEditor {...props} snapshot={snapshot} />);
  expect(screen.getByLabelText("Oven count")).toHaveProperty("value", "1");
  expect(screen.getByLabelText("Stovetop burner count")).toHaveProperty("value", "4");
  expect(cook).toEqual(original);
  expect(snapshot).toEqual(typical());
});
