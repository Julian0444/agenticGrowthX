import { randomUUID } from 'node:crypto';
import { database as db } from '@growthx/storage';
import type { CalendarSlot, CampaignChannel } from './facts';

// Campaigns and their assets. Writes here are called inside the task
// completion transaction; reads are scoped to one workspace.

export type CampaignAssetStatus = 'draft' | 'pending_approval' | 'approved' | 'done' | 'failed' | 'cancelled';

export interface CampaignAssetContent {
  title: string;
  subject: string | null;
  body: string;
  cta: string;
}

export interface CampaignAsset {
  id: string;
  campaignId: string;
  slotKey: string;
  channel: CampaignChannel;
  purpose: string;
  content: CampaignAssetContent;
  creativeUrl: string | null;
  scheduledFor: string | null;
  approvalId: string | null;
  status: CampaignAssetStatus;
  createdAt: string;
  updatedAt: string;
}

export interface Campaign {
  id: string;
  projectId: string | null;
  opportunityId: string;
  name: string;
  status: 'planning' | 'active' | 'completed' | 'cancelled';
  eventDate: string;
  eventLocation: string | null;
  draftVersion: number;
  channels: CampaignChannel[];
  calendar: CalendarSlot[];
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

type Row = Record<string, unknown>;
const text = (record: Row, key: string) => record[key] == null ? null : String(record[key]);

function mapCampaign(record: Row): Campaign {
  return {
    id: String(record.id), projectId: text(record, 'project_id'), opportunityId: String(record.opportunity_id), name: String(record.name),
    status: record.status as Campaign['status'], eventDate: String(record.event_date), eventLocation: text(record, 'event_location'), draftVersion: Number(record.draft_version),
    channels: JSON.parse(String(record.channels_json)) as CampaignChannel[], calendar: JSON.parse(String(record.calendar_json)) as CalendarSlot[],
    createdBy: String(record.created_by), createdAt: String(record.created_at), updatedAt: String(record.updated_at),
  };
}

export function mapAsset(record: Row): CampaignAsset {
  return {
    id: String(record.id), campaignId: String(record.campaign_id), slotKey: String(record.slot_key), channel: record.channel as CampaignChannel, purpose: String(record.purpose),
    content: JSON.parse(String(record.content_json)) as CampaignAssetContent, creativeUrl: text(record, 'creative_url'), scheduledFor: text(record, 'scheduled_for'),
    approvalId: text(record, 'approval_id'), status: record.status as CampaignAssetStatus, createdAt: String(record.created_at), updatedAt: String(record.updated_at),
  };
}

/** The open campaign for an event, or a new one (call inside a transaction). A replanned calendar replaces the old one. */
export function upsertCampaign(workspaceId: string, input: {
  projectId: string | null; opportunityId: string; name: string; eventDate: string; eventLocation: string | null; draftVersion: number; channels: CampaignChannel[]; calendar: CalendarSlot[]; createdBy: string;
}): { campaign: Campaign; created: boolean } {
  const timestamp = new Date().toISOString();
  const existing = db().prepare(`SELECT * FROM campaigns WHERE workspace_id = ? AND opportunity_id = ? AND status IN ('planning', 'active') ORDER BY created_at DESC LIMIT 1`).get(workspaceId, input.opportunityId) as Row | undefined;
  if (existing) {
    db().prepare('UPDATE campaigns SET name = ?, event_date = ?, event_location = ?, draft_version = ?, channels_json = ?, calendar_json = ?, updated_at = ? WHERE id = ?')
      .run(input.name, input.eventDate, input.eventLocation, input.draftVersion, JSON.stringify(input.channels), JSON.stringify(input.calendar), timestamp, String(existing.id));
    return { campaign: mapCampaign(db().prepare('SELECT * FROM campaigns WHERE id = ?').get(String(existing.id)) as Row), created: false };
  }
  const campaignId = `campaign_${randomUUID()}`;
  db().prepare(`INSERT INTO campaigns(id, workspace_id, project_id, opportunity_id, name, status, event_date, event_location, draft_version, channels_json, calendar_json, created_by, created_at, updated_at)
    VALUES(?, ?, ?, ?, ?, 'planning', ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(campaignId, workspaceId, input.projectId, input.opportunityId, input.name, input.eventDate, input.eventLocation, input.draftVersion, JSON.stringify(input.channels), JSON.stringify(input.calendar), input.createdBy, timestamp, timestamp);
  return { campaign: mapCampaign(db().prepare('SELECT * FROM campaigns WHERE id = ?').get(campaignId) as Row), created: true };
}

/** Save an asset for a calendar slot (call inside a transaction). An asset already sent for approval is not overwritten. */
export function upsertAsset(workspaceId: string, campaignId: string, input: { slot: CalendarSlot; content: CampaignAssetContent; creativeUrl: string | null; scheduledFor: string | null }): CampaignAsset {
  const timestamp = new Date().toISOString();
  const existing = db().prepare('SELECT * FROM campaign_assets WHERE campaign_id = ? AND slot_key = ? AND workspace_id = ?').get(campaignId, input.slot.key, workspaceId) as Row | undefined;
  if (existing && !['draft', 'cancelled'].includes(String(existing.status))) throw new TypeError(`The ${input.slot.label} asset is already waiting for approval or done; edit it in Approvals instead.`);
  if (existing) {
    db().prepare(`UPDATE campaign_assets SET content_json = ?, creative_url = ?, scheduled_for = ?, status = 'draft', approval_id = NULL, updated_at = ? WHERE id = ?`)
      .run(JSON.stringify(input.content), input.creativeUrl, input.scheduledFor, timestamp, String(existing.id));
    return mapAsset(db().prepare('SELECT * FROM campaign_assets WHERE id = ?').get(String(existing.id)) as Row);
  }
  const assetId = `asset_${randomUUID()}`;
  db().prepare(`INSERT INTO campaign_assets(id, workspace_id, campaign_id, slot_key, channel, purpose, content_json, creative_url, scheduled_for, approval_id, status, created_at, updated_at)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'draft', ?, ?)`)
    .run(assetId, workspaceId, campaignId, input.slot.key, input.slot.channel, input.slot.purpose, JSON.stringify(input.content), input.creativeUrl, input.scheduledFor, timestamp, timestamp);
  return mapAsset(db().prepare('SELECT * FROM campaign_assets WHERE id = ?').get(assetId) as Row);
}

export function attachApproval(workspaceId: string, assetId: string, approvalId: string): void {
  db().prepare(`UPDATE campaign_assets SET approval_id = ?, status = 'pending_approval', updated_at = ? WHERE id = ? AND workspace_id = ?`).run(approvalId, new Date().toISOString(), assetId, workspaceId);
}

export function listCampaigns(workspaceId: string, filter: { projectId?: string | null; opportunityId?: string } = {}): Array<Campaign & { assets: CampaignAsset[] }> {
  const campaigns = (db().prepare(`SELECT * FROM campaigns WHERE workspace_id = ? AND (? IS NULL OR project_id = ?) AND (? IS NULL OR opportunity_id = ?) ORDER BY created_at, rowid`)
    .all(workspaceId, filter.projectId ?? null, filter.projectId ?? null, filter.opportunityId ?? null, filter.opportunityId ?? null) as Row[]).map(mapCampaign);
  return campaigns.map(campaign => ({
    ...campaign,
    assets: (db().prepare('SELECT * FROM campaign_assets WHERE workspace_id = ? AND campaign_id = ? ORDER BY scheduled_for, slot_key').all(workspaceId, campaign.id) as Row[]).map(mapAsset),
  }));
}
