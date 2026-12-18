'use server';

import { and, eq, ne, sql } from 'drizzle-orm';
import { revalidatePath } from 'next/cache';
import { getDb } from '@/db';
import { siteSettings, users } from '@/db/schema';
import { recordAudit } from '@/lib/audit';
import { auditActor, requireStaff, runAction, type ActionResult } from '@/lib/auth/guards';
import { automationSettingsSchema } from '@/lib/automation-schema';
import { AUTOMATION_SETTINGS_KEY, getAutomationSettings, runAutomation } from '@/server/automation';

export async function saveAutomationSettings(
  _p: ActionResult<unknown>,
  fd: FormData,
): Promise<ActionResult<unknown>> {
  return runAction(async () => {
    const actor = await requireStaff('settings:write');
    const current = await getAutomationSettings();
    const owner = String(fd.get('leadOwnerId') ?? '');
    const parsed = automationSettingsSchema.safeParse({
      paused: fd.get('paused') === 'on',
      inquiryFollowUp: fd.get('inquiryFollowUp'),
      acknowledgment: fd.get('acknowledgment'),
      dailyDigest: fd.get('dailyDigest'),
      leadOwnerId: owner || null,
      responseHours: Number(fd.get('responseHours')),
      digestHour: Number(fd.get('digestHour')),
      acknowledgmentSubject: String(fd.get('acknowledgmentSubject') ?? ''),
      acknowledgmentBody: String(fd.get('acknowledgmentBody') ?? ''),
    });
    if (!parsed.success) {
      return {
        ok: false,
        error: 'Please check the highlighted settings.',
        fieldErrors: Object.fromEntries(parsed.error.issues.map((i) => [i.path.join('.'), [i.message]])),
      };
    }
    if (parsed.data.leadOwnerId) {
      const ok = await getDb().$count(
        users,
        and(
          eq(users.id, parsed.data.leadOwnerId),
          eq(users.isActive, true),
          sql`${users.staffRole} is not null`,
          ne(users.staffRole, 'agent'),
        ),
      );
      if (!ok) return { ok: false, error: 'Choose an active team member as the lead owner.' };
    }
    await getDb()
      .insert(siteSettings)
      .values({ key: AUTOMATION_SETTINGS_KEY, value: parsed.data, updatedById: actor.user.id })
      .onConflictDoUpdate({
        target: siteSettings.key,
        set: { value: parsed.data, updatedById: actor.user.id, updatedAt: new Date() },
      });
    const changed = Object.keys(parsed.data).filter(
      (k) =>
        JSON.stringify((parsed.data as Record<string, unknown>)[k]) !==
        JSON.stringify((current as Record<string, unknown>)[k]),
    );
    await recordAudit({
      actor: auditActor(actor),
      action: 'automation.settings_updated',
      entityType: 'site_settings',
      entityId: AUTOMATION_SETTINGS_KEY,
      metadata: {
        changed,
        paused: parsed.data.paused,
        inquiryFollowUp: parsed.data.inquiryFollowUp,
        acknowledgment: parsed.data.acknowledgment,
        dailyDigest: parsed.data.dailyDigest,
      },
    });
    revalidatePath('/app/automation');
    return { ok: true, message: parsed.data.paused ? 'Saved. Automation is paused.' : 'Saved.' };
  });
}

export async function runAutomationNow(): Promise<ActionResult<unknown>> {
  return runAction(async () => {
    const actor = await requireStaff('settings:write');
    const result = await runAutomation({ trigger: 'manual' });
    await recordAudit({
      actor: auditActor(actor),
      action: 'automation.run_manually',
      entityType: 'automation',
      metadata: { ...result },
    });
    revalidatePath('/app/automation');
    if (result.paused) return { ok: true, message: 'Automation is paused, so nothing ran.' };
    const digest = {
      sent: 'Today’s digest was emailed.',
      previewed: 'Today’s digest preview is below.',
      failed: 'The digest failed; see the log.',
      already_done: 'Today’s digest already ran.',
      not_due: '',
      off: 'The digest is off.',
    }[result.digest];
    return {
      ok: true,
      message:
        `Checked ${result.inquiriesChecked} recent ${result.inquiriesChecked === 1 ? 'inquiry' : 'inquiries'}. ${digest}`.trim(),
    };
  });
}
