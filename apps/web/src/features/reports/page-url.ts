/** Recorded paths are untrusted. Always keep navigation on the tracked site. */
export function reportPageUrl(domain: string | undefined, path: string): string | undefined {
  if (!domain || !path.startsWith('/') || path.startsWith('//') || /[\\\u0000-\u0020\u007f]/.test(path)) return;
  try {
    const base = new URL(`https://${domain}`);
    if (base.username || base.password || base.pathname !== '/' || base.search || base.hash) return;
    const target = new URL(path, base);
    if (target.origin !== base.origin) return;
    return target.href;
  } catch { return; }
}
