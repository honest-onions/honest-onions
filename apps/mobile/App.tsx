import { useReducer, useState } from "react";
import { Button, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { Library } from "./src/library.ts";
import type { Scope } from "./src/library.ts";
import { disposableDevice, FakeServer, fixture } from "./src/fakes.ts";

const home = { account: "Alex", household: "Home" };
const garden = { account: "Sam", household: "Garden" };

const device = disposableDevice();
const server = new FakeServer();
const homeRecipes = fixture("Home");
const gardenRecipes = fixture("Garden");

server.publish(home, homeRecipes.initial);
server.publish(garden, gardenRecipes.initial);
server.batchSize = 1;

/** Browse signed-in household snapshots using disposable development storage. */
export default function App() {
  const [library, setLibrary] = useState<Library>();
  const [path, setPath] = useState<string[]>([]);
  const [, redraw] = useReducer((value: number) => value + 1, 0);

  function refresh(reader: Library) {
    const request = reader.refresh();
    redraw();
    void request.then((published) => {
      if (!reader.active) return;
      if (published) setPath([]);
      redraw();
    });
  }

  function signIn(scope: Scope, fetch = true) {
    const reader = new Library(device, scope, server.fetch);
    setPath([]);
    setLibrary(reader);
    if (fetch) refresh(reader);
  }

  function logout() {
    library?.logout();
    setPath([]);
    setLibrary(undefined);
  }

  function open(id: string) {
    if (library?.open(id)) setPath((previous) => [...previous, id]);
  }

  const id = path.at(-1);
  const recipe = id === undefined ? undefined : library?.open(id);

  return (
    <ScrollView contentContainerStyle={styles.page}>
      <Text style={styles.title}>Honest Onions</Text>
      <Text style={styles.muted}>Read-only library · Test data</Text>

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
        <Text style={styles.message}>Choose a demo account to sign in.</Text>
      ) : (
        <>
          <Text style={styles.heading}>{library.scope.household}</Text>
          <Text style={styles.muted}>
            Signed in as {library.scope.account} · {server.online ? "Online" : "Offline"}
          </Text>

          <View style={styles.controls}>
            <Button
              title="Refresh"
              disabled={library.status === "refreshing"}
              onPress={() => {
                refresh(library);
              }}
            />
            <Button
              title="Restart offline"
              onPress={() => {
                server.online = false;
                signIn(library.scope, false);
              }}
            />
            <Button title="Sign out" onPress={logout} />
          </View>

          {library.status === "refreshing" && <Text accessibilityLiveRegion="polite">Refreshing…</Text>}

          {library.status === "unavailable" && (
            <Text accessibilityLiveRegion="polite" style={styles.message}>
              {library.hasSnapshot
                ? "Refresh unavailable. Showing the last complete library."
                : "No saved library. Connect and refresh to get started."}
            </Text>
          )}

          {recipe !== undefined && id !== undefined ? (
            <View style={styles.card}>
              <Button
                title="Back"
                onPress={() => {
                  setPath((previous) => previous.slice(0, -1));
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
