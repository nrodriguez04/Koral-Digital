import { createElement, Fragment } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { renderMarkdown } from '@/lib/markdown';

const render = (body: string) => renderToStaticMarkup(createElement(Fragment, null, ...renderMarkdown(body)));

describe('Insights Markdown ordered lists', () => {
  it('renders blank-separated numbered items as a single list', () => {
    const html = render('1. **First**\n\n2. Second\n\n3. Third\n\n4. Fourth');
    expect(html).toBe('<ol><li><strong>First</strong></li><li>Second</li><li>Third</li><li>Fourth</li></ol>');
  });

  it('continues numbering for repeated Markdown markers and CRLF line endings', () => {
    expect(render('1. One\r\n\r\n1. Two\r\n1. Three')).toBe(
      '<ol><li>One</li><li>Two</li><li>Three</li></ol>',
    );
  });

  it('starts a fresh list after other content and preserves an explicit start', () => {
    expect(render('1. First\n\n2. Second\n\nA paragraph.\n\n## Another section\n\n5. Fifth\n6. Sixth')).toBe(
      '<ol><li>First</li><li>Second</li></ol><p>A paragraph.</p><h2 id="another-section">Another section</h2><ol start="5"><li>Fifth</li><li>Sixth</li></ol>',
    );
  });

  it('does not consume a bullet list or blockquote', () => {
    expect(render('1. First\n\n- Bullet\n\n> Note')).toBe(
      '<ol><li>First</li></ol><ul><li>Bullet</li></ul><blockquote>Note</blockquote>',
    );
  });
});
