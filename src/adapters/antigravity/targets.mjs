/**
 * CDP Target allowlist, WebSocket URL validation, and injection payload wrapper
 * for Antigravity Desktop.
 */
import { APP_DESKTOP } from './apps.mjs';

export const IGNORED_TARGET_TYPES = new Set([
  'worker',
  'service_worker',
  'shared_worker',
  'background_page',
]);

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
  if (typeof rawURL !== 'string' || !rawURL || appCfg.id !== APP_DESKTOP.id) return false;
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
    return { kind: 'main' };
  }
  return null;
}

export function buildInjectionPayload(classification, baseSource, options = {}) {
  const { fingerprint } = options;
  if (!classification || classification.kind !== 'main') return '';
  return `window.__agentFinderRequestedFingerprint = ${JSON.stringify(fingerprint)};\n${baseSource}`;
}
