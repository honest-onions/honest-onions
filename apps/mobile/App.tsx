import { useState } from "react";
import { Button, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import type { Op, Row } from "@honestonions/household-sync/client";
import { Library } from "./src/library.ts";
import type { Device, Scope } from "./src/library.ts";
import { disposableDevice, FakeServer, fixture } from "./src/fakes.ts";

const home = { account: "Alex", household: "Home" };
const garden = { account: "Sam", household: "Garden" };

const homeRecipes = fixture("Home");
const gardenRecipes = fixture("Garden");

interface Demo {
  device: Device;
  server: FakeServer;
  nextId: () => string;
  library: Library | undefined;
  path: string[];
  syncing: boolean;
  notice: string;
}

const signedOut = { library: undefined, path: [], syncing: false, notice: "" };

export function createDemo(): Demo {
  const server = new FakeServer();
  server.publish(home, homeRecipes.initial);
  server.publish(garden, gardenRecipes.initial);
  server.batchSize = 1;

  // Synthetic UUIDs only. The counter lives as long as the disposable device and server.
  let id = 0;
  const nextId = () => `00000000-0000-4000-8000-${String(++id).padStart(12, "0")}`;
  return { ...signedOut, device: disposableDevice(), server, nextId };
}

export default function App() {
  const [demo, setDemo] = useState(createDemo);
  return renderDemo(demo, (changes) => {
    setDemo((previous) => ({ ...previous, ...changes }));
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

export function renderDemo(demo: Demo, redraw: (changes?: Partial<Demo>) => void) {
  const { device, server, nextId, library, path, syncing, notice } = demo;

  function refresh(reader: Library) {
    const request = reader.refresh();
    redraw();
    void request.then((published) => {
      if (!reader.active) return;
      redraw(published ? { path: [] } : undefined);
    });
  }

  function signIn(scope: Scope, fetch = true) {
    const reader = new Library(device, scope, server.fetch);
    redraw({ ...signedOut, library: reader });
    if (fetch) refresh(reader);
  }

  function logout() {
    if (!library?.active) return;
    try {
      library.logout();
    } catch {
      // Logout revokes the session before it tries to erase the saved queue.
      redraw({
        ...signedOut,
        notice:
          "Signed out. Some data remains in memory. Reopen the same account and household to sync pending grocery edits.",
      });
      return;
    }
    redraw(signedOut);
  }

  function open(id: string) {
    if (library?.open(id)) redraw({ path: [...path, id] });
  }

  function edit(op: Op) {
    if (!library?.active) return;
    try {
      library.groceries.edit(op);
    } catch {
      redraw({ notice: "Could not save this grocery edit. Try again." });
      return;
    }
    redraw({ notice: "" });
  }

  function sync(reader: Library) {
    if (!reader.active || syncing) return;
    redraw({ syncing: true, notice: "" });
    void reader.groceries.sync(server.exchange).then((synced) => {
      if (!reader.active) return;
      const notice = synced || reader.groceries.rejectedRename ? "" : "Could not sync groceries. Try again.";
      redraw({ syncing: false, notice });
    });
  }

  const id = path.at(-1);
  const recipe = id === undefined ? undefined : library?.open(id);
  const items = library?.groceries.items ?? [];
  const refused = library?.groceries.rejectedRename;
  const itemNumber = refused?.itemNumber;

  return (
    <ScrollView contentContainerStyle={styles.page}>
      <Text style={styles.title}>Honest Onions</Text>
      <Text style={styles.muted}>Demo · Test data in memory only</Text>

      <View style={styles.controls}>
        <Button
          title="Alex · Home"
          onPress={() => {
            signIn(home);
          }}
        />
        <Button
          title="Sam · Garden"
          onPress={() => {
            signIn(garden);
          }}
        />
        <Button
          title={server.online ? "Go offline" : "Go online"}
          onPress={() => {
            server.online = !server.online;
            redraw();
          }}
        />
      </View>

      {library === undefined ? (
        <Text accessibilityLiveRegion="polite" style={styles.message}>
          {notice || "Choose a demo account to sign in."}
        </Text>
      ) : (
        <>
          <Text style={styles.heading}>{library.scope.household}</Text>
          <Text style={styles.muted}>
            Signed in as {library.scope.account} · {server.online ? "Online" : "Offline"}
          </Text>

          <View style={styles.controls}>
            <Button
              title="Refresh recipes"
              disabled={library.status === "refreshing"}
              onPress={() => {
                refresh(library);
              }}
            />
            <Button
              title="Restart offline"
              onPress={() => {
                if (!library.active) return;
                server.online = false;
                signIn(library.scope, false);
              }}
            />
            <Button title="Sign out" onPress={logout} />
          </View>

          <View style={styles.card}>
            <Text accessibilityRole="header" style={styles.heading}>
              Groceries
            </Text>
            <Text accessibilityLiveRegion="polite" style={styles.body}>
              {library.groceries.queued === 1 ? "1 pending edit" : `${library.groceries.queued} pending edits`}
              {!server.online && " · Go online to sync"}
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
              {["Milk", "Rice"].map((text) => (
                <Button
                  key={text}
                  title={`Add ${text}`}
                  onPress={() => {
                    edit({
                      type: "put",
                      kind: "grocery",
                      rowId: nextId(),
                      opId: nextId(),
                      fields: { text, checked: false },
                    });
                  }}
                />
              ))}
              <Button
                title={syncing ? "Syncing…" : "Sync groceries"}
                disabled={!server.online || syncing}
                onPress={() => {
                  sync(library);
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
                      edit({ type: "put", kind: "grocery", rowId, opId: nextId(), fields: { checked: !checked } });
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
                      edit({ type: "delete", kind: "grocery", rowId, opId: nextId() });
                    }}
                  />
                </View>
              );
            })}
          </View>

          <Text accessibilityRole="header" style={styles.heading}>
            Recipes
          </Text>
          {library.status === "refreshing" && <Text accessibilityLiveRegion="polite">Refreshing…</Text>}

          {(library.status === "empty" || library.status === "unavailable") && (
            <Text accessibilityLiveRegion="polite" style={styles.message}>
              {library.hasSnapshot
                ? "Refresh unavailable. Showing the last complete library."
                : "No saved library. Connect and refresh recipes to get started."}
            </Text>
          )}

          {recipe !== undefined && id !== undefined ? (
            <View style={styles.card}>
              <Button
                title="Back"
                onPress={() => {
                  if (library.active) redraw({ path: path.slice(0, -1) });
                }}
              />
              <Text style={styles.heading}>{recipe.meta?.message ?? recipe.implementation.id}</Text>
              <Text selectable style={styles.muted}>
                {id}
              </Text>

              <Text style={styles.label}>Recipe inputs</Text>
              {recipe.implementation.nodes.map((node) => (
                <Text key={node.id} style={styles.body}>
                  {node.id} · {node.kind}
                </Text>
              ))}

              {Object.entries(recipe.lock).map(([name, target]) => (
                <Pressable
                  accessibilityRole="button"
                  key={name}
                  style={styles.link}
                  onPress={() => {
                    open(target);
                  }}
                >
                  <Text style={styles.label}>Open pinned {name} →</Text>
                  <Text style={styles.muted}>{library.open(target)?.meta?.message ?? target}</Text>
                </Pressable>
              ))}
            </View>
          ) : (
            <>
              {library.hasSnapshot && library.refs.length === 0 && (
                <Text style={styles.message}>This household has no recipes yet.</Text>
              )}

              {library.refs.map((ref) => (
                <Pressable
                  accessibilityRole="button"
                  key={ref.name}
                  style={styles.card}
                  onPress={() => {
                    open(ref.target);
                  }}
                >
                  <Text style={styles.label}>{library.open(ref.target)?.meta?.message ?? ref.name}</Text>
                  <Text style={styles.muted}>
                    {ref.name} · Revision {ref.seq}
                  </Text>
                </Pressable>
              ))}
            </>
          )}

          <View style={styles.demo}>
            <Text style={styles.muted}>Development controls</Text>
            <Button
              title="Simulate updated recipes"
              onPress={() => {
                if (!library.active) return;
                const recipes = library.scope.household === home.household ? homeRecipes : gardenRecipes;
                server.publish(library.scope, recipes.updated);
                refresh(library);
              }}
            />
          </View>
        </>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  page: {
    flexGrow: 1,
    paddingHorizontal: 20,
    paddingTop: 64,
    paddingBottom: 40,
    gap: 16,
    backgroundColor: "#f8f7f2",
  },
  title: { fontSize: 32, fontWeight: "700", color: "#244c36" },
  heading: { fontSize: 24, fontWeight: "600", color: "#244c36" },
  label: { fontSize: 18, fontWeight: "600", color: "#244c36" },
  body: { fontSize: 16, color: "#25372b" },
  muted: { fontSize: 14, color: "#526358" },
  message: { fontSize: 16, lineHeight: 23, color: "#80530d" },
  controls: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  row: { flexDirection: "row", alignItems: "center", gap: 8 },
  item: { flex: 1, paddingVertical: 12 },
  card: {
    padding: 18,
    gap: 12,
    borderRadius: 12,
    backgroundColor: "#ffffff",
    borderWidth: 1,
    borderColor: "#dce4da",
  },
  link: { paddingVertical: 12, gap: 6 },
  demo: { marginTop: 24, gap: 8 },
});
