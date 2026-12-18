import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  build: {
    target: "es2022",
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes("node_modules/react/") || id.includes("node_modules/react-dom/") || id.includes("node_modules/scheduler/")) {
            return "vendor-react";
          }
          if (id.includes("node_modules/@capacitor/")) {
            return "vendor-capacitor";
          }
        },
      },
    },
  },
  server: {
    host: true,
    proxy: { "/api": "http://localhost:8787" },
  },
});
