// Ambient type declarations for non-code imports.
//
// TypeScript only understands modules that export values. Bun's bundler lets us
// `import` stylesheets and images directly, so each of those file types needs a
// declaration here — otherwise TypeScript reports "Cannot find module" even
// though the import works perfectly at runtime.

/** Plain stylesheets, imported purely for their side effect of being bundled. */
declare module "*.css";

declare module "*.svg" {
  /** A path to the SVG file */
  const path: `${string}.svg`;
  export = path;
}

declare module "*.module.css" {
  /** A record of class names to their corresponding CSS module classes */
  const classes: { readonly [key: string]: string };
  export = classes;
}
