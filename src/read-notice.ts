import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type {} from '@deepseek-ai/dsh-fs';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import type { ContextFormed } from '@deepseek-ai/dsh-llm';
import type {} from '@deepseek-ai/dsh-system-prompt';
import type {} from '@deepseek-ai/dsh-tools';
import type {} from '@deepseek-ai/dsh-working-directory';
import type { NonUtf8EncodingRecord } from './encoding/index.js';
import type { EncodingAdaptiveLocalFileSystem } from './fs/index.js';

const ENCODING_PROMPT_TOOLS = [
  'read',
  'write',
  'edit',
  'apply_patch',
  'str_replace_editor',
  'grep',
] as const;

const ENCODING_PROMPT_SECTION_TEXT =
  "Beyond their base UTF-8 tool schemas, `read`, `write`, `edit`, `apply_patch`, `str_replace_editor`, and `grep` transparently support UTF-8 (with or without BOM) and 16 non-UTF-8 encodings (`utf16le`, `utf16be`, `gbk`, `gb18030`, `big5`, `shift_jis`, `euc-kr`, `windows-1250` through `windows-1257`, and `iso-8859-1`). Use them directly on these files; pass ordinary Unicode text to both partial edits and full-file `write`. Writes and edits automatically re-encode to the file's original encoding, preserve BOM and line endings, and verify a strict lossless round-trip before saving (unmappable characters fail without modifying the file). Reading a non-UTF-8 file attaches an encoding notice with its encoding, BOM, and line endings; `grep` automatically searches both UTF-8 and supported non-UTF-8 files.";

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'fs-encoding-adaptive': {
      readonly kind: 'fs-encoding-adaptive';
    } & ContextFormed;
  }
}

/**
 * Formats the post-read encoding notice injected for non-UTF-8 files.
 */
export function formatEncodingNotice(filePath: string, rec: NonUtf8EncodingRecord): string {
  const bomStatus = rec.hasBom ? 'present' : 'none';
  const eolLabel = rec.eol.toUpperCase();
  const confidence = rec.confident ? 'high confidence' : 'low confidence';
  let notice: string;

  switch (rec.source) {
    case 'override':
      notice = `File "${filePath}" is handled as ${rec.encoding} via configured rule (BOM: ${bomStatus}, EOL: ${eolLabel}).`;
      break;
    case 'callback':
      notice = `File "${filePath}" is handled as ${rec.encoding} via resolver callback (BOM: ${bomStatus}, EOL: ${eolLabel}).`;
      break;
    case 'explicit':
      notice = `File "${filePath}" uses ${rec.encoding} via explicit encoding (BOM: ${bomStatus}, EOL: ${eolLabel}).`;
      break;
    case 'bom':
      notice = `File "${filePath}" was decoded from ${rec.encoding} (BOM: ${bomStatus}, EOL: ${eolLabel}, ${confidence}).`;
      break;
    case 'chardet':
      notice = `File "${filePath}" was decoded from ${rec.encoding} (BOM: ${bomStatus}, EOL: ${eolLabel}, auto-detected, ${confidence}).`;
      break;
  }

  if (!rec.confident) {
    notice += ` Low confidence: mutations are refused until an encodings override is configured for "${filePath}".`;
  }
  if (rec.eol === 'mixed') {
    notice +=
      ' Mixed line endings: targeted edits are refused; full-file writes use the written line endings.';
  }

  return notice;
}

const MAX_TRACKED_AGENTS = 256;
const MAX_TRACKED_FILES_PER_AGENT = 1000;

/**
 * Identity of the notice-relevant encoding state. `version` is excluded so
 * ordinary content edits and paged reads of the same file stay quiet.
 */
function encodingFingerprint(rec: NonUtf8EncodingRecord): string {
  return `${rec.encoding}|${rec.hasBom}|${rec.eol}|${rec.confident}|${rec.source}`;
}

/** Reads a recorded fingerprint and refreshes recency at both agent and file levels. */
function recalledFingerprint(
  seenByAgent: Map<string, Map<string, string>>,
  agentId: string,
  targetKey: string,
): string | undefined {
  const seenFiles = seenByAgent.get(agentId);
  const fingerprint = seenFiles?.get(targetKey);
  if (seenFiles === undefined || fingerprint === undefined) {
    return undefined;
  }
  seenByAgent.delete(agentId);
  seenByAgent.set(agentId, seenFiles);
  seenFiles.delete(targetKey);
  seenFiles.set(targetKey, fingerprint);
  return fingerprint;
}

/** Records a fingerprint, evicting the oldest agent or file beyond the bounds. */
function rememberFingerprint(
  seenByAgent: Map<string, Map<string, string>>,
  agentId: string,
  targetKey: string,
  fingerprint: string,
): void {
  let seenFiles = seenByAgent.get(agentId);
  if (seenFiles !== undefined) {
    seenByAgent.delete(agentId);
  } else {
    seenFiles = new Map();
    while (seenByAgent.size >= MAX_TRACKED_AGENTS) {
      const oldestAgent = seenByAgent.keys().next().value;
      if (oldestAgent === undefined) {
        break;
      }
      seenByAgent.delete(oldestAgent);
    }
  }
  seenByAgent.set(agentId, seenFiles);

  if (seenFiles.has(targetKey)) {
    seenFiles.delete(targetKey);
  } else if (seenFiles.size >= MAX_TRACKED_FILES_PER_AGENT) {
    const oldestFile = seenFiles.keys().next().value;
    if (oldestFile !== undefined) {
      seenFiles.delete(oldestFile);
    }
  }
  seenFiles.set(targetKey, fingerprint);
}

async function resolveReadTarget(ctx: Context, filePath: string, agent: Agent | undefined) {
  const fsService = ctx.get('fs');
  if (!fsService) {
    return undefined;
  }

  let cwd: string | undefined;
  const wd = ctx.get('workingDirectory');
  if (agent !== undefined && wd) {
    cwd = await wd.ensure(agent).catch(() => undefined);
  }

  return await fsService.resolve(filePath, cwd !== undefined ? { cwd } : undefined);
}

function extractReadPath(toolName: string, args: unknown): string | undefined {
  const parsed = args as
    | { file_path?: unknown; filePath?: unknown; command?: unknown; path?: unknown }
    | undefined;
  if (toolName === 'read') {
    if (typeof parsed?.file_path === 'string') {
      return parsed.file_path;
    }
    if (typeof parsed?.filePath === 'string') {
      return parsed.filePath;
    }
    return undefined;
  }
  if (
    toolName === 'str_replace_editor' &&
    parsed?.command === 'view' &&
    typeof parsed.path === 'string'
  ) {
    return parsed.path;
  }
  return undefined;
}

/**
 * Attaches an encoding notice context message after successful `read` or
 * `str_replace_editor` (`view`) calls on non-UTF-8 files.
 */
export function registerReadEncodingNotice(
  ctx: Context,
  getActiveFs: () => EncodingAdaptiveLocalFileSystem | undefined,
): void {
  const seenByAgent = new Map<string, Map<string, string>>();
  const forgetAgent = (agentId: string): void => {
    seenByAgent.delete(agentId);
  };

  // A fresh, resumed, cleared, or compacted Agent starts without notice state.
  ctx.on('agent/created', ({ agent }) => {
    forgetAgent(agent.id);
    return undefined;
  });
  ctx.on('agent/disposed', ({ agent }) => {
    forgetAgent(agent.id);
  });
  // In-place compaction reuses the Agent but starts a new request series.
  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next();
    if (decision.kind === 'enter' && decision.startsRequestSeries) {
      forgetAgent(payload.agent.id);
    }
    return decision;
  });
  ctx.effect(() => () => {
    seenByAgent.clear();
  });

  ctx.on('tools/post-execute', async (exec, result, next) => {
    if (exec.name !== 'read' && exec.name !== 'str_replace_editor') {
      return await next();
    }

    const decision = await next();
    const activeFs = getActiveFs();
    if (result.isError || decision.kind !== 'accept' || !activeFs) {
      return decision;
    }

    const rawPath = extractReadPath(exec.name, exec.arguments);
    if (!rawPath) {
      return decision;
    }

    let target;
    try {
      target = await resolveReadTarget(ctx, rawPath, exec.agent);
    } catch {
      return decision;
    }
    if (!target) {
      return decision;
    }

    const rec = activeFs.encodingCache.getLatest(target.targetKey);
    if (!rec) {
      return decision;
    }
    if (rec.encoding === 'utf8') {
      // A file that became UTF-8 must not suppress a notice if it later returns
      // to the same non-UTF-8 fingerprint.
      const agentId = exec.agent?.id;
      if (agentId !== undefined) {
        seenByAgent.get(agentId)?.delete(target.targetKey);
      }
      return decision;
    }

    const agentId = exec.agent?.id;
    const fingerprint = encodingFingerprint(rec);
    if (
      agentId !== undefined &&
      recalledFingerprint(seenByAgent, agentId, target.targetKey) === fingerprint
    ) {
      return decision;
    }

    const notice = createUserMessage({
      content: [{ type: 'text', text: formatEncodingNotice(target.displayPath, rec) }],
      source: {
        kind: 'fs-encoding-adaptive',
        form: 'notice',
        summary: `Decoded ${target.displayPath} as ${rec.encoding} (${rec.eol.toUpperCase()})`,
      },
    });

    // Record only once the notice is actually attached to this result.
    if (agentId !== undefined) {
      rememberFingerprint(seenByAgent, agentId, target.targetKey, fingerprint);
    }

    return {
      ...decision,
      additionalContexts: [...(decision.additionalContexts ?? []), notice],
    };
  });
}

/**
 * Registers a scope-aware system-prompt section advertising encoding-adaptive
 * capabilities when any supported built-in filesystem or search tool is visible.
 */
export function registerEncodingSystemPrompt(ctx: Context): void {
  ctx.inject(['systemPrompt', 'tools'], (promptCtx) => {
    promptCtx.systemPrompt.section({
      name: 'tool:fs-encoding-adaptive',
      order: promptCtx.systemPrompt.getSectionOrder('TOOL_GREP') + 10,
      interpolate: false,
      text: ({ scope, toolSet }) =>
        ENCODING_PROMPT_TOOLS.some(
          (name) => promptCtx.tools.get(name, scope, toolSet) !== undefined,
        )
          ? ENCODING_PROMPT_SECTION_TEXT
          : '',
    });
  });
}
