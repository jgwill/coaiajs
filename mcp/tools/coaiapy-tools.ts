// coaiajs/mcp/tools/coaiapy-tools.ts — Tool definitions for coaiapy-equivalent tools
// Port of coaiapy-mcp/server.py tool schemas (19 tools), and the 8 read tools for skills and Topics

import type { FeatureConfig } from '../config.js';

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

// ─── Skills and Topics ─────────────────────────────────────────────
// Read only. Publishing a skill or moving its label stays in the CLI (coaia fuse skills push, label),
// where --dry-run shows what would leave the folder.

const text = (description: string) => ({ type: 'string', description });
const count = (description: string) => ({ type: 'integer', description });

const TOPIC_WINDOW = {
  from: text('Start of the window, by trace start time (ISO 8601)'),
  to: text('End of the window, by trace start time (ISO 8601)'),
  map_id: text('Map id: live_<id> or snapshot_<id>'),
  map_name: text('Map name'),
  map_kind: { type: 'string', enum: ['live', 'snapshot'], description: 'Kind of map' },
};
const TOPIC_SCOPE = {
  ...TOPIC_WINDOW,
  facet_id: text('Facet id'),
  facet_name: text('Facet name, e.g. Issues'),
  filter: text("JSON array of the provider's filter conditions"),
};
const TOPIC_ROWS = {
  ...TOPIC_SCOPE,
  topic_stable_id: text('Topic stable id'),
  topic_name: text('Topic name'),
  trace_id: text('Trace id'),
  order_by: text('e.g. timestamp.desc'),
  limit: count('Rows per page (at most 100)'),
  cursor: text('meta.cursor of the previous page'),
};
const PAGE = { page: count('Page number'), limit: count('Results per page (at most 100)') };

const SKILL_AND_TOPIC_TOOLS: ToolDefinition[] = [
  {
    name: 'coaia_fuse_skills_list',
    description: 'List the agent skills kept in Langfuse, with their latest and production versions',
    inputSchema: {
      type: 'object',
      properties: {
        search: text('Search names and descriptions'),
        name: text('Exact skill name'),
        tag: text('Shared skill tag'),
        ...PAGE,
        json_output: { type: 'boolean', description: 'Return raw JSON' },
      },
    },
  },
  {
    name: 'coaia_fuse_skills_get',
    description: 'Get one version of a Langfuse skill and its file manifest. With neither label nor version it is the production version',
    inputSchema: {
      type: 'object',
      properties: {
        name: text('Skill name'),
        label: text('Skill label, e.g. latest or production. Not together with version'),
        version: count('Skill version'),
        include_content: { type: 'boolean', description: "Include each file's text" },
      },
      required: ['name'],
    },
  },
  {
    name: 'coaia_fuse_topics_maps',
    description: 'List Langfuse topic maps, live and snapshots, or get one by map_id. No maps means nobody has started one in this project',
    inputSchema: {
      type: 'object',
      properties: {
        map_id: text('Get this one map: live_<id> or snapshot_<id>'),
        kind: { type: 'string', enum: ['live', 'snapshot'], description: 'Kind of map' },
        name: text('Map name'),
        status: text('Snapshot status'),
        ...PAGE,
      },
    },
  },
  {
    name: 'coaia_fuse_topics_facets',
    description: 'List topic facets (only those active in a live map unless active is given)',
    inputSchema: {
      type: 'object',
      properties: {
        name: text('Facet name'),
        active: { type: 'boolean', description: 'true: in at least one live map; false: in none' },
        filter: text("JSON array of the provider's filter conditions"),
        ...PAGE,
      },
    },
  },
  {
    name: 'coaia_fuse_topics_list',
    description: 'List the topics of the current maps with their trace counts (live maps unless a map is named)',
    inputSchema: {
      type: 'object',
      properties: {
        ...TOPIC_SCOPE,
        order_by: text('e.g. traceCount.desc'),
        ...PAGE,
        json_output: { type: 'boolean', description: 'Return raw JSON' },
      },
    },
  },
  {
    name: 'coaia_fuse_topics_get',
    description: 'Get one topic by its stable id',
    inputSchema: {
      type: 'object',
      properties: { stable_id: text('Topic stable id'), ...TOPIC_WINDOW },
      required: ['stable_id'],
    },
  },
  {
    name: 'coaia_fuse_topics_summaries',
    description: 'The current topic summary of each trace per facet',
    inputSchema: {
      type: 'object',
      properties: {
        ...TOPIC_ROWS,
        state: text('complete, not_applicable, insufficient_input, empty_input or input_too_large'),
        assignment_status: text('assigned, outlier or awaiting_map'),
        truncate_summaries: { type: 'boolean', description: 'Cut summaries to 500 characters' },
      },
    },
  },
  {
    name: 'coaia_fuse_topics_assignments',
    description: 'The current topic of each trace per facet and map: which traces a topic holds, or which topics a trace is in',
    inputSchema: {
      type: 'object',
      properties: { ...TOPIC_ROWS, status: text('assigned or outlier') },
    },
  },
];

export function getCoaiapyToolDefinitions(featureConfig: FeatureConfig): ToolDefinition[] {
  const tools: ToolDefinition[] = [];

  // ─── Redis Tools ────────────────────────────────────────────────

  if (featureConfig.isToolEnabled('coaia_tash')) {
    tools.push({
      name: 'coaia_tash',
      description: 'Stash key-value pair to Redis',
      inputSchema: {
        type: 'object',
        properties: {
          key: { type: 'string', description: 'Redis key' },
          value: { type: 'string', description: 'Value to store' },
          ttl: { type: 'integer', description: 'Optional TTL in seconds' },
        },
        required: ['key', 'value'],
      },
    });
  }

  if (featureConfig.isToolEnabled('coaia_fetch')) {
    tools.push({
      name: 'coaia_fetch',
      description: 'Fetch value from Redis by key',
      inputSchema: {
        type: 'object',
        properties: {
          key: { type: 'string', description: 'Redis key to fetch' },
        },
        required: ['key'],
      },
    });
  }

  // ─── Trace Tools ────────────────────────────────────────────────

  if (featureConfig.isToolEnabled('coaia_fuse_trace_create')) {
    tools.push({
      name: 'coaia_fuse_trace_create',
      description: 'Create a Langfuse trace for observability tracking',
      inputSchema: {
        type: 'object',
        properties: {
          trace_id: { type: 'string', description: 'Unique trace identifier' },
          user_id: { type: 'string', description: 'User identifier' },
          session_id: { type: 'string', description: 'Session identifier' },
          tags: { type: 'array', items: { type: 'string' }, description: 'Trace tags' },
          version: { type: 'string', description: 'Application version' },
          environment: { type: 'string', description: 'Environment name' },
          name: { type: 'string', description: 'Trace name' },
          metadata: { type: 'object', description: 'Metadata dictionary' },
          input_data: { description: 'Input data' },
          output_data: { description: 'Output data' },
        },
        required: ['trace_id'],
      },
    });
  }

  if (featureConfig.isToolEnabled('coaia_fuse_add_observation')) {
    tools.push({
      name: 'coaia_fuse_add_observation',
      description: 'Add an observation (event, span, or generation) to a trace',
      inputSchema: {
        type: 'object',
        properties: {
          observation_id: { type: 'string', description: 'Unique observation identifier' },
          trace_id: { type: 'string', description: 'Parent trace ID' },
          name: { type: 'string', description: 'Observation name' },
          observation_type: { type: 'string', enum: ['SPAN', 'EVENT', 'GENERATION'], description: 'Observation type' },
          parent_id: { type: 'string', description: 'Parent observation ID for nesting' },
          session_id: { type: 'string', description: 'Session ID the observation belongs to' },
          user_id: { type: 'string', description: 'User ID the observation belongs to' },
          trace_name: { type: 'string', description: 'Trace name for the trace this observation belongs to' },
          tags: { type: 'array', items: { type: 'string' }, description: 'Trace tags' },
          metadata: { type: 'object', description: 'Metadata' },
          input_data: { description: 'Input data' },
          output_data: { description: 'Output data' },
          start_time: { type: 'string', description: 'Start timestamp (ISO 8601)' },
          end_time: { type: 'string', description: 'End timestamp (ISO 8601)' },
        },
        required: ['observation_id', 'trace_id', 'name'],
      },
    });
  }

  if (featureConfig.isToolEnabled('coaia_fuse_trace_get')) {
    tools.push({
      name: 'coaia_fuse_trace_get',
      description: 'Get a specific trace by ID with all its observations',
      inputSchema: {
        type: 'object',
        properties: {
          trace_id: { type: 'string', description: 'Trace ID to fetch' },
          json_output: { type: 'boolean', description: 'Return raw JSON instead of formatted tree' },
        },
        required: ['trace_id'],
      },
    });
  }

  if (featureConfig.isToolEnabled('coaia_fuse_trace_view')) {
    tools.push({
      name: 'coaia_fuse_trace_view',
      description: 'View trace details with observations (alias for trace_get)',
      inputSchema: {
        type: 'object',
        properties: {
          trace_id: { type: 'string', description: 'Trace ID' },
          json_output: { type: 'boolean', description: 'Return raw JSON' },
        },
        required: ['trace_id'],
      },
    });
  }

  if (featureConfig.isToolEnabled('coaia_fuse_observation_get')) {
    tools.push({
      name: 'coaia_fuse_observation_get',
      description: 'Get a specific observation by ID',
      inputSchema: {
        type: 'object',
        properties: {
          observation_id: { type: 'string', description: 'Observation ID' },
          json_output: { type: 'boolean', description: 'Return raw JSON' },
        },
        required: ['observation_id'],
      },
    });
  }

  if (featureConfig.isToolEnabled('coaia_fuse_traces_list')) {
    tools.push({
      name: 'coaia_fuse_traces_list',
      description: 'List traces with optional filtering by session, user, name, tags, and time range',
      inputSchema: {
        type: 'object',
        properties: {
          session_id: { type: 'string', description: 'Filter by session ID' },
          user_id: { type: 'string', description: 'Filter by user ID' },
          name: { type: 'string', description: 'Filter by trace name' },
          tags: { type: 'array', items: { type: 'string' }, description: 'Filter by tags' },
          from_timestamp: { type: 'string', description: 'Filter from timestamp (ISO 8601)' },
          to_timestamp: { type: 'string', description: 'Filter to timestamp (ISO 8601)' },
          cursor: { type: 'string', description: 'Cursor from a prior response' },
          limit: { type: 'integer', description: 'Items per request', default: 50 },
          json_output: { type: 'boolean', description: 'Return raw JSON instead of markdown table' },
        },
      },
    });
  }

  if (featureConfig.isToolEnabled('coaia_fuse_traces_session_view')) {
    tools.push({
      name: 'coaia_fuse_traces_session_view',
      description: 'View all traces for a specific session',
      inputSchema: {
        type: 'object',
        properties: {
          session_id: { type: 'string', description: 'Session ID to view traces for' },
          json_output: { type: 'boolean', description: 'Return raw JSON' },
        },
        required: ['session_id'],
      },
    });
  }

  // ─── Prompts Tools ──────────────────────────────────────────────

  if (featureConfig.isToolEnabled('coaia_fuse_prompts_list')) {
    tools.push({
      name: 'coaia_fuse_prompts_list',
      description: 'List all Langfuse prompts',
      inputSchema: { type: 'object', properties: {} },
    });
  }

  if (featureConfig.isToolEnabled('coaia_fuse_prompts_get')) {
    tools.push({
      name: 'coaia_fuse_prompts_get',
      description: 'Get a specific Langfuse prompt by name',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Prompt name' },
          label: { type: 'string', description: 'Optional deployment label' },
        },
        required: ['name'],
      },
    });
  }

  // ─── Dataset Tools ──────────────────────────────────────────────

  if (featureConfig.isToolEnabled('coaia_fuse_datasets_list')) {
    tools.push({
      name: 'coaia_fuse_datasets_list',
      description: 'List all Langfuse datasets',
      inputSchema: { type: 'object', properties: {} },
    });
  }

  if (featureConfig.isToolEnabled('coaia_fuse_datasets_get')) {
    tools.push({
      name: 'coaia_fuse_datasets_get',
      description: 'Get a specific dataset by name',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Dataset name' },
        },
        required: ['name'],
      },
    });
  }

  // ─── Score Config Tools ─────────────────────────────────────────

  if (featureConfig.isToolEnabled('coaia_fuse_score_configs_list')) {
    tools.push({
      name: 'coaia_fuse_score_configs_list',
      description: 'List all Langfuse score configurations',
      inputSchema: { type: 'object', properties: {} },
    });
  }

  if (featureConfig.isToolEnabled('coaia_fuse_score_configs_get')) {
    tools.push({
      name: 'coaia_fuse_score_configs_get',
      description: 'Get specific Langfuse score configuration',
      inputSchema: {
        type: 'object',
        properties: {
          name_or_id: { type: 'string', description: 'Score config name or ID' },
        },
        required: ['name_or_id'],
      },
    });
  }

  if (featureConfig.isToolEnabled('coaia_fuse_score_apply')) {
    tools.push({
      name: 'coaia_fuse_score_apply',
      description: 'Apply a score configuration to a trace or observation with validation',
      inputSchema: {
        type: 'object',
        properties: {
          config_name_or_id: { type: 'string', description: 'Name or ID of the score configuration' },
          target_type: { type: 'string', enum: ['trace', 'session'], description: 'Target type' },
          target_id: { type: 'string', description: 'ID of the trace or session' },
          value: { description: 'Score value (validated against config)' },
          observation_id: { type: 'string', description: 'Optional observation ID' },
          comment: { type: 'string', description: 'Optional comment' },
        },
        required: ['config_name_or_id', 'target_type', 'target_id', 'value'],
      },
    });
  }

  // ─── Comment Tools ──────────────────────────────────────────────

  if (featureConfig.isToolEnabled('coaia_fuse_comments_list')) {
    tools.push({
      name: 'coaia_fuse_comments_list',
      description: 'List comments with optional filtering by object type/ID or author',
      inputSchema: {
        type: 'object',
        properties: {
          object_type: { type: 'string', description: 'Filter by object type (trace, observation, session, prompt)' },
          object_id: { type: 'string', description: 'Filter by specific object ID' },
          author_user_id: { type: 'string', description: 'Filter by author user ID' },
          page: { type: 'integer', description: 'Page number', default: 1 },
          limit: { type: 'integer', description: 'Items per page', default: 50 },
        },
      },
    });
  }

  if (featureConfig.isToolEnabled('coaia_fuse_comments_get')) {
    tools.push({
      name: 'coaia_fuse_comments_get',
      description: 'Get a specific comment by ID',
      inputSchema: {
        type: 'object',
        properties: {
          comment_id: { type: 'string', description: 'Comment ID' },
        },
        required: ['comment_id'],
      },
    });
  }

  if (featureConfig.isToolEnabled('coaia_fuse_comments_create')) {
    tools.push({
      name: 'coaia_fuse_comments_create',
      description: 'Create a comment attached to an object (trace, observation, session, or prompt)',
      inputSchema: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'Comment text' },
          object_type: { type: 'string', description: 'Object type (trace, observation, session, prompt)' },
          object_id: { type: 'string', description: 'Object ID' },
          author_user_id: { type: 'string', description: 'Author user ID' },
        },
        required: ['text', 'object_type', 'object_id'],
      },
    });
  }

  // ─── Media Tools (FULL only) ────────────────────────────────────

  if (featureConfig.isToolEnabled('coaia_fuse_media_upload')) {
    tools.push({
      name: 'coaia_fuse_media_upload',
      description: 'Upload a file and attach it to a Langfuse trace or observation. Supports images, video, audio, documents. Auto-detects MIME type.',
      inputSchema: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: 'Absolute path to the file to upload' },
          trace_id: { type: 'string', description: 'Trace ID to attach media to' },
          field: { type: 'string', enum: ['input', 'output', 'metadata'], description: 'Field to attach to', default: 'input' },
          observation_id: { type: 'string', description: 'Optional observation ID' },
          content_type: { type: 'string', description: 'MIME type override (auto-detected if omitted)' },
        },
        required: ['file_path', 'trace_id'],
      },
    });
  }

  if (featureConfig.isToolEnabled('coaia_fuse_media_get')) {
    tools.push({
      name: 'coaia_fuse_media_get',
      description: 'Get media metadata by media ID',
      inputSchema: {
        type: 'object',
        properties: {
          media_id: { type: 'string', description: 'Media ID' },
        },
        required: ['media_id'],
      },
    });
  }

  tools.push(...SKILL_AND_TOPIC_TOOLS.filter((tool) => featureConfig.isToolEnabled(tool.name)));

  return tools;
}
