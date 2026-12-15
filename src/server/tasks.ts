import 'server-only';
import { and, asc, eq, sql } from 'drizzle-orm';
import { getDb } from '@/db';
import { leads, organizations, projects, tasks, users } from '@/db/schema';

/** Open tasks across leads and projects, soonest due first; one person's when `assigneeId` is given. */
export async function listOpenTasks(assigneeId?: string) {
  return getDb()
    .select({
      id: tasks.id,
      title: tasks.title,
      dueAt: tasks.dueAt,
      priority: tasks.priority,
      clientVisible: tasks.clientVisible,
      leadId: tasks.leadId,
      leadTitle: leads.title,
      projectId: tasks.projectId,
      projectName: projects.name,
      orgName: organizations.name,
      assignee: users.name,
    })
    .from(tasks)
    .leftJoin(leads, eq(leads.id, tasks.leadId))
    .leftJoin(projects, eq(projects.id, tasks.projectId))
    .leftJoin(organizations, eq(organizations.id, tasks.orgId))
    .leftJoin(users, eq(users.id, tasks.assigneeId))
    .where(and(eq(tasks.status, 'open'), assigneeId ? eq(tasks.assigneeId, assigneeId) : undefined))
    .orderBy(sql`${tasks.dueAt} asc nulls last`, asc(tasks.createdAt))
    .limit(300);
}
