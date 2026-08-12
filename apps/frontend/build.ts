#!/usr/bin/env bun
/**
 * Production build.
 *
 * Bundles the app into `dist/`. Bun scans `src/` for HTML entrypoints, follows
 * each one's <script> and <link> tags, and transpiles/bundles the TypeScript,
 * JSX and CSS it finds — which is why there is no separate bundler config in
 * this project.
 *
 * Development does not use this file at all; `bun run dev` serves the same
 * HTML through `src/index.ts` with hot reloading.
 */
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import plugin from "bun-plugin-tailwind";

function formatFileSize(bytes: number): string {
    const units = ["B", "KB", "MB", "GB"];
    let size = bytes;
    let unitIndex = 0;
    while (size >= 1024 && unitIndex < units.length - 1) {
        size /= 1024;
        unitIndex++;
    }
    return `${size.toFixed(2)} ${units[unitIndex]}`;
}

const outdir = path.join(process.cwd(), "dist");

// Start from a clean directory so stale hashed assets don't accumulate.
if (existsSync(outdir)) {
    console.log(`Cleaning previous build at ${outdir}`);
    await rm(outdir, { recursive: true, force: true });
}

const entrypoints = [...new Bun.Glob("**.html").scanSync("src")].map((file) =>
    path.resolve("src", file),
);
console.log(`Building ${entrypoints.length} entrypoint(s)…`);

const start = performance.now();

const result = await Bun.build({
    entrypoints,
    outdir,
    plugins: [plugin], // compiles Tailwind
    minify: true,
    target: "browser",
    sourcemap: "linked",
    define: {
        "process.env.NODE_ENV": JSON.stringify("production"),
    },
});

if (!result.success) {
    console.error("Build failed:");
    for (const log of result.logs) console.error(log);
    process.exit(1);
}

console.table(
    result.outputs.map((output) => ({
        File: path.relative(process.cwd(), output.path),
        Type: output.kind,
        Size: formatFileSize(output.size),
    })),
);

console.log(`\nBuild completed in ${(performance.now() - start).toFixed(0)}ms\n`);
