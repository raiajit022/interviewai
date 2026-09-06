/**
 * Where the backend lives.
 *
 * The `BUN_PUBLIC_` prefix is required: `bunfig.toml` sets `env = "BUN_PUBLIC_*"`,
 * which tells Bun that only variables with that prefix may be inlined into the
 * browser bundle. Everything else stays server-side, so a stray secret in `.env`
 * cannot leak into frontend code by accident.
 *
 * `typeof process` is guarded because this file ships to the browser, where
 * `process` does not exist at all — Bun's dev server (unlike `bun build`) does not
 * always statically replace `process.env.BUN_PUBLIC_*` before sending the bundle,
 * so referencing it directly throws `ReferenceError: process is not defined` at
 * runtime in the browser.
 *
 * Whatever is set here IS visible to anyone using the site — never a secret.
 */
export const BACKEND_URL =
  (typeof process !== "undefined" ? process.env.BUN_PUBLIC_BACKEND_URL : undefined) ??
  "http://localhost:3001";
