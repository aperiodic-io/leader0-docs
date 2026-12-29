import type { APIRoute, GetStaticPaths } from 'astro';
import { getCollection } from 'astro:content';

import { pageMarkdown } from '~/lib/markdown';

/** Every docs page as Markdown at its own URL plus `.md`, for agents and "View as Markdown". */
export const getStaticPaths = (async () => {
  const pages = await getCollection('docs');

  return pages.map((page) => ({
    params: { slug: page.id },
    props: { title: page.data.title, body: page.body },
  }));
}) satisfies GetStaticPaths;

export const GET: APIRoute = ({ props }) =>
  new Response(pageMarkdown(props.title, props.body), {
    headers: { 'Content-Type': 'text/markdown; charset=utf-8' },
  });
