#!/usr/bin/env node
'use strict';

/**
 * agent-finder unified CLI entry point (macOS LaunchAgent & manual usage).
 *   node mac/bin/agent-finder.js --watch
 *   node mac/bin/agent-finder.js --status
 *   node mac/bin/agent-finder.js
 */
const path = require('path');
const { pathToFileURL } = require('url');

(async () => {
  const cliUrl = pathToFileURL(path.resolve(__dirname, '../../src/adapters/antigravity/cli.mjs')).href;
  const overlayUrl = pathToFileURL(path.resolve(__dirname, './overlay.generated.mjs')).href;

  const [{ runCli }, overlay] = await Promise.all([import(cliUrl), import(overlayUrl)]);

  await runCli(process.argv.slice(2), {
    overlay: overlay.OVERLAY_SOURCE,
    fingerprint: overlay.OVERLAY_FINGERPRINT,
  });
})().catch((err) => {
  console.error('[agent-finder] Failed to start:', err && err.stack ? err.stack : err);
  process.exit(1);
});
