/**
 * Shared pre-paint theme & embed URL parsing rules.
 * Mirrors `share.$publicSiteId.tsx` route acceptance and `validateSiteSearch` (`site-search.ts`)
 * so the pre-paint `<script>` in `__root.tsx` never diverges from client route parsing.
 */
export const SHARE_ROUTE_PATH_RE = /^\/share\/(?:[a-z0-9]{6}(?:\/|$)|[a-z0-9]{7,64}$)/;

export function isShareEmbedLocation(pathname: string, search: string): boolean {
  if (!SHARE_ROUTE_PATH_RE.test(pathname)) return false;
  return new URLSearchParams(search).get("embed") === "true";
}

export const PRE_PAINT_THEME_SCRIPT =
  "try{var d=document.documentElement;var sh=/^\\/share\\/(?:[a-z0-9]{6}(?:\\/|$)|[a-z0-9]{7,64}$)/.test(location.pathname);var s=sh?new URLSearchParams(location.search):null;var qt=s&&s.get('theme');var em=!!(s&&s.get('embed')==='true');var pref=qt==='dark'||qt==='light'||qt==='system'?qt:(em?'system':(localStorage.getItem('evumi-theme')||localStorage.getItem('mizu-theme')));if(pref==='dark'||((!pref||pref==='system')&&matchMedia('(prefers-color-scheme: dark)').matches))d.classList.add('dark');if(em)d.setAttribute('data-evumi-embed','true');else d.removeAttribute('data-evumi-embed')}catch(e){}";
