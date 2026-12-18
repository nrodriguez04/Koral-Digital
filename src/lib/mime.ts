/**
 * Builds a plain-text email in RFC 5322 form, for mail APIs that take the raw message (Gmail's
 * `users.messages.send`). Plain text on purpose: one-to-one emails without HTML look like what
 * they are and reach inboxes more often.
 */

export type MimeInput = {
  from: { name: string; email: string };
  to: string;
  subject: string;
  text: string;
  inReplyTo?: string | null;
  references?: string | null;
  headers?: Record<string, string>;
};

const isAscii = (s: string) => /^[\x20-\x7e]*$/.test(s);

/** RFC 2047 encoded-word for headers that are not plain ASCII. */
export function encodeHeader(value: string): string {
  if (isAscii(value)) return value;
  return `=?UTF-8?B?${Buffer.from(value, 'utf8').toString('base64')}?=`;
}

function encodeName(name: string): string {
  if (!isAscii(name)) return encodeHeader(name);
  return /[(),.:;<>@[\]\\"]/.test(name) ? `"${name.replace(/(["\\])/g, '\\$1')}"` : name;
}

/** Headers may not carry line breaks: a value with one could add headers of its own. */
const oneLine = (s: string) => s.replace(/[\r\n]+/g, ' ').trim();

export function buildMime(input: MimeInput): string {
  const text = input.text.replace(/\r\n?/g, '\n');
  const lines = text.split('\n');
  const plain = lines.every((l) => isAscii(l.replace(/\t/g, ' ')) && l.length <= 900);
  const headers: [string, string][] = [
    ['From', `${encodeName(oneLine(input.from.name))} <${oneLine(input.from.email)}>`],
    ['To', oneLine(input.to)],
    ['Subject', encodeHeader(oneLine(input.subject))],
    ['MIME-Version', '1.0'],
    ['Content-Type', 'text/plain; charset=UTF-8'],
    ['Content-Transfer-Encoding', plain ? '7bit' : 'base64'],
  ];
  if (input.inReplyTo) headers.push(['In-Reply-To', oneLine(input.inReplyTo)]);
  if (input.references) headers.push(['References', oneLine(input.references)]);
  for (const [k, v] of Object.entries(input.headers ?? {})) headers.push([k, oneLine(v)]);

  const body = plain
    ? lines.join('\r\n')
    : (Buffer.from(text, 'utf8')
        .toString('base64')
        .match(/.{1,76}/g)
        ?.join('\r\n') ?? '');
  return `${headers.map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n${body}\r\n`;
}
