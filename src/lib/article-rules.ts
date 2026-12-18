export const ARTICLE_LIMITS = {
  title: [5, 120],
  description: [50, 200],
  body: [1500, 60000],
  coverAlt: [5, 250],
} as const;

export const coverPath = (file: string) => `/insights/covers/${file}`;

/** Slugs that would collide with a route under /insights. */
export const RESERVED_SLUGS = ['covers'];

export const readingMinutes = (body: string) =>
  Math.max(1, Math.round(body.split(/\s+/).filter(Boolean).length / 230));

/** Formatting the public page would print as raw symbols (see renderMarkdown in markdown.tsx). */
const UNSUPPORTED: [RegExp, string][] = [
  [/^#\s/m, 'a level-1 heading (the title is shown already; start at ##)'],
  [/^#{4,}\s/m, 'headings below ###'],
  [/!\[[^\]]*\]\(/, 'images in the text (use the cover image)'],
  [/^\s*(```|~~~)/m, 'code blocks'],
  [/^\s*\|.*\|\s*$/m, 'tables'],
  [/<\/?[a-z][^>]*>/i, 'HTML tags'],
];

export function unsupportedFormatting(body: string): string[] {
  return UNSUPPORTED.filter(([re]) => re.test(body)).map(([, what]) => what);
}
