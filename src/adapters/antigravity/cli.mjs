/**
 * agent-finder CLI entry point for Antigravity Desktop.
 * Flags:
 *   --watch   Keep running in event-driven daemon mode (LaunchAgent default)
 *   --status  Read-only status check (never restarts Antigravity)
 *   (none)    Single-pass inject into running Antigravity instance with CDP port
 */
import { APP_DESKTOP, findAppBundle, findMainProcess, hasDebugPortFlag } from './apps.mjs';
import { AgentFinderWatcher, injectAppOnce, probeAppCdpPort } from './cdp-daemon.mjs';

export async function runCli(argv, bundle) {
  if (argv.includes('--status')) {
    const bundlePath = findAppBundle(APP_DESKTOP);
    const proc = findMainProcess(APP_DESKTOP);
    const hasFlag = proc ? hasDebugPortFlag(proc) : false;
    const cdp = proc ? await probeAppCdpPort(proc.pid) : null;
    console.log('=== agent-finder Status ===');
    console.log(`Overlay fingerprint: ${bundle.fingerprint}`);
    console.log(
      `- ${APP_DESKTOP.name}: installed=${bundlePath || 'no'} | running=${proc ? `PID ${proc.pid}` : 'no'} | debugFlag=${hasFlag ? 'yes' : 'no'} | cdpPort=${cdp ? cdp.port : 'none'}`
    );
    return;
  }

  if (argv.includes('--watch')) {
    const watcher = new AgentFinderWatcher(bundle, APP_DESKTOP);
    const shutdown = () => {
      watcher.stop();
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    await watcher.runLoop();
    return;
  }

  const res = await injectAppOnce(bundle, APP_DESKTOP);
  if (res.running && res.port) {
    console.log(`[agent-finder] Injected into ${res.injected} target(s) on port ${res.port}.`);
  } else if (res.running) {
    console.log('[agent-finder] Antigravity is running without --remote-debugging-port. Start the watcher with --watch.');
  } else {
    console.log('[agent-finder] Antigravity is not running.');
  }
}
