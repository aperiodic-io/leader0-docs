import { globSync, readFileSync } from 'node:fs';

import { satteri } from '@astrojs/markdown-satteri';
import starlight from '@astrojs/starlight';
import { defineConfig } from 'astro/config';
import starlightLinksValidator from 'starlight-links-validator';
import starlightLlmsTxt from 'starlight-llms-txt';

import { baseLinks } from './src/base-links.mjs';
import { BASE, DOCS_REPO_URL, LEADER0_URL, SITE, SITE_URL } from './src/seo.ts';

export default defineConfig({
  site: SITE,
  base: BASE,
  trailingSlash: 'ignore',
  markdown: { processor: satteri({ hastPlugins: [baseLinks(BASE)] }) },
  integrations: [
    starlight({
      title: 'leader0',
      description:
        'Docs for leader0, the leaderless message broker for AI agent sessions and market data.',
      logo: { src: './src/assets/mark.svg', replacesTitle: false },
      favicon: '/favicon.svg',
      editLink: { baseUrl: `${DOCS_REPO_URL}/edit/main/` },
      lastUpdated: true,
      customCss: ['./src/styles/docs.css'],
      expressiveCode: {
        themes: ['vesper', 'min-light'],
        // Vesper's mint becomes grey: orange is the only signal colour.
        customizeTheme: (theme) => {
          for (const { settings } of theme.settings)
            if (settings.foreground?.toLowerCase() === '#99ffe4')
              settings.foreground = '#c4c2bd';
          return theme;
        },
        // Commands wrap, and lose the drawn terminal window.
        defaultProps: {
          overridesByLang: { 'sh,bash': { frame: 'none', wrap: true } },
        },
        styleOverrides: {
          borderRadius: '4px',
          borderColor: 'var(--sl-color-hairline-light)',
          codeBackground: 'var(--l0-soft)',
          frames: {
            shadowColor: 'transparent',
            editorTabBarBackground: 'var(--l0-soft)',
            editorActiveTabBackground: 'var(--l0-soft)',
            editorActiveTabIndicatorTopColor: 'transparent',
            editorActiveTabIndicatorBottomColor: 'transparent',
          },
        },
      },
      // Each page's card and JSON-LD.
      routeMiddleware: './src/components/route-data.ts',
      head: [
        {
          tag: 'meta',
          attrs: {
            name: 'robots',
            content: 'index, follow, max-image-preview:large, max-snippet:-1',
          },
        },
        {
          tag: 'link',
          attrs: { rel: 'preconnect', href: 'https://fonts.googleapis.com' },
        },
        {
          tag: 'link',
          attrs: {
            rel: 'stylesheet',
            href: 'https://fonts.googleapis.com/css2?family=Geist:wght@400;500;600&family=Geist+Mono:wght@400;500&display=swap',
          },
        },
      ],
      components: {
        Footer: './src/components/Footer.astro',
        PageTitle: './src/components/PageTitle.astro',
        SocialIcons: './src/components/HeaderLinks.astro',
        ThemeProvider: './src/components/ThemeProvider.astro',
      },
      plugins: [
        starlightLinksValidator(),
        starlightLlmsTxt({
          projectName: 'leader0',
          description:
            'leader0 is a durable, leaderless message broker you run yourself, written in Rust (Apache-2.0), used for AI agent sessions (one stream per session) and for market data. Any node accepts any write; an append is acknowledged once 2 of 3 nodes hold it; retries and redundant copies are dropped by dedup id when a window is set; a reader’s cursor is valid on every node.',
          details: AGENT_GUIDANCE(),
          promote: [
            'index',
            'quickstart',
            'use-cases/agent-sessions',
            'concepts/**',
          ],
          demote: ['reference/**'],
        }),
      ],
      sidebar: [
        {
          label: 'Start here',
          items: [
            { label: 'What is leader0?', slug: 'index' },
            'quickstart',
            'fit',
          ],
        },
        {
          label: 'Use cases',
          items: [
            'use-cases/agent-sessions',
            'use-cases/capture-exchange-market-data',
            'use-cases/replay-market-data-for-backtesting',
            'use-cases/kafka-alternative-for-market-data',
          ],
        },
        {
          label: 'Concepts',
          items: [{ autogenerate: { directory: 'concepts' } }],
        },
        {
          label: 'Guides',
          items: [{ autogenerate: { directory: 'guides' } }],
        },
        {
          label: 'Operate',
          items: [{ autogenerate: { directory: 'operate' } }],
        },
        {
          label: 'Reference',
          items: [{ autogenerate: { directory: 'reference' } }],
        },
        {
          label: 'Compare',
          items: [
            'compare/kafka',
            'compare/redpanda',
            'compare/pulsar',
            'compare/nats',
            'compare/warpstream',
            'compare/aeron',
            'compare/chronicle-queue',
            {
              label: 'Benchmarks',
              link: 'https://github.com/aperiodic-io/market-message-broker-benchmarks',
            },
          ],
        },
        {
          label: 'More',
          items: [
            'faq',
            'editions',
            { label: 'leader0.com', link: LEADER0_URL },
          ],
        },
      ],
    }),
  ],
});

/** What a coding agent should know before it writes leader0 code: llms.txt's own section. */
function AGENT_GUIDANCE() {
  return [
    'Agent guidance:',
    '',
    '- There is no hosted service: you run leader0 yourself. For local development run one node from the image `ghcr.io/aperiodic-io/leader0:0.9.0` or the Linux tarball on the GitHub release (`leader0-node init --nodes 1`, then `serve`); no Rust build is needed. See https://aperiodic-io.github.io/leader0-docs/quickstart/.',
    '- For AI agents, use one stream per session (`<tenant>/sessions/<id>`), a dedup id that names the step, and your own backend between the browser and leader0. 0.9 has no adapters for agent frameworks and is not a workflow engine. See https://aperiodic-io.github.io/leader0-docs/use-cases/agent-sessions/.',
    '- The SDKs are Rust (`cargo add leader0-client@0.9`), Go (`go get github.com/aperiodic-io/leader0/clients/go@v0.9.0`), Python 3.10+ (`pip install leader0-client`, imported as `leader0_client`), and C and C++ (source tarballs on the GitHub release). TypeScript for Node.js and Bun builds from `clients/typescript` and is not on npm yet. leader0 has no HTTP API: clients speak its own protocol.',
    '- Deduplication by dedup id is off until every node sets `dedup_window_ms` (300000, five minutes, on raw market data). Exact retries of a batch are stored once either way.',
    '- Every event needs a time (u64 microseconds), a dedup id (bytes) and a payload. Use a stable id from the source (an exchange trade id, an agent’s step id), not a random one, or deduplication cannot work.',
    '- A producer name is one producer at a time. Two running producers must use two writer names; never reuse a writer name and epoch by hand.',
    '- `send` only buffers. Call `flush`/`sync` (Rust) or `Flush`/`Sync` (Go) and check the error: an event is durable only after `sync` returns Ok.',
    '- Order is exact per writer. Across writers there is no total order: readers get writers interleaved in the order the node they read stored them.',
    '- To resume after a restart use a consumer group (`Start::Committed`) and call `commit`, or save a `Cursor` yourself. A cursor works on every node.',
    '- A batch holds at most 4,096 events or 1 MiB.',
    '',
    '## Pages',
    '',
    ...globSync('src/content/docs/**/*.{md,mdx}').toSorted().map(pageLink),
  ].join('\n');
}

/** A page's Markdown twin, its title and its description, as one llms.txt entry. */
function pageLink(file) {
  const page = readFileSync(file, 'utf8');
  const field = (name) =>
    page.match(new RegExp(`^${name}: (.*)$`, 'm'))?.[1].replace(/^'|'$/g, '');
  const id = file.replace(/^src\/content\/docs\/|\.mdx?$/g, '');
  return `- [${field('title')}](${SITE_URL}/${id}.md): ${field('description')}`;
}
