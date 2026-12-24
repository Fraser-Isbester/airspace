import { site } from "labs/theme";
import { defineConfig } from "astro/config";

export default defineConfig({
  ...site("airspace", {
    sidebar: [
      { label: "Use it", items: ["start", "controls", "links"] },
      { label: "Understand it", items: ["reading", "data"] },
      { label: "Look it up", items: ["layers", "develop"] },
    ],
  }),
  // Shared with the map: Vite adds index.html and assets/ to this directory afterwards.
  outDir: "../dist",
});
