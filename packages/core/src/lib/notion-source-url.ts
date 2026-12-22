/** Parse source identity locally. Never fetch, retain query values or follow redirects. */
export function parseNotionSourceUrl(input: string) {
  const text = input.trim();
  if (
    text.length > 2048 ||
    /[\s\\]/u.test(text) ||
    [...text].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)
  )
    return null;
  const authority = /^https:\/\/([^/?#]+)/i.exec(text)?.[1];
  if (!authority || /[@:%]/.test(authority)) return null;
  try {
    const rawPath = text.slice(text.indexOf('/', 8)).split(/[?#]/)[0]!;
    if (
      decodeURIComponent(rawPath)
        .split('/')
        .some((s) => s === '.' || s === '..')
    )
      return null;
    const url = new URL(text);
    const host = url.hostname;
    const app = host === 'app.notion.com';
    if (
      !(
        app ||
        host === 'notion.so' ||
        host === 'www.notion.so' ||
        /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.notion\.site$/.test(host)
      )
    )
      return null;
    const path = decodeURIComponent(url.pathname);
    if (
      /%2f|%5c/i.test(url.pathname) ||
      /\\/.test(path) ||
      [...path].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)
    )
      return null;
    const segment = (
      app ? /^\/p\/([^/]+)\/?$/ : /^\/(?:[a-z0-9][a-z0-9_-]*\/)?([^/]+)\/?$/i
    ).exec(path)?.[1];
    const uuid = '(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})';
    const pathId =
      segment &&
      new RegExp('(?:^|-)(' + uuid + ')$', 'i')
        .exec(segment)?.[1]
        ?.replaceAll('-', '')
        .toLowerCase();
    if (!pathId) return null;
    const pages = url.searchParams.getAll('p');
    if (
      pages.length > 1 ||
      (pages.length && !new RegExp('^' + uuid + '$', 'i').test(pages[0]!))
    )
      return null;
    const id = pages[0]?.replaceAll('-', '').toLowerCase() ?? pathId;
    const canonicalUrl = 'https://www.notion.so/' + id;
    const urls = [
      canonicalUrl,
      'https://notion.so/' + id,
      'https://app.notion.com/p/' + id,
    ];
    if (id === pathId) urls.push(url.origin + url.pathname);
    return {
      provider: 'notion' as const,
      id,
      canonicalUrl,
      lookupUrl: id === pathId ? url.origin + url.pathname : canonicalUrl,
      urls: [...new Set(urls)],
    };
  } catch {
    return null;
  }
}
