import { SITE_URL } from '~/seo';

/** A docs page as Markdown for an agent: no MDX tags, and links that work outside the site. */
export const pageMarkdown = (title: string, body = '') =>
  `# ${title}\n\n${body
    .replace(/^import .* from '@astrojs\/starlight\/components';\n+/m, '')
    .replace(/^<TabItem label="(.*)">$/gm, '**$1**')
    .replace(/^<\/?(?:Steps|Tabs|TabItem).*>\n+/gm, '')
    .replaceAll('](/', `](${SITE_URL}/`)}`;
