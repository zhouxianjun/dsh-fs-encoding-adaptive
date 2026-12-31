// Local addition to the synced @deepseek-ai/dsh-workspace-changes@0.4.0-rc.2 source (MIT; see LICENSE):
// activation, configuration inheritance, and decoding handoff for the encoding-aware replacement entry.
//
// The replacement activates only while this package's bundle patch disabled
// the official row with its exact expression. Explicit `disabled: true` or
// `disabled: false` overrides in a composition make the replacement yield.
import type { Context } from '@deepseek-ai/cordis';
import type { DecodeSnapshotOptions } from '../../fs/local.js';
import type { Config } from '@deepseek-ai/dsh-workspace-changes';

const WEB_PROFILE =
  "ctx.get('profileContext')?.startedBundles?.includes('@deepseek-ai/dsh-web-app')";

/** The exact `disabled` expression the bundle patch writes on the official row. */
export const WORKSPACE_CHANGES_BRIDGE_EXPRESSION = `!!${WEB_PROFILE}`;

/** The exact `disabled` expression the bundle patch writes on the replacement row. */
export const WORKSPACE_CHANGES_REPLACEMENT_EXPRESSION = `!${WEB_PROFILE}`;

const OFFICIAL_NAME = '@deepseek-ai/dsh-workspace-changes';
const ENHANCED_NAME = '@12inch-glorysoft/dsh-fs-encoding-adaptive/workspace-changes';
const LIMIT_FIELDS = [
  'timeoutMs',
  'outputMaxBytes',
  'maxFiles',
  'maxFileBytes',
  'diffTimeoutMs',
] as const;

/** The result `apply` needs before it starts recording. */
export interface PreparedWorkspaceChanges {
  readonly config: Config;
  readonly decodeText: (bytes: Buffer, options: DecodeSnapshotOptions) => Promise<string>;
}

/** Structural subset of a Loader entry, which keeps the raw `!!js` option node. */
interface LoaderEntry {
  readonly options?: {
    readonly name?: unknown;
    readonly config?: unknown;
    readonly disabled?: unknown;
  };
  /** Effective disabled state, including the raw `!!js` evaluation. */
  readonly disabled?: boolean;
}

interface LoaderLike {
  readonly entries?: () => Iterable<LoaderEntry>;
}

type ConfigSchema = (value: Config) => Config;

interface FileSystemDecoder {
  decodeTextSnapshot?: (bytes: Buffer, options: DecodeSnapshotOptions) => Promise<string>;
}

function findEntry(loader: LoaderLike, name: string): LoaderEntry | undefined {
  for (const entry of loader.entries?.() ?? []) {
    if (entry.options?.name === name) {
      return entry;
    }
  }
  return undefined;
}

function rawConfig(entry: LoaderEntry | undefined): Record<string, unknown> | undefined {
  const config = entry?.options?.config;
  return typeof config === 'object' && config !== null && !Array.isArray(config)
    ? (config as Record<string, unknown>)
    : undefined;
}

function isOurDisable(raw: unknown): boolean {
  return (
    typeof raw === 'object' &&
    raw !== null &&
    '__jsExpr' in raw &&
    (raw as { readonly __jsExpr?: unknown }).__jsExpr === WORKSPACE_CHANGES_BRIDGE_EXPRESSION
  );
}

function hasOwn(config: Record<string, unknown> | undefined, field: string): boolean {
  return config !== undefined && Object.prototype.hasOwnProperty.call(config, field);
}

/**
 * Activate only when the composition still carries the official row, our
 * bundle patch disabled it with its exact expression, and that expression
 * currently evaluates to disabled.
 *
 * The enhanced row's explicit bounds win; otherwise the official row's config
 * is validated with the official schema and inherited. Invalid inherited
 * values fail plugin load rather than being silently widened.
 */
export function prepareWorkspaceChanges(
  ctx: Context,
  config: Config,
  schema: ConfigSchema,
): PreparedWorkspaceChanges | undefined {
  const loader = ctx.get('loader', false) as LoaderLike | undefined;
  if (loader?.entries === undefined) {
    return undefined;
  }
  const official = findEntry(loader, OFFICIAL_NAME);
  if (official === undefined) {
    return undefined;
  }
  if (!isOurDisable(official.options?.disabled) || official.disabled !== true) {
    return undefined;
  }

  const enhancedConfig = rawConfig(findEntry(loader, ENHANCED_NAME));
  const officialConfig = rawConfig(official);
  const inherited =
    officialConfig === undefined ? undefined : schema(officialConfig as unknown as Config);
  const resolved: Config = { ...config };
  for (const field of LIMIT_FIELDS) {
    if (!hasOwn(enhancedConfig, field) && inherited !== undefined) {
      resolved[field] = inherited[field];
    }
  }

  return {
    config: resolved,
    decodeText: async (bytes, options) => {
      const fs = ctx.get('fs', false) as FileSystemDecoder | undefined;
      return typeof fs?.decodeTextSnapshot === 'function'
        ? await fs.decodeTextSnapshot(bytes, options)
        : bytes.toString('utf8');
    },
  };
}
