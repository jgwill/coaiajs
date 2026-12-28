#!/usr/bin/env node
import { Command, type Option, type ParseOptions } from 'commander';
import chalk from 'chalk';
import { readFileSync, writeFileSync, existsSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { tash, fetch as redisFetch, keys as redisKeys, disconnect as redisDisconnect } from './redis.js';
import { loadConfig, getConfig } from './config.js';
import { llm as llmCall, transcribeAudio, abstractProcess } from './llm.js';
import { listIssues, getIssue } from './github.js';
import { createEnvironment, findEnvironment } from './environment.js';
import { getPackageVersion } from './version.js';
import {
  formatTable, formatJson, formatError, formatSuccess,
  truncate, formatDate, formatProgress, setColorEnabled,
} from './cli-helpers.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface GlobalOpts {
  env?: string;
  memoryPath?: string;
  color: boolean;
  json: boolean;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyModule = Record<string, (...args: any[]) => any>;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function loadModule(name: string): Promise<AnyModule> {
  const paths: Record<string, string> = {
    langfuse: './langfuse/index.js',
    narrative: './narrative/index.js',
    pde: './pde/index.js',
    planning: './planning/index.js',
    pipeline: './pipeline/index.js',
  };
  const p = paths[name];
  if (!p) throw new Error(`Unknown module: ${name}`);
  try {
    return (await import(p)) as AnyModule;
  } catch {
    throw new Error(`Module '${name}' is not yet implemented. Expected at ${p}`);
  }
}

async function callModule(moduleName: string, funcName: string, ...args: unknown[]): Promise<unknown> {
  const mod = await loadModule(moduleName);
  const fn = mod[funcName];
  if (typeof fn !== 'function') {
    throw new Error(`${moduleName}.${funcName} is not available`);
  }
  return fn(...args);
}

function globals(cmd: Command): GlobalOpts {
  return cmd.optsWithGlobals() as GlobalOpts;
}

function output(data: unknown, cmd: Command): void {
  if (globals(cmd).json) {
    if (typeof data === 'string') {
      try {
        console.log(formatJson(JSON.parse(data)));
        return;
      } catch {
        // Non-JSON strings are valid command results.
      }
    }
    console.log(formatJson(data));
  } else if (typeof data === 'string') {
    console.log(data);
  } else {
    console.log(formatJson(data));
  }
}

function parseJsonValue(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return '';
  const chunks: string[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(String(chunk));
  }
  return chunks.join('');
}

function parseInteger(value: string): number {
  return parseInt(value, 10);
}

function resolveText(
  positional: string | undefined,
  opts: { file?: string },
): string | undefined {
  if (opts.file) return readFileSync(resolve(opts.file), 'utf-8');
  return positional;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function actionHandler(
  fn: (...args: any[]) => Promise<void>,
): (...args: any[]) => Promise<void> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return async (...args: any[]) => {
    try {
      await fn(...args);
    } catch (err) {
      console.error(formatError(err instanceof Error ? err.message : String(err)));
      process.exit(1);
    }
  };
}

// ---------------------------------------------------------------------------
// Root commands
// ---------------------------------------------------------------------------

function registerRootCommands(program: Command): void {
  // ── tash ─────────────────────────────────────────────────────────────
  program
    .command('tash')
    .alias('m')
    .description('Store a key-value pair in Redis')
    .argument('<key>', 'Redis key')
    .argument('[value]', 'Value to store')
    .option('-F, --file <path>', 'Read value from file')
    .option('-T, --ttl <minutes>', 'Time to live in minutes', parseInteger, 5555)
    .option('-v, --verbose', 'Verbose output')
    .action(
      actionHandler(async (key: string, value: string | undefined, opts: { file?: string; ttl?: number; verbose?: boolean }, cmd: Command) => {
        const val = resolveText(value, opts);
        if (!val) {
          console.error(formatError('Value required — provide as argument or with --file'));
          process.exit(1);
        }
        await tash(key, val, opts.ttl);
        if (opts.verbose) {
          console.log(formatSuccess(`Stored ${key} (${val.length} bytes${opts.ttl ? `, ttl=${opts.ttl}m` : ''})`));
        } else {
          console.log(formatSuccess(`Stored ${key}`));
        }
      }),
    );

  // ── fetch ────────────────────────────────────────────────────────────
  program
    .command('fetch')
    .description('Get a value from Redis')
    .argument('<key>', 'Redis key')
    .option('-O, --output <path>', 'Write result to file')
    .option('-v, --verbose', 'Verbose output')
    .action(
      actionHandler(async (key: string, opts: { output?: string; verbose?: boolean }, cmd: Command) => {
        const result = await redisFetch(key);
        if (result === null) {
          console.error(formatError(`Key not found: ${key}`));
          process.exit(1);
        }
        if (opts.output) {
          writeFileSync(resolve(opts.output), result);
          console.log(formatSuccess(`Written to ${opts.output}`));
        } else {
          output(result, cmd);
        }
      }),
    );

  // ── transcribe ───────────────────────────────────────────────────────
  program
    .command('transcribe')
    .alias('t')
    .description('Transcribe audio via Whisper')
    .argument('<file>', 'Audio file path')
    .option('--output <path>', 'Write transcript to file')
    .action(
      actionHandler(async (file: string, opts: { output?: string }, cmd: Command) => {
        const result = await transcribeAudio(resolve(file));
        if (opts.output) {
          writeFileSync(resolve(opts.output), result);
          console.log(formatSuccess(`Transcript written to ${opts.output}`));
        } else {
          output(result, cmd);
        }
      }),
    );

  // ── summarize ────────────────────────────────────────────────────────
  program
    .command('summarize')
    .alias('s')
    .description('Summarize text')
    .argument('[text]', 'Text to summarize')
    .option('--output <path>', 'Write summary to file')
    .option('--file <path>', 'Read text from file')
    .action(
      actionHandler(async (text: string | undefined, opts: { output?: string; file?: string }, cmd: Command) => {
        let input = resolveText(text, opts);
        if (!input) input = await readStdin();
        if (!input) {
          console.error(formatError('Text required — provide as argument, --file, or pipe via stdin'));
          process.exit(1);
        }
        const result = await abstractProcess('summarize', input);
        if (opts.output) {
          writeFileSync(resolve(opts.output), result);
          console.log(formatSuccess(`Summary written to ${opts.output}`));
        } else {
          output(result, cmd);
        }
      }),
    );

  // ── p (process) ──────────────────────────────────────────────────────
  program
    .command('p')
    .description('Process text with a custom tag')
    .argument('<tag>', 'Processing tag')
    .argument('[text]', 'Text to process')
    .option('--output <path>', 'Write result to file')
    .option('--file <path>', 'Read text from file')
    .action(
      actionHandler(async (tag: string, text: string | undefined, opts: { output?: string; file?: string }, cmd: Command) => {
        let input = resolveText(text, opts);
        if (!input) input = await readStdin();
        if (!input) {
          console.error(formatError('Text required — provide as argument, --file, or pipe via stdin'));
          process.exit(1);
        }
        const result = await abstractProcess(tag, input);
        if (opts.output) {
          writeFileSync(resolve(opts.output), result);
          console.log(formatSuccess(`Result written to ${opts.output}`));
        } else {
          output(result, cmd);
        }
      }),
    );

  // ── init ─────────────────────────────────────────────────────────────
  program
    .command('init')
    .description('Create a sample coaia.json config')
    .action(
      actionHandler(async () => {
        const target = resolve('coaia.json');
        if (existsSync(target)) {
          console.error(formatError('coaia.json already exists'));
          process.exit(1);
        }
        const sample = {
          redis: { url: 'redis://localhost:6379' },
          langfuse: { publicKey: '', secretKey: '', baseUrl: 'https://cloud.langfuse.com' },
          openai: { apiKey: '', model: 'gpt-4o-mini' },
          github: { token: '' },
        };
        writeFileSync(target, JSON.stringify(sample, null, 2) + '\n');
        console.log(formatSuccess('Created coaia.json'));
      }),
    );

  // ── llm ──────────────────────────────────────────────────────────────
  program
    .command('llm')
    .description('Make a raw LLM call')
    .argument('<user>', 'User message')
    .argument('[system]', 'System message')
    .option('--temperature <n>', 'Temperature (0-2)', parseFloat)
    .action(
      actionHandler(async (user: string, system: string | undefined, opts: { temperature?: number }, cmd: Command) => {
        const result = await llmCall(user, system, opts.temperature);
        output(result, cmd);
      }),
    );
}

// ---------------------------------------------------------------------------
// Fuse (Langfuse) commands
// ---------------------------------------------------------------------------

function registerFuseCommands(program: Command): void {
  const fuse = program
    .command('fuse')
    .description('Langfuse operations');

  // ── comments ─────────────────────────────────────────────────────────
  const comments = fuse.command('comments').description('Comment operations');

  comments
    .command('list')
    .description('List comments')
    .option('--object-type <type>', 'Filter by object type')
    .option('--object-id <id>', 'Filter by object ID')
    .option('--trace-id <id>', 'Filter by trace ID')
    .option('--author-user-id <id>', 'Filter by author user ID')
    .option('--page <n>', 'Page number', parseInt)
    .option('--limit <n>', 'Results per page', parseInt)
    .action(actionHandler(async (opts: Record<string, unknown>, cmd: Command) => {
      const result = await callModule('langfuse', 'listComments', {
        objectType: opts.objectType ?? (opts.traceId ? 'TRACE' : undefined),
        objectId: opts.objectId ?? opts.traceId,
        authorUserId: opts.authorUserId,
        page: opts.page,
        limit: opts.limit,
      });
      output(result, cmd);
    }));

  comments
    .command('post')
    .description('Post a comment')
    .requiredOption('--content <text>', 'Comment content')
    .requiredOption('--object-type <type>', 'Object type')
    .requiredOption('--object-id <id>', 'Object ID')
    .option('--author-user-id <id>', 'Author user ID')
    .action(actionHandler(async (opts: Record<string, unknown>, cmd: Command) => {
      const result = await callModule('langfuse', 'createComment', {
        text: opts.content,
        objectType: opts.objectType,
        objectId: opts.objectId,
        authorUserId: opts.authorUserId,
      });
      output(result, cmd);
    }));

  // ── prompts ──────────────────────────────────────────────────────────
  const prompts = fuse.command('prompts').description('Prompt management');

  prompts
    .command('list')
    .description('List prompts')
    .option('--page <n>', 'Page number', parseInt)
    .option('--limit <n>', 'Results per page', parseInt)
    .action(actionHandler(async (opts: Record<string, unknown>, cmd: Command) => {
      const result = await callModule('langfuse', 'listPrompts', opts);
      output(result, cmd);
    }));

  prompts
    .command('get')
    .description('Get a prompt')
    .argument('<name>', 'Prompt name')
    .option('--version <n>', 'Prompt version', parseInt)
    .option('--label <label>', 'Prompt deployment label')
    .option('--md', 'Markdown output (default)')
    .action(actionHandler(async (
      name: string,
      opts: { version?: number; label?: string; md?: boolean },
      cmd: Command,
    ) => {
      const result = await callModule('langfuse', 'getPrompt', name, {
        version: opts.version,
        label: opts.label,
      });
      if (globals(cmd).json) {
        console.log(formatJson(typeof result === 'string' ? JSON.parse(result) : result));
      } else {
        const markdown = await callModule('langfuse', 'formatPromptMarkdown', result);
        console.log(markdown);
      }
    }));

  prompts
    .command('create')
    .description('Create a prompt')
    .requiredOption('--name <name>', 'Prompt name')
    .requiredOption('--prompt <text>', 'Prompt text')
    .option('--type <type>', 'Prompt type (text|chat)', 'text')
    .option('--labels <labels>', 'Comma-separated labels')
    .option('--tags <tags>', 'Comma-separated tags')
    .option('--commit-message <text>', 'Commit message')
    .option('--config <json>', 'Config JSON')
    .action(actionHandler(async (opts: Record<string, unknown>, cmd: Command) => {
      const result = await callModule('langfuse', 'createPrompt', {
        name: opts.name,
        content: opts.type === 'chat' ? parseJsonValue(opts.prompt) : opts.prompt,
        promptType: opts.type,
        labels: opts.labels ? String(opts.labels).split(',').map((v) => v.trim()) : undefined,
        tags: opts.tags ? String(opts.tags).split(',').map((v) => v.trim()) : undefined,
        commitMessage: opts.commitMessage,
        config: parseJsonValue(opts.config),
      });
      output(result, cmd);
    }));

  // ── datasets ─────────────────────────────────────────────────────────
  const datasets = fuse.command('datasets').description('Dataset management');

  datasets
    .command('list')
    .description('List datasets')
    .option('--page <n>', 'Page number', parseInt)
    .option('--limit <n>', 'Results per page', parseInt)
    .action(actionHandler(async (opts: Record<string, unknown>, cmd: Command) => {
      const result = await callModule('langfuse', 'listDatasets', opts);
      output(result, cmd);
    }));

  datasets
    .command('get')
    .description('Get a dataset')
    .argument('<name>', 'Dataset name')
    .action(actionHandler(async (name: string, opts: Record<string, unknown>, cmd: Command) => {
      const result = await callModule('langfuse', 'getDataset', name);
      output(result, cmd);
    }));

  datasets
    .command('create')
    .description('Create a dataset')
    .requiredOption('--name <name>', 'Dataset name')
    .option('--description <text>', 'Description')
    .option('--metadata <json>', 'Metadata JSON')
    .action(actionHandler(async (opts: Record<string, unknown>, cmd: Command) => {
      const result = await callModule('langfuse', 'createDataset', {
        ...opts,
        metadata: parseJsonValue(opts.metadata),
      });
      output(result, cmd);
    }));

  // ── sessions ─────────────────────────────────────────────────────────
  // Langfuse v4 has no session entity endpoint. Sessions are reconstructed
  // from observations sharing a sessionId.
  const sessions = fuse.command('sessions').description('Session observation views');

  sessions
    .command('view')
    .description('View traces reconstructed from observations in a session')
    .argument('<sessionId>', 'Session ID')
    .action(actionHandler(async (sessionId: string, opts: Record<string, unknown>, cmd: Command) => {
      const result = await callModule('langfuse', 'sessionView', sessionId);
      output(result, cmd);
    }));

  // ── scores ───────────────────────────────────────────────────────────
  const scores = fuse.command('scores').alias('sc').description('Score management');

  scores
    .command('create')
    .description('Create a score')
    .requiredOption('--name <name>', 'Score name')
    .option('--trace-id <id>', 'Trace ID')
    .option('--observation-id <id>', 'Observation ID')
    .requiredOption('--value <n>', 'Score value', parseFloat)
    .option('--config-id <id>', 'Score config ID')
    .option('--comment <text>', 'Comment')
    .action(actionHandler(async (opts: Record<string, unknown>, cmd: Command) => {
      const result = await callModule('langfuse', 'createScore', opts);
      output(result, cmd);
    }));

  scores
    .command('apply')
    .description('Apply a score config')
    .requiredOption('--config <name>', 'Score config name or ID')
    .requiredOption('--trace-id <id>', 'Trace ID')
    .requiredOption('--value <n>', 'Score value', parseFloat)
    .option('--observation-id <id>', 'Observation ID')
    .option('--comment <text>', 'Comment')
    .action(actionHandler(async (opts: Record<string, unknown>, cmd: Command) => {
      const result = await callModule(
        'langfuse',
        'applyScoreConfig',
        opts.config,
        'trace',
        opts.traceId,
        opts.value,
        opts.observationId,
        opts.comment,
      );
      output(result, cmd);
    }));

  scores
    .command('list')
    .description('List scores through Scores API v3')
    .option('--trace-id <id>', 'Filter by trace ID')
    .option('--observation-id <id>', 'Filter by observation ID (requires trace ID)')
    .option('--session-id <id>', 'Filter by session ID')
    .option('--name <name>', 'Filter by name')
    .option('--from <timestamp>', 'Inclusive score timestamp')
    .option('--to <timestamp>', 'Exclusive score timestamp')
    .option('--cursor <cursor>', 'Cursor from a prior response')
    .option('--limit <n>', 'Results per request (max 100)', parseInt)
    .action(actionHandler(async (opts: Record<string, unknown>, cmd: Command) => {
      const result = await callModule('langfuse', 'listScores', {
        ...opts,
        fromTimestamp: opts.from,
        toTimestamp: opts.to,
      });
      output(result, cmd);
    }));

  // ── score-configs ────────────────────────────────────────────────────
  const scc = fuse.command('score-configs').alias('scc').description('Score config management');

  scc
    .command('list')
    .description('List score configs')
    .option('--page <n>', 'Page number', parseInt)
    .option('--limit <n>', 'Results per page', parseInt)
    .action(actionHandler(async (opts: Record<string, unknown>, cmd: Command) => {
      const result = await callModule('langfuse', 'listScoreConfigs', opts);
      output(result, cmd);
    }));

  scc
    .command('get')
    .description('Get a score config')
    .argument('<name>', 'Config name')
    .action(actionHandler(async (name: string, opts: Record<string, unknown>, cmd: Command) => {
      const result = await callModule('langfuse', 'getScoreConfig', name);
      output(result, cmd);
    }));

  scc
    .command('create')
    .description('Create a score config')
    .requiredOption('--name <name>', 'Config name')
    .requiredOption('--data-type <type>', 'NUMERIC | CATEGORICAL | BOOLEAN')
    .option('--description <text>', 'Description')
    .option('--min <n>', 'Min value (NUMERIC)', parseFloat)
    .option('--max <n>', 'Max value (NUMERIC)', parseFloat)
    .option('--categories <json>', 'Categories JSON (CATEGORICAL)')
    .action(actionHandler(async (opts: Record<string, unknown>, cmd: Command) => {
      const result = await callModule('langfuse', 'createScoreConfig', {
        name: opts.name,
        dataType: opts.dataType,
        description: opts.description,
        minValue: opts.min,
        maxValue: opts.max,
        categories: parseJsonValue(opts.categories),
      });
      output(result, cmd);
    }));

  scc
    .command('export')
    .description('Export score configs')
    .option('--output <path>', 'Output file path')
    .action(actionHandler(async (opts: Record<string, unknown>, cmd: Command) => {
      const result = await callModule('langfuse', 'exportScoreConfigs', opts.output);
      output(result, cmd);
    }));

  scc
    .command('import')
    .description('Import score configs')
    .argument('<path>', 'Config file path')
    .action(actionHandler(async (path: string, opts: Record<string, unknown>, cmd: Command) => {
      const result = await callModule('langfuse', 'importScoreConfigs', resolve(path));
      output(result, cmd);
    }));

  scc
    .command('presets')
    .description('List available presets')
    .action(actionHandler(async (opts: Record<string, unknown>, cmd: Command) => {
      const result = await callModule('langfuse', 'getBuiltInPresets');
      output(result, cmd);
    }));

  scc
    .command('apply')
    .description('Install a preset')
    .argument('<preset>', 'Preset name')
    .action(actionHandler(async (preset: string, opts: Record<string, unknown>, cmd: Command) => {
      const result = await callModule('langfuse', 'installPreset', preset);
      output(result, cmd);
    }));

  // ── traces ───────────────────────────────────────────────────────────
  const traces = fuse.command('traces').description('Trace operations');

  traces
    .command('list')
    .description('List traces reconstructed from Langfuse v4 observations')
    .option('--session-id <id>', 'Filter by session ID')
    .option('--user-id <id>', 'Filter by user ID')
    .option('--name <name>', 'Filter by trace name')
    .option('--tags <tags>', 'Comma-separated tags to filter by')
    .option('--from <timestamp>', 'Observation start time from (ISO 8601)')
    .option('--to <timestamp>', 'Observation start time to (ISO 8601)')
    .option('--cursor <cursor>', 'Cursor from a prior response')
    .option('--limit <n>', 'Items per request (default 50)', parseInt)
    .action(actionHandler(async (opts: Record<string, unknown>, cmd: Command) => {
      const filters = {
        sessionId:     opts.sessionId as string | undefined,
        userId:        opts.userId as string | undefined,
        name:          opts.name as string | undefined,
        tags:          opts.tags ? (opts.tags as string).split(',').map((t: string) => t.trim()) : undefined,
        fromTimestamp: opts.from as string | undefined,
        toTimestamp:   opts.to as string | undefined,
        cursor:        opts.cursor as string | undefined,
        limit:         opts.limit as number | undefined,
      };
      const raw = await callModule('langfuse', 'listTraces', filters) as string;
      if (globals(cmd).json) {
        console.log(raw);
      } else {
        const formatted = await callModule('langfuse', 'formatTracesMarkdown', raw);
        console.log(formatted);
      }
    }));

  traces
    .command('create')
    .description('Create a complete root observation through OpenTelemetry')
    .requiredOption('--name <name>', 'Trace and root observation name')
    .option('--trace-id <id>', 'Trace ID (UUID or 32 hexadecimal characters)')
    .option('--session-id <id>', 'Session ID')
    .option('--user-id <id>', 'User ID')
    .option('--input <json>', 'Root observation input JSON')
    .option('--output <json>', 'Root observation output JSON')
    .option('--metadata <json>', 'Metadata JSON')
    .option('--tags <tags>', 'Comma-separated tags')
    .option('--version <version>', 'Version')
    .option('--environment <environment>', 'Environment')
    .action(actionHandler(async (opts: Record<string, unknown>, cmd: Command) => {
      const result = await callModule('langfuse', 'createTrace', {
        ...opts,
        tags: opts.tags ? String(opts.tags).split(',').map((v) => v.trim()) : undefined,
      });
      output(result, cmd);
    }));

  traces
    .command('add-observation')
    .description('Export a complete immutable observation through OpenTelemetry')
    .requiredOption('--trace-id <id>', 'Trace ID')
    .requiredOption('--name <name>', 'Observation name')
    .option('--type <type>', 'Type: generation | span | event', 'event')
    .option('--parent-id <id>', 'Parent observation ID')
    .option('--input <json>', 'Input JSON')
    .option('--output <json>', 'Output JSON')
    .option('--metadata <json>', 'Metadata JSON')
    .option('--trace-name <name>', 'Propagated trace name')
    .option('--session-id <id>', 'Propagated session ID')
    .option('--user-id <id>', 'Propagated user ID')
    .option('--tags <tags>', 'Comma-separated propagated tags')
    .option('--model <model>', 'Model name for generation observations')
    .option('--prompt-name <name>', 'For a generation: the managed prompt it used (with --prompt-version)')
    .option('--prompt-version <version>', 'For a generation: the prompt version it used; links the two in Langfuse')
    .action(actionHandler(async (opts: Record<string, unknown>, cmd: Command) => {
      const result = await callModule('langfuse', 'addObservation', {
        ...opts,
        tags: opts.tags ? String(opts.tags).split(',').map((v) => v.trim()) : undefined,
      });
      output(result, cmd);
    }));

  traces
    .command('add-observations')
    .description('Add multiple observations from a file')
    .option('--trace-id <id>', 'Trace ID')
    .option('--file <path>', 'JSON file with observations')
    .action(actionHandler(async (opts: { traceId?: string; file?: string }, cmd: Command) => {
      let data: unknown = opts;
      if (opts.file) {
        const raw = readFileSync(resolve(opts.file), 'utf-8');
        data = { traceId: opts.traceId, observations: JSON.parse(raw) };
      }
      const result = await callModule('langfuse', 'addObservations', data);
      output(result, cmd);
    }));

  traces
    .command('session-view')
    .description('View traces by session')
    .argument('<sessionId>', 'Session ID')
    .action(actionHandler(async (sessionId: string, opts: Record<string, unknown>, cmd: Command) => {
      const result = await callModule('langfuse', 'sessionView', sessionId);
      output(result, cmd);
    }));

  traces
    .command('trace-view')
    .description('View a specific trace')
    .argument('<traceId>', 'Trace ID')
    .action(actionHandler(async (traceId: string, opts: Record<string, unknown>, cmd: Command) => {
      const result = await callModule('langfuse', 'traceView', traceId);
      output(result, cmd);
    }));

  traces
    .command('get-observation')
    .description('Get an observation')
    .argument('<observationId>', 'Observation ID')
    .action(actionHandler(async (observationId: string, opts: Record<string, unknown>, cmd: Command) => {
      const result = await callModule('langfuse', 'getObservation', observationId);
      output(result, cmd);
    }));

  // ── projects ─────────────────────────────────────────────────────────
  fuse
    .command('projects')
    .description('List projects')
    .action(actionHandler(async (opts: Record<string, unknown>, cmd: Command) => {
      const result = await callModule('langfuse', 'listProjects');
      output(result, cmd);
    }));

  // ── media ────────────────────────────────────────────────────────────
  const media = fuse.command('media').description('Media operations');

  media
    .command('upload')
    .description('Upload a media file')
    .argument('<file>', 'File path')
    .requiredOption('--trace-id <id>', 'Associate with trace')
    .option('--observation-id <id>', 'Associate with observation')
    .option('--field <field>', 'Attach to input, output, or metadata', 'input')
    .option('--content-type <type>', 'MIME type override')
    .action(actionHandler(async (file: string, opts: Record<string, unknown>, cmd: Command) => {
      const result = await callModule('langfuse', 'uploadAndAttachMedia', {
        filePath: resolve(file),
        traceId: opts.traceId,
        observationId: opts.observationId,
        field: opts.field,
        contentType: opts.contentType,
      });
      output(result, cmd);
    }));

  media
    .command('get')
    .description('Get media details')
    .argument('<mediaId>', 'Media ID')
    .action(actionHandler(async (mediaId: string, opts: Record<string, unknown>, cmd: Command) => {
      const result = await callModule('langfuse', 'getMedia', mediaId);
      output(result, cmd);
    }));

  // ── dataset-items ────────────────────────────────────────────────────
  const datasetItems = fuse.command('dataset-items').description('Dataset item operations');

  datasetItems
    .command('create')
    .description('Create a dataset item')
    .requiredOption('--dataset <name>', 'Dataset name')
    .requiredOption('--input <json>', 'Input JSON')
    .option('--expected <json>', 'Expected output JSON')
    .option('--metadata <json>', 'Metadata JSON')
    .option('--source-trace-id <id>', 'Source trace ID')
    .option('--source-observation-id <id>', 'Source observation ID')
    .action(actionHandler(async (opts: Record<string, unknown>, cmd: Command) => {
      const result = await callModule('langfuse', 'createDatasetItem', {
        datasetName: opts.dataset,
        input: parseJsonValue(opts.input),
        expectedOutput: parseJsonValue(opts.expected),
        metadata: parseJsonValue(opts.metadata),
        sourceTraceId: opts.sourceTraceId,
        sourceObservationId: opts.sourceObservationId,
      });
      output(result, cmd);
    }));

  registerFuseSkillCommands(fuse);
  registerFuseTopicCommands(fuse);
}

function splitList(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  return String(value).split(',').map((v) => v.trim()).filter(Boolean);
}

// ── skills ─────────────────────────────────────────────────────────────
function registerFuseSkillCommands(fuse: Command): void {
  const skills = fuse
    .command('skills')
    .description('Skill management: a folder with a root SKILL.md, published as versions with labels');

  skills
    .command('list')
    .description('List skills with their latest and production versions')
    .option('--name <name>', 'Exact skill name')
    .option('--search <text>', 'Search names and descriptions')
    .option('--tag <tag>', 'Shared skill tag')
    .option('--page <n>', 'Page number', parseInt)
    .option('--limit <n>', 'Results per page', parseInt)
    .action(actionHandler(async (opts: Record<string, unknown>, cmd: Command) => {
      const raw = await callModule('langfuse', 'listSkills', {
        name: opts.name, search: opts.search, tag: opts.tag, page: opts.page, limit: opts.limit,
      }) as string;
      if (globals(cmd).json) console.log(raw);
      else console.log(await callModule('langfuse', 'formatSkillsTable', raw));
    }));

  skills
    .command('get')
    .description('Get one version and its file manifest (production unless --label or --version)')
    .argument('<name>', 'Skill name')
    .option('--version <n>', 'Skill version', parseInt)
    .option('--label <label>', 'Skill label')
    .option('--content', 'Include each file\'s text')
    .action(actionHandler(async (name: string, opts: Record<string, unknown>, cmd: Command) => {
      const result = await callModule('langfuse', 'getSkill', name, {
        version: opts.version, label: opts.label, includeContent: opts.content === true,
      });
      output(result, cmd);
    }));

  skills
    .command('pull')
    .description('Write one version into <dir>/<name> (production unless --label or --version)')
    .argument('<name>', 'Skill name')
    .option('--version <n>', 'Skill version', parseInt)
    .option('--label <label>', 'Skill label')
    .option('--dir <dir>', 'Parent folder', '.')
    .option('-f, --force', 'Write over files already in the folder (nothing is deleted)')
    .action(actionHandler(async (name: string, opts: Record<string, unknown>, cmd: Command) => {
      const result = await callModule('langfuse', 'pullSkill', name, {
        version: opts.version, label: opts.label, dir: opts.dir, force: opts.force === true,
      });
      output(result, cmd);
    }));

  skills
    .command('push')
    .description('Publish a skill folder as a new version; an unchanged folder reuses the latest version')
    .argument('<dir>', 'Folder with a root SKILL.md')
    .option('--label <labels>', 'Comma-separated labels to give the version, e.g. staging or production')
    .option('--commit-message <text>', 'Version note')
    .option('--skip-unsupported', 'Leave out files the provider cannot store instead of refusing')
    .option('--dry-run', 'Check the folder and show what would be sent; send nothing')
    .action(actionHandler(async (dir: string, opts: Record<string, unknown>, cmd: Command) => {
      const result = await callModule('langfuse', 'pushSkill', dir, {
        labels: splitList(opts.label),
        commitMessage: opts.commitMessage,
        skipUnsupported: opts.skipUnsupported === true,
        dryRun: opts.dryRun === true,
      });
      output(result, cmd);
    }));

  skills
    .command('label')
    .description('Replace the labels of one version; each label moves off any other version')
    .argument('<name>', 'Skill name')
    .argument('<version>', 'Skill version', parseInteger)
    .requiredOption('--labels <labels>', 'Comma-separated labels the version keeps (latest is managed by the provider)')
    .action(actionHandler(async (name: string, version: number, opts: Record<string, unknown>, cmd: Command) => {
      const result = await callModule('langfuse', 'setSkillLabels', name, version, splitList(opts.labels) ?? []);
      output(result, cmd);
    }));
}

// ── topics ─────────────────────────────────────────────────────────────
function topicScopeOptions(command: Command, withFacet = true): Command {
  command
    .option('--from <timestamp>', 'Window start, trace start time (ISO 8601)')
    .option('--to <timestamp>', 'Window end, trace start time (ISO 8601)')
    .option('--map-id <id>', 'Map id (live_<id> or snapshot_<id>)')
    .option('--map-name <name>', 'Map name')
    .option('--map-kind <kind>', 'live or snapshot');
  if (withFacet) {
    command
      .option('--facet-id <id>', 'Facet id')
      .option('--facet-name <name>', 'Facet name, e.g. Issues')
      .option('--filter <json>', 'JSON array of the provider\'s filter conditions');
  }
  return command;
}

function topicScope(opts: Record<string, unknown>): Record<string, unknown> {
  return {
    from: opts.from, to: opts.to, mapId: opts.mapId, mapName: opts.mapName, mapKind: opts.mapKind,
    facetId: opts.facetId, facetName: opts.facetName, filter: opts.filter,
  };
}

function registerFuseTopicCommands(fuse: Command): void {
  const topics = fuse
    .command('topics')
    .description('Topics, read only (provider beta): maps, facets, topics, summaries and assignments of traces');

  topics
    .command('maps')
    .description('List live maps and snapshots')
    .option('--kind <kind>', 'live or snapshot')
    .option('--name <name>', 'Map name')
    .option('--status <status>', 'Snapshot status')
    .option('--page <n>', 'Page number', parseInt)
    .option('--limit <n>', 'Results per page (at most 100)', parseInt)
    .action(actionHandler(async (opts: Record<string, unknown>, cmd: Command) => {
      const result = await callModule('langfuse', 'listTopicMaps', {
        kind: opts.kind, name: opts.name, status: opts.status, page: opts.page, limit: opts.limit,
      });
      output(result, cmd);
    }));

  topics
    .command('map')
    .description('Get one map')
    .argument('<mapId>', 'live_<id> or snapshot_<id>')
    .action(actionHandler(async (mapId: string, opts: Record<string, unknown>, cmd: Command) => {
      output(await callModule('langfuse', 'getTopicMap', mapId), cmd);
    }));

  topics
    .command('facets')
    .description('List facets (only those active in a live map unless --active is given)')
    .option('--name <name>', 'Facet name')
    .option('--active <bool>', 'true: in at least one live map; false: in none')
    .option('--filter <json>', 'JSON array of the provider\'s filter conditions')
    .option('--page <n>', 'Page number', parseInt)
    .option('--limit <n>', 'Results per page (at most 100)', parseInt)
    .action(actionHandler(async (opts: Record<string, unknown>, cmd: Command) => {
      const active = opts.active === undefined ? undefined : String(opts.active).toLowerCase();
      if (active !== undefined && active !== 'true' && active !== 'false') {
        throw new Error(`--active takes true or false, not "${opts.active}".`);
      }
      const result = await callModule('langfuse', 'listTopicFacets', {
        name: opts.name,
        active: active === undefined ? undefined : active === 'true',
        filter: opts.filter,
        page: opts.page,
        limit: opts.limit,
      });
      output(result, cmd);
    }));

  topicScopeOptions(
    topics
      .command('list')
      .description('Topics of the current maps with their trace counts (live maps unless a map is named)'),
  )
    .option('--order-by <order>', 'e.g. traceCount.desc')
    .option('--page <n>', 'Page number', parseInt)
    .option('--limit <n>', 'Results per page (at most 100)', parseInt)
    .action(actionHandler(async (opts: Record<string, unknown>, cmd: Command) => {
      const raw = await callModule('langfuse', 'listTopics', {
        ...topicScope(opts), orderBy: opts.orderBy, page: opts.page, limit: opts.limit,
      }) as string;
      if (globals(cmd).json) console.log(raw);
      else console.log(await callModule('langfuse', 'formatTopicsTable', raw));
    }));

  topicScopeOptions(
    topics
      .command('get')
      .description('Get one topic by its stable id')
      .argument('<stableId>', 'Topic stable id'),
    false,
  )
    .action(actionHandler(async (stableId: string, opts: Record<string, unknown>, cmd: Command) => {
      output(await callModule('langfuse', 'getTopic', stableId, topicScope(opts)), cmd);
    }));

  topicScopeOptions(
    topics
      .command('summaries')
      .description('The current summary per trace and facet'),
  )
    .option('--topic <stableId>', 'Topic stable id')
    .option('--topic-name <name>', 'Topic name')
    .option('--trace-id <id>', 'Trace id')
    .option('--state <state>', 'complete, not_applicable, insufficient_input, empty_input, input_too_large')
    .option('--assignment-status <status>', 'assigned, outlier, awaiting_map')
    .option('--truncate', 'Cut summaries to 500 characters')
    .option('--order-by <order>', 'e.g. timestamp.desc')
    .option('--limit <n>', 'Rows per page (at most 100)', parseInt)
    .option('--cursor <cursor>', 'meta.cursor of the previous page')
    .action(actionHandler(async (opts: Record<string, unknown>, cmd: Command) => {
      const result = await callModule('langfuse', 'listTopicSummaries', {
        ...topicScope(opts),
        topicStableId: opts.topic,
        topicName: opts.topicName,
        traceId: opts.traceId,
        state: opts.state,
        assignmentStatus: opts.assignmentStatus,
        truncateSummaries: opts.truncate === true ? true : undefined,
        orderBy: opts.orderBy,
        limit: opts.limit,
        cursor: opts.cursor,
      });
      output(result, cmd);
    }));

  topicScopeOptions(
    topics
      .command('assignments')
      .description('The current topic of each trace per facet and map'),
  )
    .option('--topic <stableId>', 'Topic stable id')
    .option('--topic-name <name>', 'Topic name')
    .option('--trace-id <id>', 'Trace id')
    .option('--status <status>', 'assigned or outlier')
    .option('--order-by <order>', 'e.g. timestamp.desc')
    .option('--limit <n>', 'Rows per page (at most 100)', parseInt)
    .option('--cursor <cursor>', 'meta.cursor of the previous page')
    .action(actionHandler(async (opts: Record<string, unknown>, cmd: Command) => {
      const result = await callModule('langfuse', 'listTopicAssignments', {
        ...topicScope(opts),
        topicStableId: opts.topic,
        topicName: opts.topicName,
        traceId: opts.traceId,
        status: opts.status,
        orderBy: opts.orderBy,
        limit: opts.limit,
        cursor: opts.cursor,
      });
      output(result, cmd);
    }));
}

// ---------------------------------------------------------------------------
// Pipeline commands
// ---------------------------------------------------------------------------

function registerPipelineCommands(program: Command): void {
  const pipeline = program
    .command('pipeline')
    .description('Pipeline template operations');

  pipeline
    .command('list')
    .description('List pipeline templates')
    .option('--path <dir>', 'Templates directory')
    .option('--json', 'JSON output')
    .action(actionHandler(async (opts: { path?: string; json?: boolean }, cmd: Command) => {
      const result = await callModule('pipeline', 'listTemplates', opts);
      output(result, cmd);
    }));

  pipeline
    .command('show')
    .description('Show a pipeline template')
    .argument('<name>', 'Template name')
    .option('--preview', 'Preview rendered template')
    .action(actionHandler(async (name: string, opts: { preview?: boolean }, cmd: Command) => {
      const result = await callModule('pipeline', 'showTemplate', name, opts);
      output(result, cmd);
    }));

  pipeline
    .command('create')
    .description('Create a run from template')
    .argument('<name>', 'Template name')
    .option(
      '--var <pair>',
      'Template variable (KEY=value), repeatable',
      (val: string, list: string[]) => { list.push(val); return list; },
      [] as string[],
    )
    .option('--trace-id <id>', 'Trace ID')
    .option('--session-id <id>', 'Session ID')
    .option('--dry-run', 'Preview without executing')
    .action(actionHandler(async (name: string, opts: { var: string[]; traceId?: string; sessionId?: string; dryRun?: boolean }, cmd: Command) => {
      const vars: Record<string, string> = {};
      for (const pair of opts.var) {
        const eq = pair.indexOf('=');
        if (eq === -1) { console.error(formatError(`Invalid --var format: ${pair} (expected KEY=value)`)); process.exit(1); }
        vars[pair.slice(0, eq)] = pair.slice(eq + 1);
      }
      const result = await callModule('pipeline', 'createFromTemplate', name, {
        variables: vars,
        traceId: opts.traceId,
        sessionId: opts.sessionId,
        dryRun: opts.dryRun,
      });
      output(result, cmd);
    }));

  pipeline
    .command('init')
    .description('Create a new pipeline template')
    .argument('<name>', 'Template name')
    .action(actionHandler(async (name: string, opts: Record<string, unknown>, cmd: Command) => {
      const result = await callModule('pipeline', 'initTemplate', name);
      output(result, cmd);
    }));
}

// ---------------------------------------------------------------------------
// Environment commands
// ---------------------------------------------------------------------------

function registerEnvCommands(program: Command): void {
  const env = program
    .command('env')
    .description('Environment variable management');

  env
    .command('init')
    .description('Initialize environment file')
    .action(actionHandler(async () => {
      const mgr = createEnvironment();
      mgr.init();
      console.log(formatSuccess(`Initialized ${mgr.getFilePath()}`));
    }));

  env
    .command('list')
    .description('List environment variables')
    .action(actionHandler(async (opts: Record<string, unknown>, cmd: Command) => {
      const mgr = findEnvironment();
      const vars = mgr.list();
      if (globals(cmd).json) {
        console.log(formatJson(vars));
      } else {
        const entries = Object.entries(vars);
        if (entries.length === 0) {
          console.log('(no variables set)');
        } else {
          console.log(formatTable(
            ['Key', 'Value'],
            entries.map(([k, v]) => [k, truncate(v, 60)]),
          ));
        }
      }
    }));

  env
    .command('source')
    .description('Load env vars into process')
    .action(actionHandler(async () => {
      const mgr = findEnvironment();
      mgr.source();
      console.log(formatSuccess('Environment loaded'));
    }));

  env
    .command('set')
    .description('Set an environment variable')
    .argument('<key>', 'Variable name')
    .argument('<value>', 'Variable value')
    .action(actionHandler(async (key: string, value: string) => {
      const mgr = findEnvironment();
      mgr.set(key, value);
      console.log(formatSuccess(`Set ${key}`));
    }));

  env
    .command('get')
    .description('Get an environment variable')
    .argument('<key>', 'Variable name')
    .action(actionHandler(async (key: string, opts: Record<string, unknown>, cmd: Command) => {
      const mgr = findEnvironment();
      const value = mgr.get(key);
      if (value === undefined) {
        console.error(formatError(`Variable not set: ${key}`));
        process.exit(1);
      }
      output(value, cmd);
    }));

  env
    .command('unset')
    .description('Remove an environment variable')
    .argument('<key>', 'Variable name')
    .action(actionHandler(async (key: string) => {
      const mgr = findEnvironment();
      mgr.unset(key);
      console.log(formatSuccess(`Unset ${key}`));
    }));

  env
    .command('clear')
    .description('Remove environment file')
    .action(actionHandler(async () => {
      const mgr = findEnvironment();
      mgr.clear();
      console.log(formatSuccess('Environment cleared'));
    }));

  env
    .command('save')
    .description('Save current context')
    .action(actionHandler(async () => {
      const mgr = findEnvironment();
      mgr.save();
      console.log(formatSuccess(`Saved to ${mgr.getFilePath()}`));
    }));
}

// ---------------------------------------------------------------------------
// GitHub commands
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Skill commands
// ---------------------------------------------------------------------------

function registerSkillCommands(program: Command): void {
  const skill = program
    .command('skill')
    .description('The packaged coaiajs agent skill: show, install, or check it');

  skill
    .command('show')
    .description('Print the packaged SKILL.md, with its tool map rendered from this build')
    .action(actionHandler(async () => {
      const { showSkill } = await import('./skill.js');
      showSkill();
    }));

  skill
    .command('install')
    .description('Write the skill to ./.agents/skills/coaiajs')
    .option('-g, --global', 'Install into ~/.agents/skills/coaiajs instead')
    .option('-y, --yes', 'Also create the matching .claude/skills/coaiajs symlink')
    .option('-f, --force', 'Replace an existing install or symlink')
    .action(actionHandler(async (opts: Record<string, unknown>) => {
      const { installSkill } = await import('./skill.js');
      await installSkill({
        global: opts['global'] === true,
        force: opts['force'] === true,
        yes: opts['yes'] === true,
      });
    }));

  skill
    .command('check')
    .description('Report whether an installed skill matches this version of the package')
    .option('-g, --global', 'Check ~/.agents/skills/coaiajs instead')
    .action(actionHandler(async (opts: Record<string, unknown>, cmd: Command) => {
      const { checkSkill, formatSkillCheck } = await import('./skill.js');
      const result = checkSkill({ global: opts['global'] === true });
      if (globals(cmd).json) {
        output(result, cmd);
      } else {
        console.log(formatSkillCheck(result));
      }
      // A stale or missing skill is a real finding, not a normal success.
      if (result.status !== 'current') process.exitCode = 1;
    }));
}

function registerGhCommands(program: Command): void {
  const gh = program
    .command('gh')
    .description('GitHub operations');

  const issues = gh.command('issues').description('Issue operations');

  issues
    .command('list')
    .description('List issues')
    .requiredOption('--owner <owner>', 'Repository owner')
    .requiredOption('--repo <repo>', 'Repository name')
    .option('--state <state>', 'Filter: open | closed | all', 'open')
    .option('--labels <labels>', 'Comma-separated labels')
    .option('--per-page <n>', 'Results per page', parseInt)
    .action(actionHandler(async (opts: { owner: string; repo: string; state?: string; labels?: string; perPage?: number }, cmd: Command) => {
      const result = await listIssues(opts.owner, opts.repo, {
        state: opts.state as 'open' | 'closed' | 'all' | undefined,
        labels: opts.labels,
        per_page: opts.perPage,
      });
      if (globals(cmd).json) {
        console.log(formatJson(result));
      } else {
        console.log(formatTable(
          ['#', 'State', 'Title', 'Labels', 'Updated'],
          result.map(i => [
            String(i.number),
            i.state,
            truncate(i.title, 50),
            i.labels.map(l => l.name).join(', '),
            formatDate(i.updated_at),
          ]),
        ));
      }
    }));

  issues
    .command('get')
    .description('Get an issue (owner/repo#123 or number with --owner/--repo)')
    .argument('<spec>', 'Issue spec: owner/repo#123 or issue number')
    .option('--owner <owner>', 'Repository owner')
    .option('--repo <repo>', 'Repository name')
    .action(actionHandler(async (spec: string, opts: { owner?: string; repo?: string }, cmd: Command) => {
      let owner = opts.owner;
      let repo = opts.repo;
      let num: number;

      const match = spec.match(/^([^/]+)\/([^#]+)#(\d+)$/);
      if (match) {
        owner = match[1];
        repo = match[2];
        num = parseInt(match[3]!, 10);
      } else {
        num = parseInt(spec, 10);
        if (isNaN(num) || !owner || !repo) {
          console.error(formatError('Provide owner/repo#number or a number with --owner and --repo'));
          process.exit(1);
        }
      }

      const issue = await getIssue(owner!, repo!, num);
      if (globals(cmd).json) {
        console.log(formatJson(issue));
      } else {
        console.log([
          `${chalk.bold(`#${issue.number}`)} ${issue.title}`,
          `State: ${issue.state}  Author: ${issue.user?.login ?? '?'}`,
          `Labels: ${issue.labels.map(l => l.name).join(', ') || '(none)'}`,
          `URL: ${issue.html_url}`,
          '',
          issue.body ?? '(no body)',
        ].join('\n'));
      }
    }));
}

// ---------------------------------------------------------------------------
// Narrative commands
// ---------------------------------------------------------------------------

function registerNarrativeCommands(program: Command): void {
  const narr = program
    .command('narrative')
    .alias('n')
    .description('Structural tension narrative operations');

  narr
    .command('list')
    .alias('ls')
    .description('List active charts')
    .action(actionHandler(async (opts: Record<string, unknown>, cmd: Command) => {
      const result = await callModule('narrative', 'listCharts', globals(cmd));
      output(result, cmd);
    }));

  narr
    .command('view')
    .alias('v')
    .description('View chart details')
    .argument('<chartId>', 'Chart ID')
    .action(actionHandler(async (chartId: string, opts: Record<string, unknown>, cmd: Command) => {
      const result = await callModule('narrative', 'viewChart', chartId, globals(cmd));
      output(result, cmd);
    }));

  narr
    .command('current')
    .alias('cur')
    .description('Show or set the current chart')
    .argument('[chartId]', 'Chart ID to set as current')
    .action(actionHandler(async (chartId: string | undefined, opts: Record<string, unknown>, cmd: Command) => {
      if (chartId) {
        await callModule('narrative', 'setCurrentChart', chartId);
        console.log(formatSuccess(`Current chart set to ${chartId}`));
      } else {
        const result = await callModule('narrative', 'getCurrentChart');
        output(result, cmd);
      }
    }));

  narr
    .command('update')
    .alias('up')
    .description('Update a chart')
    .argument('<chartId>', 'Chart ID')
    .option('--desired-outcome <text>', 'New desired outcome')
    .option('--current-reality <text>', 'New current reality observation')
    .action(actionHandler(async (chartId: string, opts: { desiredOutcome?: string; currentReality?: string }, cmd: Command) => {
      const result = await callModule('narrative', 'updateChart', chartId, { ...opts, memoryPath: globals(cmd).memoryPath });
      output(result, cmd);
    }));

  narr
    .command('add-action')
    .alias('aa')
    .description('Add an action step to a chart')
    .argument('<chartId>', 'Chart ID')
    .option('--title <text>', 'Action step title')
    .option('--current-reality <text>', 'Current reality for this step')
    .option('--due <date>', 'Due date (ISO)')
    .action(actionHandler(async (chartId: string, opts: { title?: string; currentReality?: string; due?: string }, cmd: Command) => {
      const result = await callModule('narrative', 'addAction', chartId, { ...opts, memoryPath: globals(cmd).memoryPath });
      output(result, cmd);
    }));

  narr
    .command('add-obs')
    .alias('ao')
    .description('Add an observation to a chart')
    .argument('<chartId>', 'Chart ID')
    .argument('[text...]', 'Observation text')
    .action(actionHandler(async (chartId: string, text: string[], opts: Record<string, unknown>, cmd: Command) => {
      const observation = text.join(' ');
      if (!observation) {
        console.error(formatError('Observation text required'));
        process.exit(1);
      }
      const result = await callModule('narrative', 'addObservation', chartId, observation, globals(cmd));
      output(result, cmd);
    }));

  narr
    .command('complete')
    .alias('done')
    .description('Mark an action step complete (a delayed step has its delay ended as resolved)')
    .argument('<actionName>', 'Action step name')
    .option('--by <who>', 'Who completed it; recorded as who ended its delay, when it had one')
    .action(actionHandler(async (actionName: string, opts: { by?: string }, cmd: Command) => {
      const result = await callModule('narrative', 'completeAction', actionName, {
        ...globals(cmd),
        completedBy: opts.by,
      });
      if (typeof result === 'string') console.log(formatSuccess(result));
      else output(result, cmd);
    }));

  narr
    .command('export')
    .alias('exp')
    .description('Export a chart to markdown')
    .argument('<chartId>', 'Chart ID')
    .option('--output <path>', 'Output file path')
    .action(actionHandler(async (chartId: string, opts: { output?: string }, cmd: Command) => {
      const result = await callModule('narrative', 'exportChart', chartId, globals(cmd)) as string;
      if (opts.output) {
        writeFileSync(resolve(opts.output), result);
        console.log(formatSuccess(`Exported to ${opts.output}`));
      } else {
        console.log(result);
      }
    }));

  narr
    .command('export-all')
    .description('Export all charts to markdown')
    .option('--output <dir>', 'Output directory')
    .action(actionHandler(async (opts: { output?: string }, cmd: Command) => {
      const result = await callModule('narrative', 'exportAllCharts', { ...opts, memoryPath: globals(cmd).memoryPath });
      output(result, cmd);
    }));

  narr
    .command('stats')
    .alias('st')
    .description('Show chart statistics')
    .action(actionHandler(async (opts: Record<string, unknown>, cmd: Command) => {
      const result = await callModule('narrative', 'getStats', globals(cmd));
      output(result, cmd);
    }));

  narr
    .command('progress')
    .alias('pg')
    .description('Progress report for a chart')
    .argument('<chartId>', 'Chart ID')
    .action(actionHandler(async (chartId: string, opts: Record<string, unknown>, cmd: Command) => {
      const result = await callModule('narrative', 'getProgress', chartId, globals(cmd)) as {
        completed: number; total: number; chartId: string;
      } | unknown;
      if (globals(cmd).json) {
        console.log(formatJson(result));
      } else if (
        result &&
        typeof result === 'object' &&
        'completed' in result &&
        'total' in result
      ) {
        const r = result as { completed: number; total: number; chartId: string };
        console.log(`${chalk.bold(r.chartId)}  ${formatProgress(r.completed, r.total)}`);
      } else {
        output(result, cmd);
      }
    }));

  narr
    .command('mmot')
    .description('Run MMOT evaluation on a chart')
    .argument('<chartId>', 'Chart ID')
    .option('--assessment <text>', 'Assessment text')
    .option('--direction <dir>', 'Direction: South | East | West | North')
    .action(actionHandler(async (chartId: string, opts: { assessment?: string; direction?: string }, cmd: Command) => {
      const result = await callModule('narrative', 'performMmot', chartId, { ...opts, memoryPath: globals(cmd).memoryPath });
      output(result, cmd);
    }));

  narr
    .command('set-date')
    .alias('sd')
    .description('Set due date on a chart (moves the chart and its desired outcome together)')
    .argument('<chartId>', 'Chart ID')
    .argument('<date>', 'Due date (ISO)')
    .option('-r, --redistribute', 'Also redistribute open action steps between now and the new date')
    .action(actionHandler(async (chartId: string, date: string, opts: Record<string, unknown>, cmd: Command) => {
      const result = await callModule('narrative', 'setDueDate', chartId, date, {
        ...globals(cmd),
        redistribute: opts['redistribute'] === true,
      });
      if (typeof result === 'string') console.log(formatSuccess(result));
      else output(result, cmd);
    }));

  // ── delayed resolution ──────────────────────────────────────────────
  // A due date says when; a delay says the wait was chosen, until when, why, and
  // which agent session to rehydrate when it comes due.
  const collect = (value: string, previous: string[] = []) => [...previous, value];

  narr
    .command('delay')
    .description("Record that resolving an action step is strategically delayed (its due date becomes --resolve-by)")
    .argument('<actionStepName>', 'Step: chart_123_action_1, or chart_456_desired_outcome for a telescoped step')
    .requiredOption('--resolve-by <date>', 'When resolution is wanted (ISO date, in the future)')
    .requiredOption('--reason <text>', 'Why delaying serves the work now')
    .requiredOption('--chosen-by <who>', 'The person or seat that chose the delay')
    .option('--primary-choice <text>', "What the delay serves (default: the chart's desired outcome)")
    .option('--wake-on <cue>', 'An event cue that should bring the step back (repeatable)', collect)
    .option('--session-id <id>', 'Agent session to rehydrate when the delay ends')
    .option('--agent <name>', 'Agent of that session (default: claude)')
    .option('--host <host>', 'Host the session ran on')
    .option('--cwd <dir>', 'Working directory of the session')
    .option('--tmux <target>', 'tmux session or pane')
    .option('--resume-command <cmd>', 'Command that resumes the session')
    .option('--inventory-record <path>', "Path of the session's record in the session inventory")
    .option('--trace <addr>', "The session's LLMOps trace, e.g. miadi-tracing:ceremony/session/<id> (must begin with miadi-)")
    .option('--rehydrate-with <addr>', 'The pinned prompt version that rehydrates the session, e.g. miadi-tracing:ceremony/prompt/miadiRun-<name>@<N> (must begin with miadi-)')
    .option('--follow-up-prompt <address>', 'The follow-up prompt composed now, taken up at the date, e.g. miadi-prompt:ceremony/<name>@<v> (must begin with miadi-)')
    .option('--follow-up-text <text>', "The follow-up prompt's text as composed (needs --follow-up-prompt)")
    .option('--follow-up-by <who>', 'Who composed the follow-up prompt (needs --follow-up-prompt)')
    .action(actionHandler(async (actionStepName: string, opts: Record<string, string | string[] | undefined>, cmd: Command) => {
      const session = {
        sessionId: opts['sessionId'] as string | undefined,
        agent: opts['agent'] as string | undefined,
        host: opts['host'] as string | undefined,
        cwd: opts['cwd'] as string | undefined,
        tmux: opts['tmux'] as string | undefined,
        resumeCommand: opts['resumeCommand'] as string | undefined,
        inventoryRecord: opts['inventoryRecord'] as string | undefined,
        trace: opts['trace'] as string | undefined,
        rehydrateWith: opts['rehydrateWith'] as string | undefined,
      };
      const result = await callModule('narrative', 'delayAction', actionStepName, {
        ...globals(cmd),
        resolveBy: opts['resolveBy'],
        reason: opts['reason'],
        chosenBy: opts['chosenBy'],
        primaryChoice: opts['primaryChoice'],
        wakeOn: opts['wakeOn'],
        session: Object.values(session).some(Boolean) ? session : undefined,
        followUpPrompt: [opts['followUpPrompt'], opts['followUpText'], opts['followUpBy']].some(v => v !== undefined)
          ? {
              address: opts['followUpPrompt'] as string | undefined,
              text: opts['followUpText'] as string | undefined,
              composedBy: opts['followUpBy'] as string | undefined,
            }
          : undefined,
      });
      if (globals(cmd).json) output(result, cmd);
      else console.log(await callModule('narrative', 'formatDelayChosen', result));
    }));

  narr
    .command('delayed')
    .description('List delayed action steps, soonest first, with days remaining and which are owed')
    .option('--within <days>', 'Only delays resolving within this many days (owed ones included)', parseFloat)
    .option('--all', 'Also list steps whose latest delay has ended')
    .action(actionHandler(async (opts: { within?: number; all?: boolean }, cmd: Command) => {
      const result = await callModule('narrative', 'listDelayedActions', {
        ...globals(cmd),
        dueWithinDays: opts.within,
        includeEnded: opts.all === true,
      });
      if (globals(cmd).json) output(result, cmd);
      else console.log(await callModule('narrative', 'formatDelayedResolutionList', result));
    }));

  narr
    .command('end-delay')
    .description("End a step's delay: rehydrate its follow-up prompt, potentially with its agent session, or release the step")
    .argument('<actionStepName>', 'The delayed step')
    .requiredOption('--by <who>', 'The person or seat ending the delay')
    .requiredOption('--outcome <outcome>', 'rehydrated | released')
    .option('--note <text>', 'How the delay ended')
    .action(actionHandler(async (actionStepName: string, opts: { by: string; outcome: string; note?: string }, cmd: Command) => {
      const result = await callModule('narrative', 'endActionDelay', actionStepName, {
        ...globals(cmd),
        endedBy: opts.by,
        outcome: opts.outcome,
        endNote: opts.note,
      });
      if (globals(cmd).json) output(result, cmd);
      else console.log(await callModule('narrative', 'formatDelayEnded', result));
    }));

  narr
    .command('link-issue')
    .description("Record the GitHub issue a chart was written from (owner/repo#number)")
    .argument('<chartId>', 'Chart ID')
    .argument('<githubIssue>', "GitHub issue as 'owner/repo#number'")
    .action(actionHandler(async (chartId: string, githubIssue: string, _opts: Record<string, unknown>, cmd: Command) => {
      const result = await callModule('narrative', 'linkGithubIssue', chartId, githubIssue, globals(cmd));
      output(result, cmd);
    }));
}

// ---------------------------------------------------------------------------
// PDE commands
// ---------------------------------------------------------------------------

function registerPdeCommands(program: Command): void {
  const pde = program
    .command('pde')
    .description('Prompt Decomposition Engine');

  pde
    .command('import')
    .description('Import a PDE decomposition into narrative')
    .argument('<pdeId>', 'Decomposition ID')
    .action(actionHandler(async (pdeId: string, opts: Record<string, unknown>, cmd: Command) => {
      const result = await callModule('pde', 'importDecomposition', pdeId);
      output(result, cmd);
    }));

  pde
    .command('list')
    .description('List decompositions')
    .action(actionHandler(async (opts: Record<string, unknown>, cmd: Command) => {
      const result = await callModule('pde', 'listDecompositions');
      output(result, cmd);
    }));

  pde
    .command('sessions')
    .description('List PDE sessions')
    .action(actionHandler(async (opts: Record<string, unknown>, cmd: Command) => {
      const result = await callModule('pde', 'listSessions');
      output(result, cmd);
    }));

  pde
    .command('show')
    .description('Show session details')
    .argument('<sessionId>', 'Session ID')
    .action(actionHandler(async (sessionId: string, opts: Record<string, unknown>, cmd: Command) => {
      const result = await callModule('pde', 'showSession', sessionId);
      output(result, cmd);
    }));
}

// ---------------------------------------------------------------------------
// Planning commands
// ---------------------------------------------------------------------------

function registerPlanCommands(program: Command): void {
  const plan = program
    .command('plan')
    .description('Structural tension plan operations');

  plan
    .command('parse')
    .description('Parse a plan file structurally')
    .argument('<planPath>', 'Path to plan file')
    .action(actionHandler(async (planPath: string, opts: Record<string, unknown>, cmd: Command) => {
      const result = await callModule('planning', 'parsePlan', resolve(planPath));
      output(result, cmd);
    }));

  plan
    .command('convert')
    .description('Convert a plan to a structural tension chart')
    .argument('<planPath>', 'Path to plan file')
    .action(actionHandler(async (planPath: string, opts: Record<string, unknown>, cmd: Command) => {
      const result = await callModule('planning', 'convertToChart', resolve(planPath));
      output(result, cmd);
    }));

  plan
    .command('sync-to-chart')
    .description('Sync a plan file into charts')
    .argument('<planPath>', 'Path to plan file')
    .argument('<chartsPath>', 'Path to charts JSONL')
    .action(actionHandler(async (planPath: string, chartsPath: string, opts: Record<string, unknown>, cmd: Command) => {
      const result = await callModule('planning', 'syncToChart', resolve(planPath), resolve(chartsPath));
      output(result, cmd);
    }));

  plan
    .command('sync-to-plan')
    .description('Sync chart data back to a plan file')
    .argument('<chartsPath>', 'Path to charts JSONL')
    .argument('<planPath>', 'Path to plan file')
    .action(actionHandler(async (chartsPath: string, planPath: string, opts: Record<string, unknown>, cmd: Command) => {
      const result = await callModule('planning', 'syncToPlan', resolve(chartsPath), resolve(planPath));
      output(result, cmd);
    }));
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

/**
 * The command a line of user arguments reaches: subcommand names are followed from the
 * root, options (and the values they take) are stepped over, and the walk stops at the
 * first operand that names no subcommand.
 */
function commandReached(program: Command, args: readonly string[]): Command {
  let cmd = program;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') break;
    if (arg.startsWith('-')) {
      const flag = arg.split('=')[0];
      let option: Option | undefined;
      for (let c: Command | null = cmd; c && !option; c = c.parent) {
        option = c.options.find(o => o.long === flag || o.short === flag);
      }
      if (option && (option.required || option.optional) && !arg.includes('=')) i++;
      continue;
    }
    const sub = cmd.commands.find(c => c.name() === arg || c.aliases().includes(arg));
    if (!sub) break;
    cmd = sub;
  }
  return cmd;
}

/**
 * Assemble the full command tree without running it.
 *
 * Exported so the packaged skill can render its CLI map from the real program rather
 * than from a hand-written table. A table drifts the moment a command is added; this
 * cannot.
 */
export function buildProgram(): Command {
  const program = new Command();

  program
    .name('coaia')
    .version(getPackageVersion(), '-V, --version')
    .description('CoAIA unified CLI — structural tension, narrative, and DevOps tooling')
    .option('--env <path>', 'Load environment file')
    .option('-M, --memory-path <path>', 'JSONL memory file path')
    .option('--no-color', 'Disable colors')
    .option('--json', 'JSON output', false);

  program.hook('preAction', (_thisCmd, actionCmd) => {
    const opts = actionCmd.optsWithGlobals();
    if (opts.color === false) {
      setColorEnabled(false);
    }
    if (opts.env) {
      loadConfig(opts.env as string);
    }
  });

  registerRootCommands(program);
  registerFuseCommands(program);
  registerPipelineCommands(program);
  registerEnvCommands(program);
  registerGhCommands(program);
  registerSkillCommands(program);
  registerNarrativeCommands(program);
  registerPdeCommands(program);
  registerPlanCommands(program);

  program.hook('postAction', async () => {
    try { await redisDisconnect(); } catch { /* client may not have been initialized */ }
  });

  // A subcommand's own --version (`fuse prompts get --version <n>`, `fuse traces create
  // --version <v>`) takes precedence over the root's. Commander reads root options
  // anywhere on the line, so the root printed the package version and exited instead.
  const rootVersion = program.options.find(o => o.long === '--version');
  const parseAsync = program.parseAsync.bind(program);
  program.parseAsync = ((argv?: readonly string[], parseOptions?: ParseOptions) => {
    const userArgs = parseOptions?.from === 'user' ? argv ?? [] : (argv ?? process.argv).slice(2);
    const reached = commandReached(program, userArgs);
    if (rootVersion && reached !== program && reached.options.some(o => o.long === '--version')) {
      const options = program.options as Option[];
      options.splice(options.indexOf(rootVersion), 1);
    }
    return parseAsync(argv, parseOptions);
  }) as typeof program.parseAsync;

  return program;
}

async function main(): Promise<void> {
  await buildProgram().parseAsync(process.argv);
}

// Only drive the CLI when this file IS the process entry point. Importing it — which
// `src/skill.ts` does, to read the command tree — must not parse argv or run a command.
const invokedDirectly = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();

if (invokedDirectly) main().catch((err: unknown) => {
  console.error(formatError(err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
