/**
 * CDP Target allowlist, WebSocket URL validation, and injection payload wrapper
 * for Antigravity Desktop, Codex Desktop, and DeepSeek Harness Desktop.
 */
import { APP_DESKTOP } from './apps.mjs';
import { CODEX_APP_ID, CODEX_ORIGIN_GUARD, isCodexMainTargetUrl } from '../codex/targets.mjs';
import { DSH_APP_ID, DSH_ORIGIN_GUARD, isDshMainTargetUrl } from '../dsh/targets.mjs';

export const IGNORED_TARGET_TYPES = new Set([
  'worker',
  'service_worker',
  'shared_worker',
  'background_page',
]);

export const ANTIGRAVITY_ORIGIN_GUARD =
  `try{const _p=String(location.protocol||"").toLowerCase(),_h=String(location.hostname||"").toLowerCase();` +
  `const _ok=_p==="file:"||_p==="vscode-file:"||_p==="vscode-webview:"||` +
  `((_p==="http:"||_p==="https:")&&(_h==="127.0.0.1"||_h==="localhost"||_h==="::1"||_h==="[::1]"));` +
  `if(!_ok)return;}catch{return;}`;

export function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
}

export function validateCdpWsUrl(rawUrl, expectedPort, expectedPathPrefix = '/devtools/') {
  if (typeof rawUrl !== 'string' || !rawUrl) return null;
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    return null;
  }
  if (u.protocol !== 'ws:') return null;
  if (u.username || u.password) return null;
  if (!isLoopbackHost(u.hostname)) return null;
  if (Number(u.port) !== Number(expectedPort)) return null;
  if (!u.pathname.startsWith(expectedPathPrefix)) return null;
  return u.toString();
}

export function isMainTargetUrl(rawURL, appCfg = APP_DESKTOP) {
  if (typeof rawURL !== 'string' || !rawURL || !appCfg) return false;
  if (appCfg.id === CODEX_APP_ID) {
    return isCodexMainTargetUrl(rawURL);
  }
  if (appCfg.id === DSH_APP_ID) {
    return isDshMainTargetUrl(rawURL);
  }
  if (appCfg.id !== APP_DESKTOP.id) return false;
  const lower = rawURL.toLowerCase();
  if (lower.startsWith('data:text/html')) return true;
  let u;
  try {
    u = new URL(rawURL);
  } catch {
    return false;
  }
  if (u.username || u.password) return false;
  return (u.protocol === 'http:' || u.protocol === 'https:') && isLoopbackHost(u.hostname);
}

export function classifyTarget(target, appCfg = APP_DESKTOP) {
  if (!target || !target.id || IGNORED_TARGET_TYPES.has(target.type)) return null;
  if (target.type === 'page' && isMainTargetUrl(target.url, appCfg)) {
    if (appCfg?.id === CODEX_APP_ID) return { kind: 'main', appId: CODEX_APP_ID };
    if (appCfg?.id === DSH_APP_ID) return { kind: 'main', appId: DSH_APP_ID };
    return { kind: 'main' };
  }
  return null;
}

export function getOriginGuardSnippet(appId = APP_DESKTOP.id) {
  if (appId === CODEX_APP_ID) return CODEX_ORIGIN_GUARD;
  if (appId === DSH_APP_ID) return DSH_ORIGIN_GUARD;
  return ANTIGRAVITY_ORIGIN_GUARD;
}

export function buildInjectionPayload(classification, baseSource, options = {}) {
  const { fingerprint, appId } = options;
  if (!classification || classification.kind !== 'main') return '';
  const targetAppId = appId || classification.appId || APP_DESKTOP.id;
  const guard = getOriginGuardSnippet(targetAppId);
  return (
    `(() => {\n` +
    `${guard}\n` +
    `window.__agentFinderRequestedFingerprint = ${JSON.stringify(fingerprint)};\n` +
    `${baseSource}\n` +
    `})();`
  );
}
