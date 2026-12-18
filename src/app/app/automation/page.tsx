import type { ReactNode } from 'react';
import Link from 'next/link';
import { ActionForm } from '@/components/app/action-form';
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
import { Checkbox, Field, Input, Select, Textarea } from '@/components/ui/form';
import { pageRequireStaff } from '@/lib/auth/guards';
import { ACKNOWLEDGMENT_PLACEHOLDERS, type AutomationMode } from '@/lib/automation-schema';
import { WORK_END_HOUR, WORK_START_HOUR } from '@/lib/dates';
import { isEmailConfigured } from '@/lib/env';
import { formatDate, relativeTime } from '@/lib/utils';
import {
  getAutomationHeartbeat,
  getAutomationSettings,
  latestDigest,
  listAutomationLog,
} from '@/server/automation';
import { digestRecipients } from '@/server/digest';
import { listStaff } from '@/server/leads';
import { runAutomationNow, saveAutomationSettings } from './actions';

export const metadata = { title: 'Automation' };

const MODE_OPTIONS: { value: AutomationMode; label: string }[] = [
  { value: 'off', label: 'Off' },
  { value: 'preview', label: 'Preview (log only)' },
  { value: 'live', label: 'Live' },
];

const STATUS = {
  done: { tone: 'green', label: 'Done' },
  previewed: { tone: 'ocean', label: 'Would do' },
  running: { tone: 'amber', label: 'Running' },
  failed: { tone: 'red', label: 'Failed' },
} as const;

const hourLabel = (h: number) =>
  new Intl.DateTimeFormat('en-US', { hour: 'numeric', timeZone: 'UTC' }).format(Date.UTC(2026, 0, 1, h));

function ModeBadge({ mode }: { mode: string }) {
  return (
    <Badge tone={mode === 'live' ? 'navy' : mode === 'preview' ? 'ocean' : 'neutral'}>
      {mode === 'live' ? 'Live' : mode === 'preview' ? 'Preview' : 'Off'}
    </Badge>
  );
}

function StatusRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <li className="flex items-center justify-between gap-3 px-5 py-2.5">
      <span className="text-ink/55">{label}</span>
      {children}
    </li>
  );
}

export default async function AutomationPage() {
  await pageRequireStaff('settings:write', '/app/automation');
  const [s, heartbeat, log, digest, staff, recipients] = await Promise.all([
    getAutomationSettings(),
    getAutomationHeartbeat(),
    listAutomationLog(60),
    latestDigest(),
    listStaff(),
    digestRecipients(),
  ]);
  const people = staff.filter((u) => u.staffRole !== 'agent');
  const lastScheduled = heartbeat.schedule?.at ? new Date(heartbeat.schedule.at) : null;
  const now = new Date();
  const scheduleStale = !lastScheduled || now.getTime() - lastScheduled.getTime() > 40 * 60_000;
  const anyLive = [s.inquiryFollowUp, s.acknowledgment, s.dailyDigest].includes('live');
  const digestText = typeof digest?.detail.text === 'string' ? digest.detail.text : null;

  return (
    <>
      <PageHeader
        title="Automation"
        description={`Koral follows up new website inquiries and sends one daily digest, on a 15-minute schedule. Preview records what would happen in the log below and changes nothing else.`}
      />
      {s.paused ? (
        <Alert tone="warning" className="mb-6">
          Automation is paused. Nothing runs, whatever the switches below say.
        </Alert>
      ) : null}
      {!isEmailConfigured() && (s.acknowledgment === 'live' || s.dailyDigest === 'live') ? (
        <Alert tone="warning" className="mb-6">
          Email (Resend) is not configured, so live emails will fail and show in the log.
        </Alert>
      ) : null}
      <div className="grid gap-6 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader title="Switches" description="Changes are audited and apply on the next run." />
          <div className="p-5">
            <ActionForm action={saveAutomationSettings} submitLabel="Save automation">
              <Checkbox
                name="paused"
                defaultChecked={s.paused}
                label="Pause all automation"
                className="mb-5 font-medium"
              />
              <fieldset className="bg-ivory ring-ink/8 mb-4 space-y-3 rounded-xl p-4 ring-1">
                <legend className="px-1 text-sm font-semibold">New website inquiries</legend>
                <Field
                  label="Assign and add a reply task"
                  htmlFor="inquiryFollowUp"
                  required
                  hint={`Assigns the inquiry to the lead owner and adds a high-priority “Reply to …” task. The due time counts working hours only: Monday to Friday, ${hourLabel(WORK_START_HOUR)} to ${hourLabel(WORK_END_HOUR)} Central.`}
                >
                  <Select id="inquiryFollowUp" name="inquiryFollowUp" defaultValue={s.inquiryFollowUp}>
                    {MODE_OPTIONS.map((o) => (
                      <option key={o.value} value={o.value}>
                        {o.label}
                      </option>
                    ))}
                  </Select>
                </Field>
                <div className="grid gap-4 sm:grid-cols-2">
                  <Field label="Lead owner" htmlFor="leadOwnerId" hint="Empty means the first active owner.">
                    <Select id="leadOwnerId" name="leadOwnerId" defaultValue={s.leadOwnerId ?? ''}>
                      <option value="">First active owner</option>
                      {people.map((u) => (
                        <option key={u.id} value={u.id}>
                          {u.name ?? u.email}
                        </option>
                      ))}
                    </Select>
                  </Field>
                  <Field label="Reply within (working hours)" htmlFor="responseHours" required>
                    <Input
                      id="responseHours"
                      name="responseHours"
                      type="number"
                      min={1}
                      max={40}
                      defaultValue={s.responseHours}
                    />
                  </Field>
                </div>
              </fieldset>
              <fieldset className="bg-ivory ring-ink/8 mb-4 space-y-3 rounded-xl p-4 ring-1">
                <legend className="px-1 text-sm font-semibold">
                  Acknowledgment to the person who wrote in
                </legend>
                <Field
                  label="Acknowledgment email"
                  htmlFor="acknowledgment"
                  required
                  hint="Sent from Koral's sending address with replies going to the contact email in Settings. Only for inquiries less than two hours old, and at most once every 14 days per lead, so switching it on never emails old leads."
                >
                  <Select id="acknowledgment" name="acknowledgment" defaultValue={s.acknowledgment}>
                    {MODE_OPTIONS.map((o) => (
                      <option key={o.value} value={o.value}>
                        {o.label}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field label="Subject" htmlFor="acknowledgmentSubject" required>
                  <Input
                    id="acknowledgmentSubject"
                    name="acknowledgmentSubject"
                    maxLength={120}
                    defaultValue={s.acknowledgmentSubject}
                  />
                </Field>
                <Field
                  label="Message"
                  htmlFor="acknowledgmentBody"
                  required
                  hint={`You can use ${ACKNOWLEDGMENT_PLACEHOLDERS.map((p) => `{${p}}`).join(', ')}. {founderName} is the founder's first name from Settings.`}
                >
                  <Textarea
                    id="acknowledgmentBody"
                    name="acknowledgmentBody"
                    maxLength={2000}
                    defaultValue={s.acknowledgmentBody}
                    className="min-h-48 font-mono text-xs"
                  />
                </Field>
              </fieldset>
              <fieldset className="bg-ivory ring-ink/8 space-y-3 rounded-xl p-4 ring-1">
                <legend className="px-1 text-sm font-semibold">Daily digest</legend>
                <div className="grid gap-4 sm:grid-cols-2">
                  <Field
                    label="Digest email"
                    htmlFor="dailyDigest"
                    required
                    hint={`Goes to ${recipients.join(', ') || 'the notification emails in Settings (none set)'}.`}
                  >
                    <Select id="dailyDigest" name="dailyDigest" defaultValue={s.dailyDigest}>
                      {MODE_OPTIONS.map((o) => (
                        <option key={o.value} value={o.value}>
                          {o.label}
                        </option>
                      ))}
                    </Select>
                  </Field>
                  <Field label="Send after (Central)" htmlFor="digestHour" required>
                    <Select id="digestHour" name="digestHour" defaultValue={String(s.digestHour)}>
                      {Array.from({ length: 24 }, (_, h) => (
                        <option key={h} value={h}>
                          {hourLabel(h)}
                        </option>
                      ))}
                    </Select>
                  </Field>
                </div>
              </fieldset>
            </ActionForm>
          </div>
        </Card>

        <div className="space-y-6">
          <Card>
            <CardHeader title="Status" />
            <ul className="divide-ink/8 divide-y text-sm">
              <StatusRow label="State">
                {s.paused ? (
                  <Badge tone="amber">Paused</Badge>
                ) : anyLive ? (
                  <Badge tone="green">Running</Badge>
                ) : (
                  <Badge tone="ocean">Preview only</Badge>
                )}
              </StatusRow>
              <li className="space-y-1 px-5 py-2.5">
                <span className="text-ink/55 block">Schedule</span>
                <span className={scheduleStale && lastScheduled ? 'text-amber-800' : 'text-ink'}>
                  {lastScheduled
                    ? `Last ran ${relativeTime(lastScheduled)}${scheduleStale ? '. It should run every 15 minutes; check the Worker’s Cron Events.' : '.'}`
                    : 'Has not run yet. It starts once this version is deployed.'}
                </span>
              </li>
              <StatusRow label="Inquiry follow-up">
                <ModeBadge mode={s.inquiryFollowUp} />
              </StatusRow>
              <StatusRow label="Acknowledgment">
                <ModeBadge mode={s.acknowledgment} />
              </StatusRow>
              <StatusRow label="Daily digest">
                <ModeBadge mode={s.dailyDigest} />
              </StatusRow>
              <StatusRow label="Email (Resend)">
                <Badge tone={isEmailConfigured() ? 'green' : 'amber'}>
                  {isEmailConfigured() ? 'Configured' : 'Not configured'}
                </Badge>
              </StatusRow>
            </ul>
            <div className="border-ink/8 border-t p-5">
              <p className="text-ink/60 mb-3 text-sm">
                Runs one pass now with the switches as saved: recent inquiries, then today’s digest if it has
                not run.
              </p>
              <ActionForm
                action={runAutomationNow}
                submitLabel="Run now"
                pendingText="Running…"
                submitVariant="outline"
                confirm={
                  anyLive && !s.paused
                    ? 'Some switches are Live, so this can send email. Run now?'
                    : undefined
                }
              />
            </div>
          </Card>

          <Card>
            <CardHeader
              title="Latest digest"
              description={
                digest
                  ? `${digest.mode === 'live' ? (digest.status === 'done' ? 'Emailed' : `Live, ${digest.status}`) : 'Preview, not emailed'} ${formatDate(digest.createdAt, true)}`
                  : 'None yet.'
              }
            />
            {digestText ? (
              <pre className="text-ink/80 max-h-[28rem] overflow-y-auto px-5 pb-5 font-mono text-xs leading-relaxed [overflow-wrap:anywhere] whitespace-pre-wrap">
                {`${digest!.summary}\n\n${digestText}`}
              </pre>
            ) : null}
          </Card>
        </div>
      </div>

      <Card className="mt-6">
        <CardHeader title="Log" description="The latest 60 actions. Preview rows changed nothing." />
        {log.length ? (
          <Table>
            <thead>
              <tr>
                <Th>When (Central)</Th>
                <Th>What</Th>
                <Th>Mode</Th>
                <Th>Result</Th>
              </tr>
            </thead>
            <tbody>
              {log.map(({ a, leadTitle }) => (
                <tr key={a.id}>
                  <Td className="text-ink/60 whitespace-nowrap">{formatDate(a.createdAt, true)}</Td>
                  <Td>
                    <span className="block">{a.summary}</span>
                    {a.leadId ? (
                      <Link
                        href={`/app/leads/${a.leadId}`}
                        className="text-ocean-700 text-xs hover:underline"
                      >
                        {leadTitle ?? 'Open lead'}
                      </Link>
                    ) : null}
                    {a.error ? <span className="block text-xs text-red-700">{a.error}</span> : null}
                  </Td>
                  <Td>
                    <ModeBadge mode={a.mode} />
                  </Td>
                  <Td>
                    <Badge tone={STATUS[a.status as keyof typeof STATUS]?.tone ?? 'neutral'}>
                      {STATUS[a.status as keyof typeof STATUS]?.label ?? a.status}
                    </Badge>
                    {a.attempts > 1 ? (
                      <span className="text-ink/50 ml-1 text-xs">try {a.attempts}</span>
                    ) : null}
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        ) : (
          <EmptyState title="Nothing yet">
            Actions appear here after the next inquiry or scheduled run.
          </EmptyState>
        )}
      </Card>
    </>
  );
}
