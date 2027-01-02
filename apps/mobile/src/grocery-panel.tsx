import { useState } from "react";
import { Button, Pressable, Text, TextInput, View } from "react-native";
import type { Op, Row } from "@honestonions/household-sync/client";
import { groceryExchangeSchemas } from "@honestonions/household-sync/grocery";
import type { Library } from "./library.ts";
import { styles } from "./styles.ts";

interface GroceryProps {
  session: { library: Library; canSync: boolean; syncGroceries: () => Promise<boolean> };
  nextId: () => string;
}

export interface GroceryPanelState {
  syncing: boolean;
  notice: string;
  draft: string;
}

const operation = groceryExchangeSchemas().request.shape.ops.element;
const empty = { syncing: false, notice: "", draft: "" };

/** The host supplies the current Expo store session and a fresh UUID generator. */
export function GroceryPanel(props: GroceryProps) {
  const { library } = props.session;
  const [state, setState] = useState({ ...empty, library });
  // Keep drafts and any in-flight messages local to this one verified reader.
  if (state.library !== library) {
    setState({ ...empty, library });
    return null;
  }
  return renderGroceries(props, state, (changes) => {
    setState((previous) => (previous.library === library ? { ...previous, ...changes } : previous));
  });
}

// Use the numbers on screen, even if a deletion or a new item changed them.
function groceryNotices(items: readonly Row[], { deleted, overwritten }: Library["groceries"]["conflicts"]) {
  const messages: string[] = [];
  if (deleted === 1) messages.push("An item you edited was deleted. Add it again if you still need it.");
  if (deleted > 1) messages.push(`${deleted} items you edited were deleted. Add back any you still need.`);

  const unchecked = new Map<string, number[]>();
  for (const [index, { rowId, fields }] of items.entries()) {
    if (overwritten.has(rowId)) {
      messages.push(`Item ${index + 1} differs from your edit. Review it and change it again if needed.`);
    }
    const { text, checked } = fields;
    if (checked === true || typeof text !== "string" || text.trim() === "") continue;
    const numbers = unchecked.get(text) ?? [];
    numbers.push(index + 1);
    unchecked.set(text, numbers);
  }
  for (const numbers of unchecked.values()) {
    if (numbers.length < 2) continue;
    const last = numbers.pop();
    messages.push(`Items ${numbers.join(", ")} and ${last} have the same text. Check for duplicates before shopping.`);
  }
  return messages;
}

export function renderGroceries(
  { session: { library, canSync, syncGroceries }, nextId }: GroceryProps,
  { syncing, notice, draft }: GroceryPanelState,
  redraw: (changes: Partial<GroceryPanelState>) => void,
  demo = false,
) {
  if (!library.active) return null;
  function add(text: string) {
    edit(() => ({ type: "put", kind: "grocery", rowId: nextId(), opId: nextId(), fields: { text, checked: false } }));
  }

  function edit(makeOp: () => Op) {
    if (!library.active) return;
    let op: Op;
    try {
      // A malformed edit would prevent every later change from syncing.
      op = makeOp();
      if (!operation.safeParse(op).success) {
        redraw({ notice: "Could not save this grocery edit. Check the item and try again." });
        return;
      }
      library.groceries.edit(op);
    } catch {
      redraw({ notice: "Could not save this grocery edit. Try again." });
      return;
    }
    redraw(op.type === "put" && op.fields.text !== undefined ? { notice: "", draft: "" } : { notice: "" });
  }

  function sync() {
    if (!canSync || !library.active || syncing) return;
    redraw({ syncing: true, notice: "" });
    void syncGroceries().then((synced) => {
      if (!library.active) return;
      const notice = synced || library.groceries.rejectedRename ? "" : "Could not sync groceries. Try again.";
      redraw({ syncing: false, notice });
    });
  }

  let items: readonly Row[];
  try {
    items = library.groceries.items;
  } catch {
    return (
      <Text accessibilityLiveRegion="polite" style={styles.message}>
        Could not open the saved grocery list. Reopen the household and try again.
      </Text>
    );
  }
  const refused = library.groceries.rejectedRename;
  const itemNumber = refused?.itemNumber;

  return (
    <View style={styles.card}>
      <Text accessibilityRole="header" style={styles.heading}>
        Groceries
      </Text>
      <Text accessibilityLiveRegion="polite" style={styles.body}>
        {library.groceries.queued === 1 ? "1 pending edit" : `${library.groceries.queued} pending edits`}
        {!canSync && (demo ? " · Go online to sync" : " · Sign in online to sync")}
      </Text>
      {notice !== "" && (
        <Text accessibilityLiveRegion="polite" style={styles.message}>
          {notice}
        </Text>
      )}
      {refused && !syncing && (
        <>
          <Text accessibilityLiveRegion="polite" style={styles.message}>
            {`You can’t rename ${itemNumber ? `recipe item ${itemNumber}` : "a recipe item"}. Discarding pending edit ${refused.editNumber} keeps all other edits.`}
          </Text>
          <Button
            title="Discard refused rename"
            onPress={() => {
              try {
                if (!refused.discard()) return;
              } catch {
                redraw({ notice: "Could not save the change. Your edits are still queued. Try again." });
                return;
              }
              redraw({
                notice: library.groceries.queued
                  ? "Rename discarded. Tap Sync groceries to send the remaining edits."
                  : "Rename discarded.",
              });
            }}
          />
        </>
      )}
      {groceryNotices(items, library.groceries.conflicts).map((message) => (
        <Text key={message} accessibilityLiveRegion="polite" style={styles.message}>
          {message}
        </Text>
      ))}
      <View style={styles.controls}>
        {demo ? (
          ["Milk", "Rice"].map((text) => (
            <Button
              key={text}
              title={`Add ${text}`}
              onPress={() => {
                add(text);
              }}
            />
          ))
        ) : (
          <>
            <TextInput
              accessibilityLabel="Grocery item"
              placeholder="Grocery item"
              value={draft}
              style={[styles.item, styles.label]}
              maxLength={1024}
              onChangeText={(text) => {
                if (library.active) redraw({ draft: text });
              }}
            />
            <Button
              title="Add item"
              disabled={!draft.trim()}
              onPress={() => {
                add(draft);
              }}
            />
          </>
        )}
        <Button
          title={syncing ? "Syncing…" : "Sync groceries"}
          disabled={!canSync || syncing}
          onPress={() => {
            sync();
          }}
        />
      </View>
      {items.map(({ rowId, fields }, index) => {
        const checked = fields.checked === true;
        const label = `${index + 1}. ${String(fields.text)}`;
        return (
          <View style={styles.row} key={rowId}>
            <Pressable
              accessibilityRole="checkbox"
              accessibilityState={{ checked }}
              accessibilityLabel={label}
              style={styles.item}
              onPress={() => {
                edit(() => ({ type: "put", kind: "grocery", rowId, opId: nextId(), fields: { checked: !checked } }));
              }}
            >
              <Text style={styles.label}>
                {checked ? "☑" : "☐"} {label}
              </Text>
            </Pressable>
            <Button
              title="Delete"
              accessibilityLabel={`Delete ${label}`}
              onPress={() => {
                edit(() => ({ type: "delete", kind: "grocery", rowId, opId: nextId() }));
              }}
            />
          </View>
        );
      })}
    </View>
  );
}
