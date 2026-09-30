/** Package entry for `import "secret-guard"`. Pi does not load this file: the
 * `pi.extensions` manifest in package.json wins, so discovery goes straight to
 * src/index.ts. Kept as the distributable's public surface. */
export { default } from "./src/index.js";
