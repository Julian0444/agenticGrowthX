import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { database } from '@growthx/storage';
import { runAllDueSchedules, sweepProjectNow } from '../lib/server/discovery/scheduler';
import { recordMetrics } from '../lib/server/analytics/metrics';
import { receiveReply } from '../lib/server/outreach/inbox';
import { appendTimelineEvent, createRun } from '../lib/server/workspace/repository';

// Local demo helpers for the parts of the pipeline that have no screen yet:
// an incoming reply, post-event numbers, the scheduler and the Learn stage.
// Everything written here is labelled as demo data on the timeline or in its
// metadata, so it is never mistaken for a real reply or a real metric.
//
// Run from web/ with the same .env.local as the server and worker:
//   pnpm demo projects
//   pnpm demo schedules
//   pnpm demo sweep <projectId>       (search the web for this project now)
//   pnpm demo reply pricing            (pricing | interested | decline | out_of_office | unsubscribe)
//   pnpm demo metrics <projectId>
//   pnpm demo learn <projectId>
//   pnpm demo snapshot save <name>     (copy the whole workspace, safe while the app runs)
//   pnpm demo snapshot restore <name>  (stop the app and worker first, then restart them)
//   pnpm demo snapshot list

type Row = Record<string, unknown>;
const db = () => database();

const REPLIES: Record<string, { subject: string; body: string }> = {
  pricing: { subject: 'Re: Sponsorship', body: 'Thanks for reaching out. Our gold sponsorship is $5,000 and includes a booth and a talk slot. Happy to send the prospectus.' },
  interested: { subject: 'Re: Sponsorship', body: 'This sounds interesting. Could we set up a call next week to talk it through?' },
  decline: { subject: 'Re: Sponsorship', body: 'Thanks, but we are not taking on new sponsors this year.' },
  out_of_office: { subject: 'Out of office', body: 'I am out of the office until Monday with limited access to email.' },
  unsubscribe: { subject: 'Re: Sponsorship', body: 'Please unsubscribe me and remove me from your list.' },
};

function latestWorkspace(): string {
  const row = db().prepare(`SELECT workspace_id FROM projects ORDER BY created_at DESC LIMIT 1`).get() as Row | undefined;
  if (!row) throw new Error('No project exists yet. Create one in the app first.');
  return String(row.workspace_id);
}

function workspaceOfProject(projectId: string): string {
  const row = db().prepare('SELECT workspace_id FROM projects WHERE id = ?').get(projectId) as Row | undefined;
  if (!row) throw new Error(`Project ${projectId} was not found. Run "pnpm demo projects" to list them.`);
  return String(row.workspace_id);
}

function latestRun(projectId: string): string | null {
  const row = db().prepare('SELECT id FROM runs WHERE project_id = ? ORDER BY created_at DESC LIMIT 1').get(projectId) as Row | undefined;
  return row ? String(row.id) : null;
}

function projects(): void {
  const rows = db().prepare(`SELECT p.id, p.workspace_id, p.goal, p.stage, p.playbook_id, p.created_at FROM projects p ORDER BY p.created_at DESC LIMIT 20`).all() as Row[];
  if (!rows.length) { console.log('No projects yet.'); return; }
  for (const row of rows) console.log(`${row.id}  [${row.playbook_id} · ${row.stage}]  ${row.goal}`);
}

async function schedules(): Promise<void> {
  for (const item of await runAllDueSchedules()) {
    if (item.error) { console.log(`${item.workspaceId}: ${item.error}`); continue; }
    const result = item.result!;
    console.log(`${item.workspaceId}: ${JSON.stringify(result, (key, value) => key === 'event' ? undefined : value)}`);
  }
}

function sweep(projectId: string): void {
  const result = sweepProjectNow(workspaceOfProject(projectId), projectId, new Date());
  console.log(result ? 'Web Scout is queued to search the web for this project. Keep the worker running.' : 'This project is not in a stage where Web Scout can search, or it has no brief.');
}

function reply(kind: string): void {
  const template = REPLIES[kind];
  if (!template) throw new Error(`Unknown reply kind "${kind}". Use ${Object.keys(REPLIES).join(', ')}.`);
  const workspaceId = latestWorkspace();
  const sent = db().prepare(`SELECT * FROM messages WHERE workspace_id = ? AND direction = 'outbound' AND status = 'sent' ORDER BY sent_at DESC, created_at DESC LIMIT 1`).get(workspaceId) as Row | undefined;
  if (!sent) throw new Error('No outreach email has been sent yet. Approve one in the Approvals inbox first.');
  const result = receiveReply(workspaceId, {
    threadId: String(sent.thread_id), fromAddress: String(sent.to_address), toAddress: sent.from_address == null ? null : String(sent.from_address),
    subject: template.subject, body: template.body, provider: 'demo', providerMessageId: `demo-reply-${randomUUID()}`, simulated: true, receivedAt: new Date().toISOString(),
  });
  console.log(`Simulated a "${kind}" reply from ${sent.to_address}. Labelled: ${result.classification?.label ?? 'none'}.${result.suppressed ? ' The address is now suppressed.' : ''}`);
  console.log(result.trigger ? 'Partnerships will read it when the worker picks up the next task.' : 'No agent task was queued.');
}

function metrics(projectId: string): void {
  const workspaceId = workspaceOfProject(projectId);
  const at = new Date().toISOString();
  const demo = { demo: true };
  const added = recordMetrics(workspaceId, { projectId }, [
    ...Array.from({ length: 24 }, (_, index) => ({ metric: 'registration' as const, value: 1, source: 'manual' as const, sourceRef: `demo-reg-${projectId}-${index}`, occurredAt: at, metadata: demo })),
    ...Array.from({ length: 17 }, (_, index) => ({ metric: 'attendance' as const, value: 1, source: 'manual' as const, sourceRef: `demo-att-${projectId}-${index}`, occurredAt: at, metadata: demo })),
    { metric: 'meeting', value: 3, source: 'manual', sourceRef: `demo-meetings-${projectId}`, occurredAt: at, metadata: demo },
    { metric: 'cost', value: 3600, unit: 'USD', source: 'manual', sourceRef: `demo-cost-${projectId}`, occurredAt: at, metadata: demo },
  ]);
  const runId = latestRun(projectId);
  if (runId) appendTimelineEvent(workspaceId, { runId, role: 'system', kind: 'demo.metrics', message: `Demo numbers were added for testing (${added} new rows): 24 registrations, 17 check-ins, 3 meetings and $3,600 spend.`, metadata: { projectId, ...demo } });
  console.log(`Added ${added} demo metric rows to ${projectId}. Re-running adds nothing.`);
}

function learn(projectId: string): void {
  const workspaceId = workspaceOfProject(projectId);
  const now = new Date().toISOString();
  const from = String((db().prepare('SELECT stage FROM projects WHERE id = ?').get(projectId) as Row).stage);
  db().prepare(`UPDATE projects SET stage = 'learn', updated_at = ? WHERE id = ?`).run(now, projectId);
  db().prepare('INSERT INTO project_stage_transitions(id, workspace_id, project_id, from_stage, to_stage, criteria_json, created_at) VALUES(?, ?, ?, ?, ?, ?, ?)')
    .run(`transition_${randomUUID()}`, workspaceId, projectId, from, 'learn', JSON.stringify({ setBy: 'demo-tool' }), now);
  const { run } = createRun(workspaceId, { idempotencyKey: `demo-learn-${projectId}-${Date.now()}`, initialRole: 'analyst', objective: 'Write the post-event report for this project from the recorded numbers.', projectId });
  appendTimelineEvent(workspaceId, { runId: run.id, role: 'system', kind: 'demo.stage', message: 'Moved to Learn by the demo tool. The app does not track campaign launches yet, so a project cannot reach Learn on its own.', metadata: { projectId, demo: true } });
  console.log('Project moved to Learn and an Analyst task was queued. Keep the worker running.');
}

// Snapshots: a known-good workspace (brief, project, found events, drafts) saved
// after a real run and restored before a demo. Restoring replaces every project
// in this workspace; the browser keeps its session because the session is saved too.
const workspacePath = () => resolve(process.env.EVENT_GTM_WORKSPACE_PATH?.trim() || resolve(process.cwd(), '.data', 'workspace.sqlite'));
const snapshotsDir = () => join(dirname(workspacePath()), 'snapshots');
function snapshotFile(name: string | undefined): string {
  if (!name || !/^[a-z0-9-]{1,40}$/.test(name)) throw new Error('Name the snapshot with lowercase letters, digits and dashes, for example: golden');
  return join(snapshotsDir(), `${name}.sqlite`);
}

function snapshot(action: string | undefined, name: string | undefined): void {
  if (action === 'list') {
    const files = existsSync(snapshotsDir()) ? readdirSync(snapshotsDir()).filter(file => file.endsWith('.sqlite')) : [];
    if (!files.length) console.log('No snapshots yet. Save one with: pnpm demo snapshot save golden');
    for (const file of files) console.log(`${file.replace(/\.sqlite$/, '')}  ${statSync(join(snapshotsDir(), file)).mtime.toLocaleString()}`);
    return;
  }
  const file = snapshotFile(name);
  if (action === 'save') {
    mkdirSync(snapshotsDir(), { recursive: true });
    rmSync(file, { force: true });
    // VACUUM INTO writes a consistent copy even while the app and worker are using the database.
    db().exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
    console.log(`Saved snapshot "${name}". Restore it with: pnpm demo snapshot restore ${name}`);
    return;
  }
  if (action === 'restore') {
    if (!existsSync(file)) throw new Error(`No snapshot "${name}". Run: pnpm demo snapshot list`);
    const target = workspacePath();
    for (const suffix of ['-wal', '-shm']) rmSync(`${target}${suffix}`, { force: true });
    copyFileSync(file, target);
    console.log(`Restored "${name}". Now start the app and the worker again.`);
    return;
  }
  throw new Error('Usage: pnpm demo snapshot save <name> | restore <name> | list');
}

async function main(): Promise<void> {
  const [command, argument] = process.argv.slice(2);
  if (command === 'snapshot') snapshot(argument, process.argv[4]);
  else if (command === 'projects') projects();
  else if (command === 'schedules') await schedules();
  else if (command === 'sweep' && argument) sweep(argument);
  else if (command === 'reply') reply(argument ?? 'pricing');
  else if (command === 'metrics' && argument) metrics(argument);
  else if (command === 'learn' && argument) learn(argument);
  else console.log('Usage: pnpm demo projects | schedules | sweep <projectId> | reply <pricing|interested|decline|out_of_office|unsubscribe> | metrics <projectId> | learn <projectId> | snapshot save|restore|list <name>');
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
