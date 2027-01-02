import { useState } from "react";
import { Button, ScrollView, Text, View } from "react-native";
import { renderGroceries, type GroceryPanelState } from "./src/grocery-panel.tsx";
import { renderRecipes, refreshRecipes, type ReaderState } from "./src/recipe-reader.tsx";
import { styles } from "./src/styles.ts";
import { Library } from "./src/library.ts";
import type { Device, Scope } from "./src/library.ts";
import { disposableDevice, FakeServer, fixture } from "./src/fakes.ts";

const home = { account: "Alex", household: "Home" };
const garden = { account: "Sam", household: "Garden" };

const homeRecipes = fixture("Home");
const gardenRecipes = fixture("Garden");

interface Demo extends GroceryPanelState, ReaderState {
  device: Device;
  server: FakeServer;
  nextId: () => string;
  library: Library | undefined;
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
  const { device, server, nextId, library, notice } = demo;

  function signIn(scope: Scope) {
    const reader = new Library(device, scope, server.fetch);
    redraw({ ...signedOut, library: reader });
    refreshRecipes({ library: reader, canSync: server.online }, redraw);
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
              title="Restart offline"
              onPress={() => {
                if (!library.active) return;
                server.online = false;
                signIn(library.scope);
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

          {renderRecipes({ library, canSync: server.online }, demo, redraw)}

          <View style={styles.demo}>
            <Text style={styles.muted}>Development controls</Text>
            <Button
              title="Simulate updated recipes"
              onPress={() => {
                if (!library.active) return;
                const recipes = library.scope.household === home.household ? homeRecipes : gardenRecipes;
                server.publish(library.scope, recipes.updated);
                refreshRecipes({ library, canSync: server.online }, redraw);
              }}
            />
          </View>
        </>
      )}
    </ScrollView>
  );
}
