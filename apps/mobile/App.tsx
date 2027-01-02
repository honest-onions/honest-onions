import { useState } from "react";
import { Button, Pressable, ScrollView, Text, View } from "react-native";
import { renderGroceries, type GroceryPanelState } from "./src/grocery-panel.tsx";
import { styles } from "./src/styles.ts";
import { Library } from "./src/library.ts";
import type { Device, Scope } from "./src/library.ts";
import { disposableDevice, FakeServer, fixture } from "./src/fakes.ts";

const home = { account: "Alex", household: "Home" };
const garden = { account: "Sam", household: "Garden" };

const homeRecipes = fixture("Home");
const gardenRecipes = fixture("Garden");

interface Demo extends GroceryPanelState {
  device: Device;
  server: FakeServer;
  nextId: () => string;
  library: Library | undefined;
  path: string[];
}

const signedOut = { library: undefined, path: [], syncing: false, notice: "", draft: "" };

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

export function renderDemo(demo: Demo, redraw: (changes?: Partial<Demo>) => void) {
  const { device, server, nextId, library, path, notice } = demo;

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

  const id = path.at(-1);
  const recipe = id === undefined ? undefined : library?.open(id);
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

          {renderGroceries(
            {
              session: {
                library,
                canSync: server.online,
                syncGroceries: () => library.groceries.sync(server.exchange),
              },
              nextId,
            },
            demo,
            redraw,
            true,
          )}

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
