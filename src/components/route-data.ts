import { defineRouteMiddleware } from '@astrojs/starlight/route-data';

import { gitDates } from '~/lib/git';
import {
  canonicalUrl,
  cardPath,
  docsCard,
  docsJsonLd,
  docsPath,
  jsonLdScript,
} from '~/seo';

/** Each docs page's own social card and its JSON-LD. */
export const onRequest = defineRouteMiddleware(({ locals }) => {
  const route = locals.starlightRoute;
  const { id, filePath, data } = route.entry;
  const path = docsPath(id);
  const image = canonicalUrl(cardPath(path));
  const alt = docsCard(id, data.title).title;

  route.head = [
    ...route.head,
    ...[
      { property: 'og:image', content: image },
      { property: 'og:image:type', content: 'image/png' },
      { property: 'og:image:width', content: '1200' },
      { property: 'og:image:height', content: '630' },
      { property: 'og:image:alt', content: alt },
      { name: 'twitter:image', content: image },
      { name: 'twitter:image:alt', content: alt },
    ].map((attrs) => ({ tag: 'meta' as const, attrs })),
    {
      tag: 'link',
      attrs: {
        rel: 'alternate',
        type: 'text/markdown',
        href: canonicalUrl(`/${id || 'index'}.md`),
      },
    },
    {
      tag: 'script',
      attrs: { type: 'application/ld+json' },
      content: jsonLdScript(
        docsJsonLd({
          path,
          title: data.title,
          description: data.description,
          modified: filePath ? gitDates(filePath).modified : undefined,
        }),
      ),
    },
  ];
});
