import type { Metadata } from 'next';
import { Button } from '@/components/ui/button';
import { isDatabaseConfigured } from '@/db';
import { getSiteSettings } from '@/lib/settings';
import { unsubscribeTarget } from '@/server/outreach';

export const metadata: Metadata = { title: 'Unsubscribe', robots: { index: false, follow: false } };
export const dynamic = 'force-dynamic';

/** j***@example.com: enough to recognise, not enough to harvest. */
const mask = (email: string) => {
  const [name = '', domain = ''] = email.split('@');
  return `${name.slice(0, 1)}***@${domain}`;
};

/** Where an outreach email's unsubscribe link leads. The button posts to /api/unsubscribe/<token>. */
export default async function UnsubscribePage({
  params,
  searchParams,
}: {
  params: Promise<{ token: string }>;
  searchParams: Promise<{ done?: string }>;
}) {
  const { token } = await params;
  const { done } = await searchParams;
  const [site, target] = await Promise.all([
    getSiteSettings(),
    isDatabaseConfigured() ? unsubscribeTarget(token) : null,
  ]);
  const [title, text] = !target
    ? [
        'This unsubscribe link is not valid',
        `Reply to the email with “unsubscribe” and ${site.businessName} will stop emailing you.`,
      ]
    : done
      ? [
          'You are unsubscribed',
          `${site.businessName} will not email ${mask(target.email)} again. Sorry for the interruption.`,
        ]
      : [
          `Unsubscribe from ${site.businessName}`,
          `Stop all emails from ${site.businessName} to ${mask(target.email)}.`,
        ];
  return (
    <div className="container-page py-20 sm:py-28">
      <div className="ring-ink/8 mx-auto max-w-md rounded-2xl bg-white p-8 ring-1">
        <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
        <p className="text-ink/70 mt-3">{text}</p>
        {target && !done ? (
          <form method="post" action={`/api/unsubscribe/${encodeURIComponent(token)}`} className="mt-6">
            <Button type="submit" className="w-full">
              Unsubscribe
            </Button>
          </form>
        ) : null}
      </div>
    </div>
  );
}
