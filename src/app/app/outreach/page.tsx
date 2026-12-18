import type { ReactNode } from 'react';
import Link from 'next/link';
import { ActionForm } from '@/components/app/action-form';
import { buttonClasses } from '@/components/ui/button';
import { Checkbox, Field, Input, Select, Textarea } from '@/components/ui/form';
import {
  Alert,
  Badge,
  Card,
  CardHeader,
  EmptyState,
  PageHeader,
  Table,
  Td,
  Th,
} from '@/components/ui/primitives';
import { pageRequireStaff } from '@/lib/auth/guards';
import { isAppSecretConfigured, isGoogleOAuthConfigured, siteUrl } from '@/lib/env';
import { outreachFooter, type EnrollmentStatus } from '@/lib/outreach-schema';
import { getSiteSettings } from '@/lib/settings';
import { formatDate, relativeTime } from '@/lib/utils';
import { getMailbox, googleRedirectUri } from '@/server/gmail';
import {
  getOutreachSettings,
  listEnrollments,
  listSuppressions,
  outreachOverview,
  REASON_LABEL,
  type EnrollmentView,
} from '@/server/outreach';
import {
  approveAllSequences,
  approveSequence,
  blockAddress,
  disconnectOutreachMailbox,
  rejectSequence,
  retryEmail,
  runOutreachNow,
  saveOutreachSettings,
  stopSequence,
  unblockAddress,
} from './actions';

export const metadata = { title: 'Outreach' };

const STATUS: Record<
  EnrollmentStatus,
  { tone: 'amber' | 'ocean' | 'neutral' | 'green' | 'red'; label: string }
> = {
  pending_approval: { tone: 'amber', label: 'Waiting for approval' },
  active: { tone: 'ocean', label: 'Running' },
  completed: { tone: 'neutral', label: 'Finished, no reply' },
  replied: { tone: 'green', label: 'Replied' },
  bounced: { tone: 'red', label: 'Bounced' },
  opted_out: { tone: 'neutral', label: 'Opted out' },
  cancelled: { tone: 'neutral', label: 'Stopped' },
  rejected: { tone: 'neutral', label: 'Rejected' },
};

const MAILBOX_ERRORS: Record<string, string> = {
  not_configured:
    'Google sign-in is not configured yet. Add GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET in Cloudflare.',
  expired: 'The connection took too long or was started in another tab. Try again.',
  access_denied: 'Google access was not allowed.',
  no_code: 'Google did not send a code. Try again.',
  failed: 'The connection failed. Try again.',
};

const hourLabel = (h: number) =>
  new Intl.DateTimeFormat('en-US', { hour: 'numeric', timeZone: 'UTC' }).format(Date.UTC(2026, 0, 1, h % 24));

function StatusRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <li className="flex items-center justify-between gap-3 px-5 py-2.5">
      <span className="text-ink/55">{label}</span>
      <span className="text-right">{children}</span>
    </li>
  );
}

function Hidden({ name, value }: { name: string; value: string }) {
  return <input type="hidden" name={name} value={value} />;
}

function Draft({ e, followUpDays }: { e: EnrollmentView; followUpDays: number[] }) {
  return (
    <li className="space-y-4 p-5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div>
          <Link href={`/app/leads/${e.leadId}`} className="text-ink font-semibold hover:underline">
            {e.companyName}
          </Link>
          <span className="text-ink/60 text-sm">
            {' '}
            · {e.contactName} &lt;{e.email}&gt; · {e.country}
          </span>
        </div>
        <span className="text-ink/50 text-xs">
          Drafted by {e.draftedBy ?? 'someone'} {relativeTime(e.createdAt)}
        </span>
      </div>
      {e.researchNotes ? (
        <p className="bg-ivory ring-ink/8 text-ink/80 rounded-lg p-3 text-sm whitespace-pre-wrap ring-1">
          {e.researchNotes}
        </p>
      ) : null}
      <ActionForm action={approveSequence} submitLabel="Approve and schedule" pendingText="Approving…">
        <Hidden name="id" value={e.id} />
        {e.messages.map((m) => (
          <div key={m.id} className="space-y-2">
            {m.step === 1 ? (
              <Field label="Subject" htmlFor={`subject-${m.id}`} required>
                <Input id={`subject-${m.id}`} name="subject_1" maxLength={120} defaultValue={m.subject} />
              </Field>
            ) : null}
            <Field
              label={
                m.step === 1
                  ? 'First email'
                  : `Follow-up ${m.step - 1}, ${followUpDays[m.step - 2] ?? '?'} business days after the previous email if there is no reply`
              }
              htmlFor={`body-${m.id}`}
              required
            >
              <Textarea
                id={`body-${m.id}`}
                name={`body_${m.step}`}
                maxLength={2000}
                defaultValue={m.body}
                className={m.step === 1 ? 'min-h-60 text-sm' : 'min-h-36 text-sm'}
              />
            </Field>
          </div>
        ))}
      </ActionForm>
      <ActionForm action={rejectSequence} submitLabel="Reject" submitVariant="ghost" submitSize="sm" inline>
        <Hidden name="id" value={e.id} />
        <Input
          name="reason"
          placeholder="Why (optional, the drafter sees it)"
          maxLength={300}
          className="h-9"
        />
      </ActionForm>
    </li>
  );
}

export default async function OutreachPage({
  searchParams,
}: {
  searchParams: Promise<{ mailbox?: string; mailbox_error?: string }>;
}) {
  await pageRequireStaff('settings:write', '/app/outreach');
  const q = await searchParams;
  const [s, site, mailbox, overview, pending, sequences, blocked] = await Promise.all([
    getOutreachSettings(),
    getSiteSettings(),
    getMailbox(),
    outreachOverview(),
    listEnrollments({ statuses: ['pending_approval'], oldestFirst: true, limit: 25 }),
    listEnrollments({ exclude: ['pending_approval'], limit: 60 }),
    listSuppressions(),
  ]);
  const senderName = s.senderName || site.founderName || site.businessName;
  const footer = outreachFooter({
    senderName,
    businessName: site.businessName,
    siteUrl: siteUrl(),
    postalAddress: s.postalAddress || '(postal address not set)',
    unsubscribeUrl: `${siteUrl()}/unsubscribe/…`,
  });
  const ready = Boolean(mailbox?.status === 'connected' && s.postalAddress && isAppSecretConfigured());

  return (
    <>
      <PageHeader
        title="Outreach"
        description="Agents research and draft cold email; you approve it here. Koral sends from the outreach mailbox inside the sending hours and daily limit, follows up in the same thread, and stops the moment someone replies, bounces or opts out. A reply becomes a task for you."
      />
      {q.mailbox === 'connected' ? (
        <Alert tone="success" className="mb-6">
          Mailbox connected.
        </Alert>
      ) : null}
      {q.mailbox_error ? (
        <Alert tone="error" className="mb-6">
          {MAILBOX_ERRORS[q.mailbox_error] ?? q.mailbox_error}
        </Alert>
      ) : null}
      {mailbox?.status === 'needs_reconnect' ? (
        <Alert tone="warning" className="mb-6" title="The outreach mailbox needs reconnecting">
          Nothing is being sent. {mailbox.lastError}
        </Alert>
      ) : null}
      {s.sending === 'live' && !ready && mailbox?.status !== 'needs_reconnect' ? (
        <Alert tone="warning" className="mb-6">
          Sending is Live, but{' '}
          {!mailbox
            ? 'no mailbox is connected'
            : !s.postalAddress
              ? 'there is no postal address'
              : 'APP_SECRET is not set'}
          , so nothing is sent yet.
        </Alert>
      ) : null}

      <div className="grid gap-6 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader
            title={`Waiting for approval (${overview.pending})`}
            description="Edit anything before approving. Koral adds the signature, postal address and opt-out line shown at the bottom."
            action={
              pending.length > 1 ? (
                <ActionForm
                  action={approveAllSequences}
                  submitLabel={`Approve all ${overview.pending}`}
                  submitVariant="outline"
                  submitSize="sm"
                  confirm={`Approve all ${overview.pending} drafts as written? Each one starts sending in the next window.`}
                />
              ) : undefined
            }
          />
          {pending.length ? (
            <ul className="divide-ink/8 divide-y">
              {pending.map((e) => (
                <Draft key={e.id} e={e} followUpDays={s.followUpDays} />
              ))}
            </ul>
          ) : (
            <EmptyState title="Nothing to approve">
              Drafts from agents appear here. Ask Nova to research businesses and draft outreach with
              draft_outreach.
            </EmptyState>
          )}
          <div className="border-ink/8 border-t p-5">
            <p className="text-ink/55 mb-2 text-xs font-semibold tracking-wide uppercase">
              Added to every email
            </p>
            <pre className="text-ink/70 font-mono text-xs whitespace-pre-wrap">{footer}</pre>
          </div>
        </Card>

        <div className="space-y-6">
          <Card>
            <CardHeader title="Status" />
            <ul className="divide-ink/8 divide-y text-sm">
              <StatusRow label="Sending">
                <Badge tone={s.sending === 'live' ? 'navy' : s.sending === 'preview' ? 'ocean' : 'neutral'}>
                  {s.sending === 'live' ? 'Live' : s.sending === 'preview' ? 'Preview' : 'Off'}
                </Badge>
              </StatusRow>
              <StatusRow label="Mailbox">
                {mailbox ? (
                  <Badge tone={mailbox.status === 'connected' ? 'green' : 'amber'}>
                    {mailbox.status === 'connected' ? mailbox.email : 'Reconnect'}
                  </Badge>
                ) : (
                  <Badge tone="amber">Not connected</Badge>
                )}
              </StatusRow>
              <StatusRow label="Sent today">
                {overview.sentToday} of {s.dailyCap}
              </StatusRow>
              <StatusRow label="Hours (Central)">
                Mon–Fri, {hourLabel(s.windowStart)}–{hourLabel(s.windowEnd)}
              </StatusRow>
              <StatusRow label="Running">{overview.active}</StatusRow>
              <StatusRow label="Sent, last 7 days">{overview.sentWeek}</StatusRow>
              <StatusRow label="Replies, last 7 days">{overview.replies}</StatusRow>
              <StatusRow label="Opt-outs / bounces, 7 days">
                {overview.optOuts} / {overview.bounces}
              </StatusRow>
              {overview.failed ? (
                <StatusRow label="Failed emails">
                  <Badge tone="red">{overview.failed}</Badge>
                </StatusRow>
              ) : null}
            </ul>
            <div className="border-ink/8 space-y-3 border-t p-5">
              {isGoogleOAuthConfigured() ? (
                <a
                  href="/api/outreach/google/start"
                  className={buttonClasses({ variant: mailbox ? 'outline' : 'primary', size: 'sm' })}
                >
                  {mailbox ? 'Reconnect mailbox' : 'Connect the outreach mailbox'}
                </a>
              ) : (
                <p className="text-ink/60 text-sm [overflow-wrap:anywhere]">
                  To connect a mailbox, add <code>GOOGLE_OAUTH_CLIENT_ID</code> and{' '}
                  <code>GOOGLE_OAUTH_CLIENT_SECRET</code> in Cloudflare. The redirect URI is{' '}
                  <code className="[overflow-wrap:anywhere]">{googleRedirectUri()}</code>.
                </p>
              )}
              {mailbox ? (
                <ActionForm
                  action={disconnectOutreachMailbox}
                  submitLabel="Disconnect"
                  submitVariant="ghost"
                  submitSize="sm"
                  confirm="Disconnect the outreach mailbox? Nothing will be sent until one is connected again."
                />
              ) : null}
              <ActionForm
                action={runOutreachNow}
                submitLabel="Run now"
                pendingText="Running…"
                submitVariant="outline"
                submitSize="sm"
                confirm={
                  s.sending === 'live' ? 'Sending is Live, so this can send email now. Run?' : undefined
                }
              />
            </div>
          </Card>
        </div>
      </div>

      <Card className="mt-6">
        <CardHeader title="Sequences" description="The latest 60, newest first." />
        {sequences.length ? (
          <Table>
            <thead>
              <tr>
                <Th>Business</Th>
                <Th>Status</Th>
                <Th>Progress</Th>
                <Th>Next</Th>
                <Th />
              </tr>
            </thead>
            <tbody>
              {sequences.map((e) => {
                const sent = e.messages.filter((m) => m.status === 'sent').length;
                const next = e.messages.find((m) => m.status === 'scheduled');
                const failed = e.messages.find((m) => m.status === 'failed');
                return (
                  <tr key={e.id}>
                    <Td>
                      <Link href={`/app/leads/${e.leadId}`} className="font-medium hover:underline">
                        {e.companyName}
                      </Link>
                      <span className="text-ink/55 block text-xs">
                        {e.contactName} · {e.email}
                      </span>
                    </Td>
                    <Td>
                      <Badge tone={STATUS[e.status as EnrollmentStatus]?.tone ?? 'neutral'}>
                        {STATUS[e.status as EnrollmentStatus]?.label ?? e.status}
                      </Badge>
                    </Td>
                    <Td className="whitespace-nowrap">
                      {sent} of {e.messages.filter((m) => m.status !== 'cancelled' || m.sentAt).length} sent
                    </Td>
                    <Td className="text-ink/70 text-xs">
                      {failed ? (
                        <span className="block text-red-700">Failed: {failed.error}</span>
                      ) : next?.scheduledFor ? (
                        `Email ${next.step}, ${formatDate(next.scheduledFor, true)}`
                      ) : (
                        (e.endReason ?? '—')
                      )}
                    </Td>
                    <Td className="space-y-1 text-right">
                      {failed && e.status === 'active' ? (
                        <ActionForm
                          action={retryEmail}
                          submitLabel="Retry"
                          submitVariant="outline"
                          submitSize="sm"
                        >
                          <Hidden name="messageId" value={failed.id} />
                        </ActionForm>
                      ) : null}
                      {e.status === 'active' ? (
                        <ActionForm
                          action={stopSequence}
                          submitLabel="Stop"
                          submitVariant="ghost"
                          submitSize="sm"
                          confirm={`Stop emailing ${e.contactName}?`}
                        >
                          <Hidden name="id" value={e.id} />
                        </ActionForm>
                      ) : null}
                    </Td>
                  </tr>
                );
              })}
            </tbody>
          </Table>
        ) : (
          <EmptyState title="No sequences yet">Approved drafts appear here with their progress.</EmptyState>
        )}
      </Card>

      <div className="mt-6 grid gap-6 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader title="Settings" description="Changes are audited and apply on the next run." />
          <div className="p-5">
            <ActionForm action={saveOutreachSettings} submitLabel="Save outreach settings">
              <div className="grid gap-4 sm:grid-cols-2">
                <Field
                  label="Sending"
                  htmlFor="sending"
                  required
                  hint="Preview logs what would be sent and when, and sends nothing."
                >
                  <Select id="sending" name="sending" defaultValue={s.sending}>
                    <option value="off">Off</option>
                    <option value="preview">Preview (log only)</option>
                    <option value="live">Live</option>
                  </Select>
                </Field>
                <Field
                  label="Emails per day"
                  htmlFor="dailyCap"
                  required
                  hint="Keep a new mailbox at 10 for its first few weeks."
                >
                  <Input
                    id="dailyCap"
                    name="dailyCap"
                    type="number"
                    min={1}
                    max={200}
                    defaultValue={s.dailyCap}
                  />
                </Field>
                <Field label="Start sending (Central)" htmlFor="windowStart" required>
                  <Select id="windowStart" name="windowStart" defaultValue={String(s.windowStart)}>
                    {Array.from({ length: 24 }, (_, h) => (
                      <option key={h} value={h}>
                        {hourLabel(h)}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field label="Stop sending (Central)" htmlFor="windowEnd" required>
                  <Select id="windowEnd" name="windowEnd" defaultValue={String(s.windowEnd)}>
                    {Array.from({ length: 24 }, (_, h) => (
                      <option key={h + 1} value={h + 1}>
                        {hourLabel(h + 1)}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field
                  label="First follow-up after (business days)"
                  htmlFor="followUp1"
                  hint="Empty means no follow-ups."
                >
                  <Input
                    id="followUp1"
                    name="followUp1"
                    type="number"
                    min={1}
                    max={30}
                    defaultValue={s.followUpDays[0] ?? ''}
                  />
                </Field>
                <Field
                  label="Second follow-up after (business days)"
                  htmlFor="followUp2"
                  hint="Empty means one follow-up at most."
                >
                  <Input
                    id="followUp2"
                    name="followUp2"
                    type="number"
                    min={1}
                    max={30}
                    defaultValue={s.followUpDays[1] ?? ''}
                  />
                </Field>
                <Field
                  label="Emails per 15-minute run"
                  htmlFor="perRun"
                  required
                  hint="Spreads the day’s emails out."
                >
                  <Input id="perRun" name="perRun" type="number" min={1} max={10} defaultValue={s.perRun} />
                </Field>
                <Field
                  label="Countries"
                  htmlFor="allowedCountries"
                  required
                  hint="Two-letter codes. Other countries have stricter rules."
                >
                  <Input
                    id="allowedCountries"
                    name="allowedCountries"
                    defaultValue={s.allowedCountries.join(', ')}
                  />
                </Field>
                <Field
                  label="Sender name"
                  htmlFor="senderName"
                  hint={`Empty means ${site.founderName || site.businessName}.`}
                >
                  <Input id="senderName" name="senderName" maxLength={80} defaultValue={s.senderName} />
                </Field>
                <Field
                  label="Postal address"
                  htmlFor="postalAddress"
                  hint="Required by US law in every email. A PO box or a mailbox at a mail service works."
                >
                  <Input
                    id="postalAddress"
                    name="postalAddress"
                    maxLength={200}
                    defaultValue={s.postalAddress}
                  />
                </Field>
              </div>
              <div className="mt-4 space-y-2">
                <Checkbox
                  name="requireApproval"
                  defaultChecked={s.requireApproval}
                  label="Approve every sequence before it is sent"
                />
                <Checkbox
                  name="notifyReplies"
                  defaultChecked={s.notifyReplies}
                  label="Email the notification addresses as soon as someone replies"
                />
              </div>
            </ActionForm>
          </div>
        </Card>

        <Card>
          <CardHeader
            title="Never email"
            description="Opt-outs, bounces and addresses you block. Opt-outs stay blocked for good."
          />
          <div className="border-ink/8 border-b p-5">
            <ActionForm action={blockAddress} submitLabel="Block" submitSize="sm" resetOnSuccess>
              <Field label="Email or domain" htmlFor="block-value" required>
                <Input id="block-value" name="value" placeholder="name@company.com or company.com" />
              </Field>
              <Field label="Note" htmlFor="block-note">
                <Input id="block-note" name="note" maxLength={300} />
              </Field>
            </ActionForm>
          </div>
          {blocked.length ? (
            <ul className="divide-ink/8 max-h-96 divide-y overflow-y-auto text-sm">
              {blocked.map((b) => (
                <li key={b.id} className="px-5 py-2.5">
                  <span className="block [overflow-wrap:anywhere]">{b.value}</span>
                  <span className="flex items-center justify-between gap-3">
                    <span className="text-ink/50 text-xs">
                      {REASON_LABEL[b.reason as keyof typeof REASON_LABEL] ?? b.reason},{' '}
                      {formatDate(b.createdAt)}
                    </span>
                    {b.reason === 'manual' ? (
                      <ActionForm
                        action={unblockAddress}
                        submitLabel="Unblock"
                        submitVariant="ghost"
                        submitSize="sm"
                      >
                        <Hidden name="id" value={b.id} />
                      </ActionForm>
                    ) : null}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-ink/55 p-5 text-sm">Nobody yet.</p>
          )}
        </Card>
      </div>
    </>
  );
}
