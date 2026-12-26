#!/usr/bin/env node
// Fill or refresh the plugin's model list without starting Pi: `node scripts/refresh-models.mjs`.
// Headless Pi (print, JSON, CI) reads the cached list at start-up and fails to select a Vibe model
// when that cache and Vibe's own catalog are both empty. Run this once after signing in to Vibe.
// Needs Node 22.18 or newer, which loads the TypeScript sources directly.
import { cacheFile, discoverModels, knownModels, readCache } from "../core/discovery.ts";

const before = readCache(cacheFile())?.at ?? 0;
try {
  await discoverModels({ force: true });
} catch (error) {
  console.error(`Could not list Vibe models: ${error?.message ?? error}`);
  process.exit(1);
}
// discoverModels falls back to an existing cache when Vibe cannot be reached: that is not a refresh.
if ((readCache(cacheFile())?.at ?? 0) <= before) {
  console.error("Could not refresh the Vibe model list: vibe-acp was not found or did not answer. Check that Mistral Vibe is installed and signed in.");
  process.exit(1);
}
const models = knownModels();
if (models.length === 0) {
  console.error("Vibe returned no models. Check that you are signed in to Mistral Vibe.");
  process.exit(1);
}
console.log(`Cached ${models.length} Vibe model${models.length === 1 ? "" : "s"} in ${cacheFile()}:`);
for (const m of models) console.log(`  ${m.id}`);
