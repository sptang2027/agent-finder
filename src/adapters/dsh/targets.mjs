/**
 * CDP Target allowlist and runtime origin guard helpers for DeepSeek Harness Desktop (dsh-app://app/).
 */
export const DSH_APP_ID = 'dsh';

export const DSH_ORIGIN_GUARD =
  `try{if(location.protocol!=="dsh-app:"||location.hostname!=="app")return;}catch{return;}`;

export function isDshMainTargetUrl(rawURL) {
  if (typeof rawURL !== 'string' || !rawURL) return false;
  let u;
  try {
    u = new URL(rawURL);
  } catch {
    return false;
  }
  if (u.username || u.password) return false;
  return u.protocol === 'dsh-app:' && u.hostname === 'app';
}

export function classifyDshTarget(target) {
  if (!target || !target.id) return null;
  if (target.type === 'page' && isDshMainTargetUrl(target.url)) {
    return { kind: 'main', appId: DSH_APP_ID };
  }
  return null;
}
