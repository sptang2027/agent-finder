/**
 * CDP Target allowlist and runtime origin guard helpers for Codex Desktop (app://-/).
 */
export const CODEX_APP_ID = 'codex';

export const CODEX_ORIGIN_GUARD =
  `try{if(location.protocol!=="app:"||location.hostname!=="-")return;}catch{return;}`;

export function isCodexMainTargetUrl(rawURL) {
  if (typeof rawURL !== 'string' || !rawURL) return false;
  let u;
  try {
    u = new URL(rawURL);
  } catch {
    return false;
  }
  if (u.username || u.password) return false;
  return u.protocol === 'app:' && u.hostname === '-';
}

export function classifyCodexTarget(target) {
  if (!target || !target.id) return null;
  if (target.type === 'page' && isCodexMainTargetUrl(target.url)) {
    return { kind: 'main', appId: CODEX_APP_ID };
  }
  return null;
}
