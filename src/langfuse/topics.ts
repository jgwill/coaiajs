// coaiajs/src/langfuse/topics.ts — Topics, read only, over /api/public/unstable/topic-*
//
// Topics groups traces by facets (Intent, Sentiment, Outcome, Issues, or a custom
// question): each trace gets a summary per facet, summaries are clustered into
// topics, and a trace is assigned at most one topic per facet in a map. A live map
// updates daily; a snapshot covers one fixed window.
//
// The provider marks these endpoints unstable while Topics is in public beta, so
// their shape may change. Nothing here creates, refreshes or deletes a map: each
// new facet result is billed, so starting one stays a person's act in the UI.
// A topic's stableId is kept across map updates; its name can change when the
// map is rebuilt, so refer to a topic by its stableId.

import { getClient } from './client.js';

export type TopicMapKind = 'live' | 'snapshot';

/** Scope and window shared by the topic, summary and assignment reads. */
export interface TopicScope {
  /** Start of the window, trace start time inclusive (ISO 8601). */
  from?: string;
  /** End of the window, trace start time exclusive (ISO 8601). */
  to?: string;
  mapId?: string;
  mapName?: string;
  mapKind?: TopicMapKind;
  facetId?: string;
  facetName?: string;
  /** JSON array of the provider's filter conditions. */
  filter?: string;
}

export interface TopicMapFilters {
  kind?: TopicMapKind;
  name?: string;
  enabled?: boolean;
  status?: string;
  filter?: string;
  page?: number;
  limit?: number;
}

export interface TopicFacetFilters {
  name?: string;
  active?: boolean;
  filter?: string;
  page?: number;
  limit?: number;
}

export interface TopicListFilters extends TopicScope {
  orderBy?: string;
  page?: number;
  limit?: number;
}

export interface TopicResultFilters extends TopicScope {
  topicStableId?: string;
  topicName?: string;
  traceId?: string;
  orderBy?: string;
  limit?: number;
  cursor?: string;
}

export interface TopicSummaryFilters extends TopicResultFilters {
  /** complete, not_applicable, insufficient_input, empty_input, input_too_large */
  state?: string;
  /** assigned, outlier, awaiting_map */
  assignmentStatus?: string;
  truncateSummaries?: boolean;
}

export interface TopicAssignmentFilters extends TopicResultFilters {
  /** assigned or outlier */
  status?: string;
}

const BASE = '/api/public/unstable';

function query(params: Record<string, string | number | boolean | undefined | null>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    search.set(key, String(value));
  }
  return search.size ? `?${search.toString()}` : '';
}

function scope(f: TopicScope): Record<string, string | undefined> {
  return {
    fromTimestamp: f.from,
    toTimestamp: f.to,
    mapId: f.mapId,
    mapName: f.mapName,
    mapKind: f.mapKind,
    facetId: f.facetId,
    facetName: f.facetName,
    filter: f.filter,
  };
}

async function read(path: string): Promise<string> {
  const result = await getClient().request<unknown>('GET', `${BASE}${path}`);
  return JSON.stringify(result, null, 2);
}

/** Live maps (`live_<id>`) and snapshots (`snapshot_<id>`). */
export async function listTopicMaps(f: TopicMapFilters = {}): Promise<string> {
  return read(`/topic-maps${query({ ...f })}`);
}

export async function getTopicMap(mapId: string): Promise<string> {
  return read(`/topic-maps/${encodeURIComponent(mapId)}`);
}

/** Facets; only those active in a live map unless `active` is given. */
export async function listTopicFacets(f: TopicFacetFilters = {}): Promise<string> {
  return read(`/topic-facets${query({ ...f })}`);
}

/** Topics of the matched maps' current runs, with trace counts in the window. Defaults to live maps. */
export async function listTopics(f: TopicListFilters = {}): Promise<string> {
  return read(`/topics${query({ ...scope(f), orderBy: f.orderBy, page: f.page, limit: f.limit })}`);
}

/** One topic by its stable id. */
export async function getTopic(stableId: string, f: TopicScope = {}): Promise<string> {
  const { facetId: _facetId, facetName: _facetName, filter: _filter, ...rest } = f;
  return read(`/topics/${encodeURIComponent(stableId)}${query({ ...scope(rest) })}`);
}

/** The current summary per trace and facet. Paged by cursor. */
export async function listTopicSummaries(f: TopicSummaryFilters = {}): Promise<string> {
  return read(`/topic-summaries${query({
    ...scope(f),
    topicStableId: f.topicStableId,
    topicName: f.topicName,
    traceId: f.traceId,
    state: f.state,
    assignmentStatus: f.assignmentStatus,
    truncateSummaries: f.truncateSummaries,
    orderBy: f.orderBy,
    limit: f.limit,
    cursor: f.cursor,
  })}`);
}

/** The current topic assignment per trace, facet and map. Paged by cursor. */
export async function listTopicAssignments(f: TopicAssignmentFilters = {}): Promise<string> {
  return read(`/topic-assignments${query({
    ...scope(f),
    topicStableId: f.topicStableId,
    topicName: f.topicName,
    traceId: f.traceId,
    status: f.status,
    orderBy: f.orderBy,
    limit: f.limit,
    cursor: f.cursor,
  })}`);
}

/** A readable table of a topics listing: one row per topic, largest first as served. */
export function formatTopicsTable(raw: string | { data?: unknown[] }): string {
  const parsed = (typeof raw === 'string' ? JSON.parse(raw) : raw) as { data?: Record<string, unknown>[] };
  const rows = parsed.data ?? [];
  if (!rows.length) return '(no topics)';
  const header = ['traces', 'facet', 'topic', 'stableId', 'map'];
  const lines = rows.map((t) => {
    const facet = (t.facet ?? {}) as Record<string, unknown>;
    return [
      String(t.traceCount ?? ''),
      String(facet.name ?? facet.id ?? ''),
      String(t.name ?? ''),
      String(t.stableId ?? ''),
      String(t.mapName ?? t.mapId ?? ''),
    ];
  });
  const widths = header.map((h, i) => Math.max(h.length, ...lines.map((l) => l[i]!.length)));
  const fmt = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i]!)).join('  ').trimEnd();
  return [fmt(header), widths.map((w) => '-'.repeat(w)).join('  '), ...lines.map(fmt)].join('\n');
}
