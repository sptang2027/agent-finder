/**
 * agent-finder multi-client CLI entry point (Antigravity Desktop + Codex Desktop + DeepSeek Harness Desktop).
 * Flags:
 *   --watch   Keep running in event-driven daemon mode (guards all installed clients in parallel)
 *   --status  Read-only status check (never restarts any client)
 *   (none)    Single-pass inject into running clients with active CDP ports
 */
import { APP_DESKTOP, hasDebugPortFlag } from './apps.mjs';
import {
  AgentFinderWatcher,
  injectAppOnce,
  resolveClientAdapter,
} from './cdp-daemon.mjs';
import { APP_CODEX } from '../codex/app.mjs';
import { APP_DSH } from '../dsh/app.mjs';

function resolveClientSpecs(bundleInput) {
  const bundles = bundleInput?.bundles || {};
  const desktopBundle = bundles.desktop || {
    overlay: bundleInput?.overlay,
    fingerprint: bundleInput?.fingerprint,
  };
  const specs = [];
  if (desktopBundle?.overlay && desktopBundle?.fingerprint) {
    specs.push({ appCfg: APP_DESKTOP, bundle: desktopBundle });
  }
  const codexBundle = bundles.codex;
  if (codexBundle?.overlay && codexBundle?.fingerprint) {
    specs.push({ appCfg: APP_CODEX, bundle: codexBundle });
  }
  const dshBundle = bundles.dsh;
  if (dshBundle?.overlay && dshBundle?.fingerprint) {
    specs.push({ appCfg: APP_DSH, bundle: dshBundle });
  }
  return specs;
}

export async function runCli(argv, bundleInput) {
  const clients = resolveClientSpecs(bundleInput);

  if (argv.includes('--status')) {
    console.log('=== agent-finder Status ===');
    for (const { appCfg, bundle } of clients) {
      console.log(`Overlay fingerprint (${appCfg.id}): ${bundle.fingerprint}`);
    }
    for (const { appCfg } of clients) {
      const adapter = resolveClientAdapter(appCfg);
      const bundlePath = adapter.findBundle();
      const rawProc = adapter.findMainProcess();
      const proc = rawProc && adapter.verifyProcess(rawProc) ? rawProc : null;
      const hasFlag = proc ? hasDebugPortFlag(proc) : false;
      const cdp = proc ? await adapter.probeCdpPort(proc.pid) : null;
      const portText = cdp ? `${cdp.port}${cdp.source ? ` (${cdp.source})` : ''}` : 'none';
      console.log(
        `- ${appCfg.name}: installed=${bundlePath || 'no'} | running=${proc ? `PID ${proc.pid}` : 'no'} | debugFlag=${hasFlag ? 'yes' : 'no'} | cdpPort=${portText}`
      );
    }
    return;
  }

  if (argv.includes('--watch')) {
    const watchers = clients.map(({ appCfg, bundle }) => new AgentFinderWatcher(bundle, appCfg));
    const shutdown = () => {
      for (const w of watchers) w.stop();
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    await Promise.all(watchers.map((w) => w.runLoop()));
    return;
  }

  for (const { appCfg, bundle } of clients) {
    const res = await injectAppOnce(bundle, appCfg);
    if (res.running && res.port) {
      console.log(`[agent-finder] ${appCfg.name}: Injected into ${res.injected} target(s) on port ${res.port}.`);
    } else if (res.running) {
      console.log(
        `[agent-finder] ${appCfg.name}: Running without active CDP port. Start the watcher with --watch.`
      );
    } else {
      console.log(`[agent-finder] ${appCfg.name}: Not running.`);
    }
  }
}
