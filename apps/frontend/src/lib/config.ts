/**
 * Where the backend lives.
 *
 * The `BUN_PUBLIC_` prefix is required: `bunfig.toml` sets `env = "BUN_PUBLIC_*"`,
 * which tells Bun that only variables with that prefix may be inlined into the
 * browser bundle. Everything else stays server-side, so a stray secret in `.env`
 * cannot leak into frontend code by accident.
 *
 * Whatever is set here IS visible to anyone using the site — never a secret.
 */
export const BACKEND_URL = process.env.BUN_PUBLIC_BACKEND_URL ?? "http://localhost:3001";
