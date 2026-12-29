// Addresses, social cards and JSON-LD. Free of import.meta.env, so astro.config.mjs can import it.

/** Where the docs are served: GitHub Pages for this repository. A custom domain changes only these two. */
export const SITE = 'https://aperiodic-io.github.io';
export const BASE = '/leader0-docs';

export const SITE_URL = `${SITE}${BASE}`;
export const LEADER0_URL = 'https://leader0.com';
export const CONTACT_URL = 'https://aperiodic.io/contact';
export const REPO_URL = 'https://github.com/aperiodic-io/leader0';
export const DOCS_REPO_URL = 'https://github.com/aperiodic-io/leader0-docs';

/** A docs entry's path under BASE: the entry `index` is the docs' home. */
export const docsPath = (id: string) =>
  id === '' || id === 'index' ? '/' : `/${id}/`;

export const canonicalUrl = (path: string) => `${SITE_URL}${path}`;

/** Where a page's 1200×630 card is built (src/pages/og/[...card].png.ts): `/` is `/og/index.png`. */
export const cardPath = (path: string) =>
  `/og/${path.replace(/^\/|\/$/g, '') || 'index'}.png`;

export type Card = {
  /** The mono line under the title. */
  label: string;
  title: string;
};

/** A docs page's card: its title, and its sidebar group from the folder it sits in. */
export const docsCard = (id: string, title: string): Card => {
  const group = id.includes('/') ? id.split('/')[0] : undefined;

  return {
    label: group
      ? `Docs · ${group.charAt(0).toUpperCase()}${group.slice(1)}`
      : 'Docs',
    title,
  };
};

/** JSON for a <script type="application/ld+json">: `<` escaped so no string can close the tag. */
export const jsonLdScript = (data: object) =>
  JSON.stringify(data).replaceAll('<', '\\u003c');

const ORGANIZATION = {
  '@type': 'Organization',
  '@id': 'https://aperiodic.io/#organization',
  name: 'Aperiodic',
  url: 'https://aperiodic.io',
  sameAs: ['https://github.com/aperiodic-io'],
};

/** A docs page as a technical article about leader0 (described on leader0.com), and where it sits. */
export const docsJsonLd = ({
  path,
  title,
  description,
  modified,
}: {
  path: string;
  title: string;
  description: string | undefined;
  modified: Date | undefined;
}) => ({
  '@context': 'https://schema.org',
  '@graph': [
    {
      '@type': 'TechArticle',
      headline: title,
      description,
      url: canonicalUrl(path),
      mainEntityOfPage: canonicalUrl(path),
      image: canonicalUrl(cardPath(path)),
      dateModified: modified?.toISOString(),
      inLanguage: 'en',
      author: ORGANIZATION,
      publisher: ORGANIZATION,
      about: { '@id': `${LEADER0_URL}/#software`, name: 'leader0' },
    },
    {
      '@type': 'BreadcrumbList',
      itemListElement: [
        { name: 'leader0', item: `${LEADER0_URL}/` },
        { name: 'Docs', item: canonicalUrl('/') },
        ...(path === '/' ? [] : [{ name: title, item: canonicalUrl(path) }]),
      ].map((item, index) => ({
        '@type': 'ListItem',
        position: index + 1,
        ...item,
      })),
    },
  ],
});
