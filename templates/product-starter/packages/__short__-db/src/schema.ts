import type { ColumnType, Generated } from 'kysely';

/** Kysely table types of `__short___db` (schema `__short__`). bigint columns arrive as strings (tenant-db parsers). */
type Timestamp = ColumnType<Date, Date | string, Date | string>;
type CreatedAt = ColumnType<Date, Date | string | undefined, never>;

export interface BranchRefsTable {
  organization_id: string;
  branch_id: string;
  branch_key: string;
  status: 'active' | 'inactive' | 'closed';
  version: ColumnType<string, string | number, string | number>;
  changed_at: Timestamp;
  synced_at: Generated<Date>;
}

export interface ProcessedEventsTable {
  consumer_name: string;
  event_id: string;
  processed_at: CreatedAt;
}

export interface AuditEventsTable {
  audit_id: Generated<string>;
  organization_id: string;
  actor_membership_id: string | null;
  action: string;
  target_type: string;
  target_id: string;
  request_id: string | null;
  details: ColumnType<Record<string, unknown>, string | undefined, never>;
  created_at: CreatedAt;
}

export interface Database {
  '__short__.branch_refs': BranchRefsTable;
  '__short__.processed_events': ProcessedEventsTable;
  '__short__.audit_events': AuditEventsTable;
}
