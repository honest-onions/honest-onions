import { StyleSheet } from "react-native";

export const styles = StyleSheet.create({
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
