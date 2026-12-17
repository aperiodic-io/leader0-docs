/**
 * Prefixes root-relative links in Markdown (`/concepts/streams`) with the site's base path.
 * Starlight prefixes its own links (sidebar, assets, search) but not those written in a page.
 */
export const baseLinks = (base) => ({
  name: 'base-links',
  element: {
    filter: ['a'],
    visit(node, ctx) {
      const href = node.properties?.href;
      if (
        typeof href === 'string' &&
        href.startsWith('/') &&
        !href.startsWith('//') &&
        !href.startsWith(`${base}/`)
      )
        ctx.setProperty(node, 'href', `${base}${href}`);
    },
  },
});
