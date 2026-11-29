import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    host: true,
    // Same-origin calls to the Fuse API in development (set VITE_FUSE_API_URL to call it directly).
    proxy: { "/api": "http://127.0.0.1:3000", "/health": "http://127.0.0.1:3000", "/ready": "http://127.0.0.1:3000" },
  },
});
