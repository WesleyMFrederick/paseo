// Without its own config, Vitest started here loads vite.config.ts, whose Cloudflare plugin
// rejects the `ssr.resolve.external` that Vitest sets. CI runs these tests with the root config.
export { default } from "../../vitest.config";
