/**
 * Frontend dev/production server.
 *
 * This does NOT contain any application logic — it only serves the built React app.
 * Every API call the UI makes goes to the backend on port 3001 (see `src/lib/config.ts`).
 *
 * Bun's `serve()` can take an imported .html file directly: it walks the HTML's
 * <script> and <link> tags, transpiles and bundles the referenced TSX/CSS, and serves
 * the result. That is why there is no Vite/Webpack config anywhere in this project.
 */
import { serve } from "bun";
import index from "./index.html";

const server = serve({
  routes: {
    // Single-page app: every path returns index.html so react-router can
    // handle /interview/:id and /result/:id on the client side.
    "/*": index,
  },

  development: process.env.NODE_ENV !== "production" && {
    hmr: true, // hot-reload React components without a full refresh
    console: true, // pipe browser console logs into the terminal
  },
});

console.log(`Frontend running at ${server.url}`);
