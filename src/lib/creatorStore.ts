import { supabase, type Creator } from '@/lib/supabase';
import { safeTrim } from '@/lib/strings';
import { deleteKVWhere, getSnapshot, readTable, writeTable } from '@/lib/snapshotStore';

export const SANDBOX_CREATOR_ID = 'sandbox-preview-model';

export type ModelApprovalStatus = 'pending' | 'approved';

export interface ModelApproval {
  approvalId: string;
  approvalStatus: ModelApprovalStatus;
}

export interface NewCreatorInput {
  display_name: string;
  handle: string;
  email: string;
  onboarding_progress: number;
  stage: Creator['stage'];
}

export interface NormalizedModel extends Creator {
  name: string;
  stageName: string;
  phone: string;
  country: string;
  timezone: string;
  bio: string;
  notes: string;
  status: string;
  currency: string;
  approvalId: string;
  approvalStatus: ModelApprovalStatus;
  photos: unknown[];
  videos: unknown[];
  platforms: unknown[];
}

function asRecord(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
}

function stringValue(source: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const value = safeTrim(source[key]);
    if (value) return value;
  }
  return '';
}

function arrayValue(source: Record<string, unknown>, key: string): unknown[] {
  return Array.isArray(source[key]) ? source[key] : [];
}

export function normalizeModel(raw: unknown): NormalizedModel {
  const source = asRecord(raw);
  const displayName = stringValue(source, 'display_name', 'name', 'stageName', 'stage_name');
  const stageName = stringValue(source, 'stageName', 'stage_name', 'display_name', 'name');
  const stageValue = stringValue(source, 'stage', 'status');
  const stage: Creator['stage'] = stageValue === 'Trial' || stageValue === 'Active' || stageValue === 'Paused'
    ? stageValue
    : 'Pre-Onboarding';

  return {
    id: stringValue(source, 'id', 'creator_id'),
    display_name: displayName,
    handle: stringValue(source, 'handle', 'username'),
    email: stringValue(source, 'email'),
    onboarding_progress: typeof source.onboarding_progress === 'number' && Number.isFinite(source.onboarding_progress)
      ? source.onboarding_progress
      : 0,
    stage,
    created_at: stringValue(source, 'created_at'),
    name: displayName,
    stageName,
    phone: stringValue(source, 'phone'),
    country: stringValue(source, 'country'),
    timezone: stringValue(source, 'timezone'),
    bio: stringValue(source, 'bio'),
    notes: stringValue(source, 'notes'),
    status: stringValue(source, 'status', 'stage'),
    currency: stringValue(source, 'currency'),
    approvalId: stringValue(source, 'approvalId'),
    approvalStatus: source.approvalStatus === 'approved' ? 'approved' : 'pending',
    photos: arrayValue(source, 'photos'),
    videos: arrayValue(source, 'videos'),
    platforms: arrayValue(source, 'platforms'),
  };
}

export async function loadCreators(): Promise<{
  creators: Creator[];
  source: 'supabase' | 'local' | 'merged';
}> {
  const { data, error } = await supabase
    .from('creators')
    .select('*')
    .order('created_at', { ascending: true });
  if (error || !data) return { creators: [], source: 'local' };
  return {
    creators: (data as unknown[]).map((raw: unknown) => normalizeModel(raw)).filter((creator) => creator.id),
    source: 'local',
  };
}

export async function insertCreator(input: NewCreatorInput): Promise<Creator | null> {
  const { data } = await supabase.from('creators').insert(input).select().single();
  return data ? normalizeModel(data) : null;
}

export async function updateCreator(
  id: string,
  patch: Partial<NewCreatorInput>
): Promise<Creator | null> {
  const { data } = await supabase
    .from('creators')
    .update(patch)
    .eq('id', id)
    .select()
    .single();
  return data ? normalizeModel(data) : null;
}

/* ---------- Approval ID (mirrors the Team approval pattern) ---------- */

function newApprovalId(): string {
  const raw = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : Math.random().toString(36).slice(2) + Date.now().toString(36);
  return 'MC-' + raw.replace(/-/g, '').slice(0, 10).toUpperCase();
}

function readApproval(row: Record<string, unknown> | undefined): ModelApproval {
  const source = row ?? {};
  return {
    approvalId: safeTrim(source.approvalId),
    approvalStatus: source.approvalStatus === 'approved' ? 'approved' : 'pending',
  };
}

function patchModelApproval(creatorId: string, patch: ModelApproval): ModelApproval | null {
  const rows = readTable<Record<string, unknown>>('creators');
  const index = rows.findIndex((row) => safeTrim(row.id) === creatorId);
  if (index < 0) return null;
  const nextRows = [...rows];
  nextRows[index] = { ...rows[index], ...patch };
  writeTable('creators', nextRows);
  return readApproval(nextRows[index]);
}

/** Read-only lookup — empty approvalId means none assigned yet. */
export function loadModelApproval(creatorId: string): ModelApproval {
  const id = safeTrim(creatorId);
  const rows = readTable<Record<string, unknown>>('creators');
  return readApproval(rows.find((row) => safeTrim(row.id) === id));
}

/** Assigns an approval ID on first read (sandbox model is never persisted). */
export function ensureModelApproval(creatorId: string): ModelApproval {
  const id = safeTrim(creatorId);
  const rows = readTable<Record<string, unknown>>('creators');
  const index = rows.findIndex((row) => safeTrim(row.id) === id);
  if (index < 0) return { approvalId: '', approvalStatus: 'pending' };
  const current = readApproval(rows[index]);
  if (current.approvalId || id === SANDBOX_CREATOR_ID) return current;
  return patchModelApproval(id, { approvalId: newApprovalId(), approvalStatus: 'pending' }) ?? current;
}

export function approveModel(creatorId: string): ModelApproval | null {
  const id = safeTrim(creatorId);
  const current = loadModelApproval(id);
  return patchModelApproval(id, { approvalId: current.approvalId || newApprovalId(), approvalStatus: 'approved' });
}

export function regenerateModelApproval(creatorId: string): ModelApproval | null {
  return patchModelApproval(safeTrim(creatorId), { approvalId: newApprovalId(), approvalStatus: 'pending' });
}

/* ---------- Delete model ---------- */

export interface DeleteModelResult {
  tableRowsRemoved: number;
  snapshotKeysRemoved: number;
  browserKeysRemoved: number;
}

function rowMentionsCreator(row: Record<string, unknown>, creatorId: string): boolean {
  for (const [key, value] of Object.entries(row)) {
    if (safeTrim(value) === creatorId) return true;
    if (Array.isArray(value) && value.some((item) => safeTrim(item) === creatorId)) return true;
    if (key === 'creator_ids' && Array.isArray(value) && value.some((item) => safeTrim(item) === creatorId)) return true;
  }
  return false;
}

export async function deleteModel(id: string): Promise<DeleteModelResult> {
  const creatorId = safeTrim(id);
  const result: DeleteModelResult = { tableRowsRemoved: 0, snapshotKeysRemoved: 0, browserKeysRemoved: 0 };
  if (!creatorId) return result;

  /* Snapshot tables: remove every row bound to this creator across all tables. */
  const state = getSnapshot();
  for (const [table, rows] of Object.entries(state.tables)) {
    if (!Array.isArray(rows)) continue;
    const kept = rows.filter((row) => {
      if (!row || typeof row !== 'object') return true;
      const isMatch = rowMentionsCreator(row as Record<string, unknown>, creatorId);
      if (isMatch) result.tableRowsRemoved++;
      return !isMatch;
    });
    if (kept.length !== rows.length) writeTable(table, kept);
  }

  /* Snapshot KV entries keyed by creator id (settings, notes, ideas,
     credentials, statistics, competitions, meetings, library activity). */
  result.snapshotKeysRemoved = deleteKVWhere((key) => key.includes(creatorId));

  /* Legacy direct-localStorage keys (pre-snapshot migration leftovers) that
     carry the creator id. */
  try {
    const doomed: string[] = [];
    for (let i = 0; i < window.localStorage.length; i++) {
      const key = window.localStorage.key(i);
      if (key && key.includes(creatorId)) doomed.push(key);
    }
    for (const key of doomed) {
      window.localStorage.removeItem(key);
      result.browserKeysRemoved++;
    }
  } catch {
    // localStorage unavailable — snapshot cleanup already done
  }

  /* Finally, remove the model from the roster itself. */
  await supabase.from('creators').delete().eq('id', creatorId);
  return result;
}
