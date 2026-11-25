import type { CompanyBrand } from '../../contracts/company-brand';
import type { AgentTaskStatus, EventDraftFields, EventDraftRecord } from '../../contracts/agent-workspace';
import { BrainbaseModelClient } from '../agents/brainbase-client';
import { dispatchClaimedTask } from '../agents/dispatcher';
import { AgentTaskYield, type AgentModelClient } from '../agents/model-client';
import * as repository from '../workspace/repository';
import type { ClaimedTask } from '../workspace/repository';

/** Generates and stores cover artwork; the host decides where (Workers AI, a stub, ...). */
export interface CoverGenerator {
  generate(input: { workspaceId: string; fields: EventDraftFields; brand: CompanyBrand }): Promise<{ id: string; prompt: string; url: string; provider: string }>;
}

export interface TaskHostOptions {
  workerId: string;
  leaseMs: number;
  /** Re-claim a task this worker already leased (used after a Brainbase yield). */
  resumeOwned?: boolean;
  /** Builds the model client for a claim; undefined uses the runtime default. */
  modelClient?: (claim: ClaimedTask) => AgentModelClient | undefined;
  /** When absent, Producer tasks finish without generating a cover. */
  coverGenerator?: CoverGenerator;
  /** Public path for a preview, e.g. a /demo prefix for the prepared workspace. */
  previewPath?: (previewId: string) => string;
  /** Runs after a claim and before dispatch, e.g. to set a recovery alarm. */
  onClaimed?: (claim: ClaimedTask) => void | Promise<void>;
  now?: () => Date;
}

export type TaskHostResult =
  | { outcome: 'idle' }
  | { outcome: 'yielded'; claim: ClaimedTask }
  | { outcome: 'processed'; claim: ClaimedTask; taskStatus: AgentTaskStatus | undefined; error?: string; coverError?: string };

const defaultPreviewPath = (previewId: string) => `/preview/${previewId}`;

/**
 * Generate a cover for the opportunity's saved draft, save it on the draft and
 * refresh the private preview. Shared by the Producer after-effect and the
 * manual "regenerate cover" action.
 */
export async function generateCoverAndPreview(
  workspaceId: string,
  opportunityId: string,
  coverGenerator: CoverGenerator,
  previewPath: (previewId: string) => string = defaultPreviewPath,
): Promise<{ draft: EventDraftRecord; previewUrl: string }> {
  const snapshot = repository.readWorkspaceSnapshot(workspaceId);
  const draft = snapshot.drafts.find(item => item.opportunityId === opportunityId);
  const brand = repository.readCompanyBrand(workspaceId);
  if (!draft || !brand) throw new TypeError('Save the event and its company identity first.');
  const generated = await coverGenerator.generate({ workspaceId, fields: draft.fields, brand });
  const fields: EventDraftFields = { ...draft.fields, coverImageUrl: generated.url, coverSource: 'generated', coverPrompt: generated.prompt };
  const updated = repository.updateDraft(workspaceId, draft.id, draft.version, fields, 'producer');
  const previousUrl = snapshot.events.findLast(event => event.opportunityId === opportunityId && event.kind === 'preview.provisioned')?.metadata.url;
  const previousId = typeof previousUrl === 'string' ? previousUrl.split('/').at(-1) : undefined;
  const previous = previousId ? repository.readEventPreview(workspaceId, previousId) : null;
  const preview = repository.provisionEventPreview(workspaceId, { opportunityId, fields, brand, design: previous?.design ?? null });
  const previewUrl = previewPath(preview.id);
  const run = snapshot.runs[0];
  if (run) {
    repository.appendTimelineEvent(workspaceId, {
      runId: run.id, opportunityId, role: 'producer', kind: 'preview.provisioned', message: 'Your event cover and landing are ready.',
      metadata: { url: previewUrl, generatedCover: generated.id, provider: generated.provider, visibility: 'private' },
    });
  }
  return { draft: updated, previewUrl };
}

/** A Brainbase client that records its thread on the timeline so the task can resume. */
export function brainbaseClientForClaim(
  claim: ClaimedTask,
  options: { apiKey: string; requestBudget?: number; infrastructure?: string; resume?: boolean },
): BrainbaseModelClient {
  const previousThread = options.resume
    ? claim.runEvents.findLast(event => event.kind === 'brainbase.started' && event.metadata.taskId === claim.id)?.metadata.threadId
    : undefined;
  return new BrainbaseModelClient({
    apiKey: options.apiKey,
    taskId: claim.id,
    requestBudget: options.requestBudget,
    resumeThreadId: typeof previousThread === 'string' ? previousThread : undefined,
    onThread: threadId => {
      repository.appendTimelineEvent(claim.workspaceId, {
        runId: claim.runId, opportunityId: claim.opportunityId, role: claim.assignedRole, kind: 'brainbase.started',
        message: `${claim.assignedRole} started work in Brainbase.`,
        metadata: { threadId, taskId: claim.id, provider: 'brainbase', ...(options.infrastructure ? { infrastructure: options.infrastructure } : {}) },
      });
    },
  });
}

/** Claim one task, dispatch it to its role, then apply host after-effects. Both hosts call this. */
export async function runNextTask(options: TaskHostOptions): Promise<TaskHostResult> {
  const claim = repository.claimNextTask(options.workerId, options.leaseMs, options.resumeOwned ?? false);
  if (!claim) return { outcome: 'idle' };
  await options.onClaimed?.(claim);
  let error: string | undefined;
  try {
    await dispatchClaimedTask(claim, {
      repository: { completeAgentTask: repository.completeAgentTask, failTask: repository.failTask },
      client: options.modelClient?.(claim),
      now: options.now,
    });
  } catch (caught) {
    if (caught instanceof AgentTaskYield) return { outcome: 'yielded', claim };
    // The runtime has already persisted the failure; report it to the host.
    error = caught instanceof Error ? caught.message.slice(0, 700) : 'Agent task failed.';
  }
  const taskStatus = repository.readWorkspaceSnapshot(claim.workspaceId).tasks.find(task => task.id === claim.id)?.status;
  let coverError: string | undefined;
  if (options.coverGenerator && claim.assignedRole === 'producer' && claim.opportunityId && taskStatus === 'succeeded') {
    try {
      await generateCoverAndPreview(claim.workspaceId, claim.opportunityId, options.coverGenerator, options.previewPath);
    } catch (caught) {
      coverError = caught instanceof Error ? caught.message : 'Image generation unavailable';
      repository.appendTimelineEvent(claim.workspaceId, {
        runId: claim.runId, opportunityId: claim.opportunityId, role: 'producer', kind: 'cover.failed',
        message: 'The event is saved. Its cover can be retried from the event profile.', metadata: { error: coverError },
      });
    }
  }
  return { outcome: 'processed', claim, taskStatus, error, coverError };
}
