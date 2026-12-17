/** Only hand off a live public origin. Deployment paths, signatures, query
 * parameters, repository names and local project paths stay on the device. */
export function studioLaunchUrl(app: OrionCloudApp | null): string | null {
  if (app?.status !== 'deployed') return null;
  try {
    const site = new URL(app.url);
    if (site.protocol !== 'https:' || site.port || site.username || site.password) return null;
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(site.hostname) || /\.(?:local|internal|localhost)$/i.test(site.hostname)) return null;
    const target = new URL('https://durango.sh/studio/ads/new');
    target.searchParams.set('effect', 'app-demo');
    target.searchParams.set('website', site.origin);
    target.searchParams.set('subject', site.hostname);
    return target.href;
  } catch {
    return null;
  }
}
