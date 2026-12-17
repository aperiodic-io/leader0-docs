import type { APIRoute, GetStaticPaths } from 'astro';
import { getCollection } from 'astro:content';

import { renderCard } from '~/og/card';
import { type Card, cardPath, docsCard, docsPath } from '~/seo';

/** Each docs page's social card, drawn at build time. */
export const getStaticPaths = (async () => {
  const docs = await getCollection('docs');

  return docs.map((entry) => ({
    params: {
      card: cardPath(docsPath(entry.id)).slice('/og/'.length, -'.png'.length),
    },
    props: docsCard(entry.id, entry.data.title),
  }));
}) satisfies GetStaticPaths;

export const GET: APIRoute<Card> = ({ props }) =>
  new Response(new Uint8Array(renderCard(props)), {
    headers: { 'Content-Type': 'image/png' },
  });
