# leader0-docs

The docs for [leader0](https://github.com/aperiodic-io/leader0), the leaderless message broker for
market data, at **https://aperiodic-io.github.io/leader0-docs/**. They moved here from leader0.com
(`aperiodic-io/frontend`, `apps/leader0`) on 17 Dec 2026; leader0.com's `/docs` links and
redirects point here.

[Astro](https://astro.build) and [Starlight](https://starlight.astro.build) build them to static
HTML, with Pagefind search. One Markdown file per page in `src/content/docs`; the sidebar groups
follow the folders and are listed in `astro.config.mjs`.

```
src/
  content/docs/  the pages, as Markdown
  components/    Starlight overrides: the page title with Copy page, Markdown and Open in
                 Claude/ChatGPT, and the route middleware that adds each page's card and JSON-LD
  pages/         each page's Markdown twin (<page>.md) and its 1200×630 social card (og/<page>.png)
  og/            the social cards' renderer and its fonts
  seo.ts         the site's address (SITE and BASE), cards and JSON-LD
  base-links.mjs prefixes root-relative links written in Markdown with the base path
  styles/        docs.css, the colours and fonts of leader0.com
public/          favicon
```

Also built: `/llms.txt`, `/llms-full.txt` and `/llms-small.txt` (`starlight-llms-txt`, with the
agent guidance in `astro.config.mjs`), and the sitemap.

## Commands

Node 22 (`.nvmrc`).

```bash
npm install
npm run dev        # http://localhost:4321/leader0-docs/
npm run build      # dist/; fails on a broken internal link (starlight-links-validator)
npm run typecheck  # astro check
npm run format     # Prettier (format:fix to write)
```

Write links between pages from the docs' root (`/concepts/streams`): `src/base-links.mjs` adds the
base path, so moving the docs to their own domain means changing only `SITE` and `BASE` in
`src/seo.ts`.

## Publishing

`.github/workflows/docs.yml` builds every pull request and publishes `main` to GitHub Pages, whose
source must be **GitHub Actions** (Settings → Pages).
