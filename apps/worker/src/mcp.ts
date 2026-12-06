import {
  insufficientScope,
  type OAuthResourceContext,
} from "@cloudflare/workers-oauth-provider";
import {
  baseName,
  buildInitScaffold,
  cloneTree,
  type FileWrite,
  hasGitMetadataSegment,
  isIgnoredMemoryPath,
  isMemoryFilePath,
  isSkillPath,
  listTree,
  MEMFS_CONFIG_PATH,
  MEMORY_INDEX_FILENAME,
  type MemoryTree,
  normalizeRelPath,
  pathDepth,
  planCommit,
  renderBootPrompt,
  runDoctor,
  searchTree,
  type TreeEntryKind,
  utf8ByteLength,
} from "@lasting-trace/memfs";
import {
  DEFAULT_MCP_ORIGIN,
  LASTING_TRACE_SCOPE_READ,
  LASTING_TRACE_SCOPE_WRITE,
  type OAuthGrantProps,
  resolveOrigin,
  WORKER_VERSION,
  type WorkerEnv,
} from "./env.ts";
import {
  GitHubApiError,
  type GitHubClient,
  isValidGitRefName,
} from "./github.ts";
import {
  createTokenStoreResolver,
  defaultCreateGitHubClient,
  type GitHubClientFactory,
  type TokenStoreResolver,
} from "./oauth-flow.ts";
import { GitHubAuthExpiredError } from "./token-store.ts";
import type { McpApiHandler } from "./worker.ts";

export const MCP_PROTOCOL_VERSION = "2026-07-28" as const;

export const SUPPORTED_MCP_PROTOCOL_VERSIONS: ReadonlySet<string> = new Set([
  MCP_PROTOCOL_VERSION,
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
]);

export const MAX_MCP_REQUEST_BYTES = 2 * 1024 * 1024; // 2 MiB
export const MAX_COMMIT_FILE_BYTES = 512 * 1024; // 512 KiB per file (matches loadMemorySnapshot cap)
export const MAX_SNAPSHOT_TOTAL_BYTES = 6 * 1024 * 1024; // 6 MiB non-skill aggregate snapshot cap
const SKILL_PLACEHOLDER = "[skill content omitted from snapshot]\n";
const MAX_WRITES_PER_COMMIT = 100;
const MAX_DELETIONS_PER_COMMIT = 100;
const MAX_SEARCH_MATCHES = 500;
const MAX_HEADLINE_CHARS = 200;
const GIT_OID_RE = /^[0-9a-f]{40}$/i;

const SERVER_INSTRUCTIONS = [
  "Lasting Trace provides Letta MemFS v2 Git-backed memory and canonical skills stored directly in the user's selected GitHub repository.",
  "Call `boot` once at session start to load core memory blocks and the deferred-memory routing table.",
  "Use `read` to open deferred memory files or `skills/**`, and preview edits with `commit(dry_run=true)` before publishing atomic signed commits.",
  "Create a backup tag via `tag_backup` before major reorganizations or defragmentation.",
].join(" ");

export interface McpHandlerDependencies {
  readonly createGitHubClient?: GitHubClientFactory;
  readonly getTokenStore?: TokenStoreResolver;
  readonly now?: () => number;
}

interface JsonRpcRequest {
  readonly jsonrpc: "2.0";
  readonly id?: string | number;
  readonly method: string;
  readonly params?: unknown;
}

interface ToolDefinition {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly annotations: {
    readonly readOnlyHint: boolean;
    readonly destructiveHint: boolean;
    readonly idempotentHint: boolean;
    readonly openWorldHint: boolean;
  };
}

interface ToolCallResult {
  readonly content: readonly [{ readonly type: "text"; readonly text: string }];
  readonly structuredContent?: Readonly<Record<string, unknown>>;
  readonly isError?: boolean;
}

export const MCP_TOOL_DEFINITIONS: readonly ToolDefinition[] = [
  {
    name: "boot",
    title: "Boot Memory",
    description:
      "Load core memory blocks (root *.md), MEMORY.md routing index, deferred-memory directory manifest, and a MemFS v2 health summary for session start. Excludes skills/**.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        branch: {
          type: "string",
          description:
            "Optional Git branch name. Defaults to the connected repository's default branch.",
        },
      },
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: "read",
    title: "Read File",
    description:
      "Read a single text file from the connected memory repository (memory notes, MEMORY.md indexes, .memfs.config.json, or skills/**) in one GitHub GraphQL call.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["path"],
      properties: {
        path: {
          type: "string",
          description:
            "Repository-relative POSIX path (for example 'projects/acme.md' or 'skills/git/SKILL.md').",
        },
        branch: {
          type: "string",
          description:
            "Optional Git branch name. Defaults to the connected repository's default branch.",
        },
      },
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: "commit",
    title: "Commit Memory Changes",
    description:
      "Validate and publish atomic, GitHub-verified signed commits to the connected memory repository (including skills/**). Supports dry_run previews with doctor validation and unified diffs, expectedHeadOid optimistic concurrency, auto-updated MEMORY.md signposts, and config-change guards.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["message"],
      properties: {
        message: {
          type: "string",
          description:
            "Commit message (first line is the headline; optional subsequent lines form the commit body).",
        },
        writes: {
          type: "array",
          description: "Files to create or overwrite atomically.",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["path", "content"],
            properties: {
              path: { type: "string" },
              content: { type: "string" },
            },
          },
        },
        deletions: {
          type: "array",
          description: "Repository-relative file paths to delete atomically.",
          items: { type: "string" },
        },
        dry_run: {
          type: "boolean",
          default: false,
          description:
            "When true, validates the commit and returns doctor diagnostics + unified diff without writing to GitHub.",
        },
        expectedHeadOid: {
          type: "string",
          description:
            "Optional 40-character Git commit SHA for optimistic concurrency enforcement.",
        },
        auto_index: {
          type: "boolean",
          default: true,
          description:
            "Automatically synchronize MEMORY.md signpost index blocks (default true).",
        },
        allow_config_change: {
          type: "boolean",
          default: false,
          description:
            "Explicit opt-in required when modifying or deleting .memfs.config.json.",
        },
        branch: {
          type: "string",
          description:
            "Optional Git branch name. Defaults to the connected repository's default branch.",
        },
      },
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: "search",
    title: "Search Memory",
    description:
      "Search across memory files (and optionally skills/**) using literal substring or linear-time ReDoS-safe regular expressions.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["query"],
      properties: {
        query: {
          type: "string",
          description: "Non-empty literal string or regex pattern to match.",
        },
        regex: {
          type: "boolean",
          default: false,
          description:
            "Interpret query as a linear-time regular expression (default false).",
        },
        case_sensitive: {
          type: "boolean",
          default: false,
          description: "Enable case-sensitive matching (default false).",
        },
        prefix: {
          type: "string",
          description:
            "Optional repository-relative path prefix filter (for example 'projects/' or 'skills/').",
        },
        include_skills: {
          type: "boolean",
          default: true,
          description: "Include skills/** in search results (default true).",
        },
        max_matches: {
          type: "integer",
          minimum: 1,
          maximum: MAX_SEARCH_MATCHES,
          description: "Maximum number of matching lines to return.",
        },
        branch: {
          type: "string",
          description:
            "Optional Git branch name. Defaults to the connected repository's default branch.",
        },
      },
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: "list",
    title: "List Memory Files",
    description:
      "List repository files with MemFS v2 classification (core, deferred, index, skill, config, other), sizes, depth, and frontmatter descriptions.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        prefix: {
          type: "string",
          description: "Optional path prefix filter.",
        },
        include_skills: {
          type: "boolean",
          default: true,
          description: "Include skills/** entries (default true).",
        },
        include_hidden: {
          type: "boolean",
          default: false,
          description:
            "Include dot-prefixed hidden files beyond .memfs.config.json (default false).",
        },
        branch: {
          type: "string",
          description:
            "Optional Git branch name. Defaults to the connected repository's default branch.",
        },
      },
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: "doctor",
    title: "Audit MemFS Health",
    description:
      "Audit the connected memory repository against Letta MemFS v2 invariants (frontmatter, character budgets, depth limits, MEMORY.md indexes, broken links, and config schema).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        branch: {
          type: "string",
          description:
            "Optional Git branch name. Defaults to the connected repository's default branch.",
        },
      },
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: "init",
    title: "Initialize MemFS Repository",
    description:
      "Scaffold a clean Letta MemFS v2 repository layout (.memfs.config.json, MEMORY.md, human.md, persona.md, workflow.md, decisions/, projects/, reference/) on an empty or uninitialized repository without overwriting existing MemFS files.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        include_readme: {
          type: "boolean",
          default: true,
          description:
            "Include README.markdown explaining the MemFS v2 repository layout (default true).",
        },
        branch: {
          type: "string",
          description:
            "Optional Git branch name. Defaults to the connected repository's default branch.",
        },
      },
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: "tag_backup",
    title: "Create Backup Tag",
    description:
      "Create a Git backup tag (refs/tags/<tag_name>) pointing to a commit OID or current branch HEAD before defragmentation or major reorganizations.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        tag_name: {
          type: "string",
          description:
            "Optional Git tag name (defaults to 'backup/YYYYMMDD-HHMMSS' in UTC).",
        },
        target_oid: {
          type: "string",
          description:
            "Optional 40-character Git commit SHA to tag. Defaults to current branch HEAD.",
        },
        branch: {
          type: "string",
          description:
            "Optional Git branch name used when resolving default HEAD.",
        },
      },
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
];

const KNOWN_TOOL_NAMES: ReadonlySet<string> = new Set(
  MCP_TOOL_DEFINITIONS.map((tool) => tool.name),
);

const TOOL_ALLOWED_KEYS: ReadonlyMap<string, ReadonlySet<string>> = new Map(
  MCP_TOOL_DEFINITIONS.map((tool) => {
    const props = tool.inputSchema.properties;
    const keys =
      typeof props === "object" && props !== null && !Array.isArray(props)
        ? Object.keys(props)
        : [];
    return [tool.name, new Set(keys)];
  }),
);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function jsonRpcResponse(
  body: unknown,
  status: number,
  protocolVersion: string,
  extraHeaders?: Readonly<Record<string, string>>,
): Response {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "MCP-Protocol-Version": protocolVersion,
  });
  if (extraHeaders !== undefined) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      headers.set(k, v);
    }
  }
  return new Response(JSON.stringify(body), { status, headers });
}

function jsonRpcErrorResponse(
  id: string | number | null,
  code: number,
  message: string,
  status: number,
  protocolVersion: string,
  extraHeaders?: Readonly<Record<string, string>>,
): Response {
  return jsonRpcResponse(
    {
      jsonrpc: "2.0",
      id,
      error: { code, message },
    },
    status,
    protocolVersion,
    extraHeaders,
  );
}

function toolOk(
  text: string,
  structuredContent: Readonly<Record<string, unknown>>,
): ToolCallResult {
  return {
    content: [{ type: "text", text }],
    structuredContent,
  };
}

function toolError(
  text: string,
  structuredContent?: Readonly<Record<string, unknown>>,
): ToolCallResult {
  return {
    content: [{ type: "text", text }],
    ...(structuredContent !== undefined ? { structuredContent } : {}),
    isError: true,
  };
}

function acceptsJsonResponse(acceptHeader: string | null): boolean {
  if (acceptHeader === null || acceptHeader.trim().length === 0) {
    return true;
  }
  const tokens = acceptHeader.split(",");
  for (const raw of tokens) {
    const media = raw.split(";")[0]?.trim().toLowerCase() ?? "";
    if (
      media === "application/json" ||
      media === "*/*" ||
      media === "application/*"
    ) {
      return true;
    }
  }
  return false;
}

function isJsonContentType(contentType: string | null): boolean {
  if (contentType === null) {
    return false;
  }
  const media = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  return media === "application/json";
}

class PayloadTooLargeError extends Error {
  constructor() {
    super("Request body exceeds maximum size.");
    this.name = "PayloadTooLargeError";
  }
}

class InvalidUtf8Error extends Error {
  constructor() {
    super("Request body is not valid UTF-8.");
    this.name = "InvalidUtf8Error";
  }
}

async function readLimitedUtf8Body(
  request: Request,
  maxBytes: number,
): Promise<string> {
  const contentLengthHeader = request.headers.get("Content-Length");
  if (contentLengthHeader !== null) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new PayloadTooLargeError();
    }
  }

  if (request.body === null) {
    return "";
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value === undefined) {
        continue;
      }
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new PayloadTooLargeError();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(combined);
  } catch {
    throw new InvalidUtf8Error();
  }
}

class InvalidParamsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidParamsError";
  }
}

function assertAllowedKeys(
  args: Record<string, unknown>,
  allowed: ReadonlySet<string>,
): void {
  for (const key of Object.keys(args)) {
    if (!allowed.has(key)) {
      const allowedList = [...allowed].sort().join(", ");
      throw new InvalidParamsError(
        `Unknown parameter ${JSON.stringify(key)}. Allowed parameters: ${allowedList || "(none)"}.`,
      );
    }
  }
}

function resolveBranchArg(raw: unknown, defaultBranch: string): string {
  if (raw === undefined) {
    return defaultBranch;
  }
  if (typeof raw !== "string") {
    throw new InvalidParamsError("`branch` must be a string.");
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return defaultBranch;
  }
  if (!isValidGitRefName(trimmed)) {
    throw new InvalidParamsError(
      `Invalid Git branch name: ${JSON.stringify(trimmed)}`,
    );
  }
  return trimmed;
}

function parseOptionalBoolean(
  raw: unknown,
  field: string,
): boolean | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (typeof raw !== "boolean") {
    throw new InvalidParamsError(`\`${field}\` must be a boolean.`);
  }
  return raw;
}

function parseOptionalPrefix(raw: unknown): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (typeof raw !== "string") {
    throw new InvalidParamsError("`prefix` must be a string.");
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  const hasTrailingSlash = trimmed.endsWith("/");
  const normalized = normalizeRelPath(
    hasTrailingSlash ? trimmed.slice(0, -1) : trimmed,
  );
  if (normalized === null || hasGitMetadataSegment(normalized)) {
    throw new InvalidParamsError(`Invalid path prefix: ${JSON.stringify(raw)}`);
  }
  return hasTrailingSlash ? `${normalized}/` : normalized;
}

function parseCommitMessage(raw: unknown): {
  readonly headline: string;
  readonly body?: string;
} {
  if (typeof raw !== "string") {
    throw new InvalidParamsError("`message` must be a non-empty string.");
  }
  const normalized = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const newlineIndex = normalized.indexOf("\n");
  const headline = (
    newlineIndex === -1 ? normalized : normalized.slice(0, newlineIndex)
  ).trim();
  if (headline.length === 0) {
    throw new InvalidParamsError(
      "Commit `message` headline must be non-empty.",
    );
  }
  if (headline.length > MAX_HEADLINE_CHARS) {
    throw new InvalidParamsError(
      `Commit \`message\` headline must be at most ${MAX_HEADLINE_CHARS} characters.`,
    );
  }
  for (let i = 0; i < headline.length; i += 1) {
    const code = headline.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      throw new InvalidParamsError(
        "Commit `message` headline must not contain control characters.",
      );
    }
  }
  if (newlineIndex === -1) {
    return { headline };
  }
  const body = normalized.slice(newlineIndex + 1).trim();
  return body.length > 0 ? { headline, body } : { headline };
}

function parseWritesArg(raw: unknown): readonly FileWrite[] {
  if (raw === undefined) {
    return [];
  }
  if (!Array.isArray(raw)) {
    throw new InvalidParamsError(
      "`writes` must be an array of { path, content } objects.",
    );
  }
  if (raw.length > MAX_WRITES_PER_COMMIT) {
    throw new InvalidParamsError(
      `At most ${MAX_WRITES_PER_COMMIT} writes may be included in a single commit.`,
    );
  }
  const allowedWriteKeys = new Set(["path", "content"]);
  const writes: FileWrite[] = [];
  for (const item of raw) {
    if (
      !isPlainRecord(item) ||
      typeof item.path !== "string" ||
      typeof item.content !== "string"
    ) {
      throw new InvalidParamsError(
        "Each entry in `writes` must be an object with string `path` and string `content`.",
      );
    }
    assertAllowedKeys(item, allowedWriteKeys);
    writes.push({ path: item.path, content: item.content });
  }
  return writes;
}

function parseDeletionsArg(raw: unknown): readonly string[] {
  if (raw === undefined) {
    return [];
  }
  if (!Array.isArray(raw)) {
    throw new InvalidParamsError("`deletions` must be an array of file paths.");
  }
  if (raw.length > MAX_DELETIONS_PER_COMMIT) {
    throw new InvalidParamsError(
      `At most ${MAX_DELETIONS_PER_COMMIT} deletions may be included in a single commit.`,
    );
  }
  const deletions: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      throw new InvalidParamsError(
        "Each entry in `deletions` must be a string path.",
      );
    }
    deletions.push(item);
  }
  return deletions;
}

function formatUtcBackupTag(nowMs: number): string {
  const d = new Date(nowMs);
  const pad2 = (n: number): string => String(n).padStart(2, "0");
  const datePart = `${d.getUTCFullYear()}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}`;
  const timePart = `${pad2(d.getUTCHours())}${pad2(d.getUTCMinutes())}${pad2(d.getUTCSeconds())}`;
  return `backup/${datePart}-${timePart}`;
}

function formatGitHubErrorForTool(error: GitHubApiError): ToolCallResult {
  if (error.code === "CONFLICT") {
    return toolError(
      `Conflict: ${error.message} Re-read or re-boot the latest branch state and retry.`,
      { code: "CONFLICT", status: error.status },
    );
  }
  if (error.code === "RATE_LIMITED") {
    return toolError(
      `GitHub API rate limit reached: ${error.message} Please retry later.`,
      {
        code: "RATE_LIMITED",
        status: error.status,
        ...(error.rateLimitResetAt !== null
          ? { rateLimitResetAt: error.rateLimitResetAt }
          : {}),
      },
    );
  }
  if (error.code === "UNAUTHORIZED") {
    return toolError(
      "GitHub rejected the current authorization token. Reconnect Lasting Trace if the issue persists.",
      { code: "GITHUB_UNAUTHORIZED", status: error.status },
    );
  }
  if (error.code === "FORBIDDEN") {
    return toolError(
      `GitHub denied access to the repository: ${error.message}`,
      { code: "FORBIDDEN", status: error.status },
    );
  }
  if (error.code === "NOT_FOUND") {
    return toolError(`GitHub resource not found: ${error.message}`, {
      code: "NOT_FOUND",
      status: error.status,
    });
  }
  return toolError(`GitHub API error (${error.code}): ${error.message}`, {
    code: error.code,
    status: error.status,
    retryable: error.retryable,
  });
}

async function resolveGitHubAccessToken(params: {
  readonly env: WorkerEnv;
  readonly props: OAuthGrantProps;
  readonly github: GitHubClient;
  readonly getTokenStore: TokenStoreResolver;
}): Promise<string> {
  const tokenStore = await params.getTokenStore(params.env);
  const { accessToken } = await tokenStore.getValidAccessToken(
    params.props.tokenRecordId,
    {
      githubUserId: params.props.githubUserId,
      repoFullName: params.props.repoFullName,
    },
    (refreshToken) => params.github.refreshUserToken(refreshToken),
  );
  return accessToken;
}

interface SplitRepoSnapshot {
  readonly isEmpty: boolean;
  readonly headOid: string | null;
  readonly truncated: boolean;
  readonly memoryTree: MemoryTree;
  readonly skippedMemoryBinaryPaths: readonly string[];
  readonly skippedMemoryOversizedPaths: readonly string[];
  readonly skillPaths: readonly string[];
  readonly fetchedSkillTree: MemoryTree;
  readonly skippedTouchedSkillBinaryPaths: readonly string[];
}

async function loadSplitRepoSnapshot(params: {
  readonly github: GitHubClient;
  readonly accessToken: string;
  readonly owner: string;
  readonly repo: string;
  readonly branch: string;
  readonly fetchSkillPaths?: ReadonlySet<string>;
}): Promise<SplitRepoSnapshot> {
  // 1. Load non-skill files independently so large/abundant skills/** cannot
  //    consume the 6 MiB aggregate snapshot budget and evict memory/config files.
  const memorySnapshot = await params.github.loadMemorySnapshot(
    params.accessToken,
    {
      owner: params.owner,
      repo: params.repo,
      branch: params.branch,
      pathFilter: (relPath) => !isSkillPath(relPath),
    },
  );

  if (memorySnapshot.isEmpty || memorySnapshot.headOid === null) {
    return {
      isEmpty: true,
      headOid: null,
      truncated: false,
      memoryTree: memorySnapshot.tree,
      skippedMemoryBinaryPaths: [],
      skippedMemoryOversizedPaths: [],
      skillPaths: [],
      fetchedSkillTree: Object.create(null) as MemoryTree,
      skippedTouchedSkillBinaryPaths: [],
    };
  }

  // 2. Enumerate existing skills/** paths without downloading skill blob bodies
  //    so Markdown links and path collisions validate cleanly regardless of skill volume.
  const skillInventory = await params.github.loadMemorySnapshot(
    params.accessToken,
    {
      owner: params.owner,
      repo: params.repo,
      branch: params.branch,
      pathFilter: (relPath) => isSkillPath(relPath),
      maxBlobBytes: 0,
      maxTotalBytes: 0,
    },
  );

  if (skillInventory.headOid !== memorySnapshot.headOid) {
    throw new GitHubApiError({
      status: 409,
      code: "CONFLICT",
      message:
        "Repository HEAD advanced while loading snapshot; re-read latest memory and retry.",
    });
  }

  const skillPathSet = new Set<string>([
    ...Object.keys(skillInventory.tree),
    ...skillInventory.skippedBinaryPaths,
    ...skillInventory.skippedOversizedPaths,
  ]);

  let fetchedSkillTree = Object.create(null) as MemoryTree;
  let skippedTouchedSkillBinaryPaths: readonly string[] = [];
  let touchedTruncated = false;

  // 3. When committing writes/deletions targeting existing skills/** files, fetch
  //    only those blobs for exact diffs, no-op detection, and binary guards.
  if (params.fetchSkillPaths !== undefined && params.fetchSkillPaths.size > 0) {
    const requestedExistingSkills = new Set<string>();
    for (const relPath of params.fetchSkillPaths) {
      if (skillPathSet.has(relPath)) {
        requestedExistingSkills.add(relPath);
      }
    }

    if (requestedExistingSkills.size > 0) {
      const touchedSkills = await params.github.loadMemorySnapshot(
        params.accessToken,
        {
          owner: params.owner,
          repo: params.repo,
          branch: params.branch,
          pathFilter: (relPath) => requestedExistingSkills.has(relPath),
        },
      );
      if (touchedSkills.headOid !== memorySnapshot.headOid) {
        throw new GitHubApiError({
          status: 409,
          code: "CONFLICT",
          message:
            "Repository HEAD advanced while loading snapshot; re-read latest memory and retry.",
        });
      }
      fetchedSkillTree = touchedSkills.tree;
      skippedTouchedSkillBinaryPaths = touchedSkills.skippedBinaryPaths;
      touchedTruncated = touchedSkills.truncated;
    }
  }

  return {
    isEmpty: false,
    headOid: memorySnapshot.headOid,
    truncated:
      memorySnapshot.truncated || skillInventory.truncated || touchedTruncated,
    memoryTree: memorySnapshot.tree,
    skippedMemoryBinaryPaths: memorySnapshot.skippedBinaryPaths,
    skippedMemoryOversizedPaths: memorySnapshot.skippedOversizedPaths,
    skillPaths: [...skillPathSet].sort(),
    fetchedSkillTree,
    skippedTouchedSkillBinaryPaths,
  };
}

function buildSplitValidationTree(
  snapshot: SplitRepoSnapshot,
  omitPlaceholderPaths: ReadonlySet<string> = new Set(),
): MemoryTree {
  const tree = cloneTree(snapshot.memoryTree);

  for (const [relPath, content] of Object.entries(snapshot.fetchedSkillTree)) {
    tree[relPath] = content;
  }

  for (const relPath of snapshot.skippedMemoryBinaryPaths) {
    if (
      !isMemoryFilePath(relPath) &&
      !omitPlaceholderPaths.has(relPath) &&
      !Object.hasOwn(tree, relPath)
    ) {
      tree[relPath] = "";
    }
  }

  for (const relPath of snapshot.skillPaths) {
    if (!Object.hasOwn(tree, relPath) && !omitPlaceholderPaths.has(relPath)) {
      tree[relPath] = SKILL_PLACEHOLDER;
    }
  }

  return tree;
}

function computeNonSkillBytes(tree: MemoryTree): number {
  let total = 0;
  for (const [relPath, content] of Object.entries(tree)) {
    if (!isSkillPath(relPath) && !hasGitMetadataSegment(relPath)) {
      total += utf8ByteLength(content);
    }
  }
  return total;
}

async function handleBootTool(params: {
  readonly args: Record<string, unknown>;
  readonly props: OAuthGrantProps;
  readonly accessToken: string;
  readonly github: GitHubClient;
}): Promise<ToolCallResult> {
  const branch = resolveBranchArg(
    params.args.branch,
    params.props.defaultBranch,
  );
  const snapshot = await loadSplitRepoSnapshot({
    github: params.github,
    accessToken: params.accessToken,
    owner: params.props.repoOwner,
    repo: params.props.repoName,
    branch,
  });

  if (snapshot.isEmpty) {
    const msg =
      branch === params.props.defaultBranch
        ? `Repository ${params.props.repoFullName} (branch ${branch}) is empty. Call the \`init\` tool to scaffold a Letta MemFS v2 layout.`
        : `Branch ${branch} does not exist or has no commits yet in ${params.props.repoFullName}.`;
    return toolOk(msg, {
      repo: params.props.repoFullName,
      branch,
      isEmpty: true,
      headOid: null,
      prompt: "",
      warnings: [msg],
      doctor: null,
    });
  }

  const prompt = renderBootPrompt(snapshot.memoryTree);
  const report = runDoctor(buildSplitValidationTree(snapshot));
  const warnings = [...report.warnings];
  if (snapshot.truncated) {
    warnings.push(
      "Repository tree was truncated by GitHub API; some memory files may be omitted.",
    );
  }
  if (snapshot.skippedMemoryOversizedPaths.length > 0) {
    warnings.push(
      `Skipped ${snapshot.skippedMemoryOversizedPaths.length} oversized file(s): ${snapshot.skippedMemoryOversizedPaths.join(", ")}`,
    );
  }

  const summaryHeader = `# Lasting Trace Memory Boot (${params.props.repoFullName}@${branch}, HEAD ${snapshot.headOid?.slice(0, 8) ?? "none"})`;
  const text =
    prompt.length > 0
      ? `${summaryHeader}\n\n${prompt}`
      : `${summaryHeader}\n\n(No core memory blocks found yet.)`;

  return toolOk(text, {
    repo: params.props.repoFullName,
    branch,
    isEmpty: false,
    headOid: snapshot.headOid,
    prompt,
    truncated: snapshot.truncated,
    skippedBinaryPaths: snapshot.skippedMemoryBinaryPaths,
    skippedOversizedPaths: snapshot.skippedMemoryOversizedPaths,
    warnings,
    doctor: {
      ok: report.ok,
      rootChars: report.rootChars,
      rootMaxChars: report.rootMaxChars,
      rootTokensEst: report.rootTokensEst,
      rootFileCount: report.rootFileCount,
      contentFileCount: report.contentFileCount,
      totalBytes: report.totalBytes,
      errors: report.errors,
      warnings: report.warnings,
    },
  });
}

async function handleReadTool(params: {
  readonly args: Record<string, unknown>;
  readonly props: OAuthGrantProps;
  readonly accessToken: string;
  readonly github: GitHubClient;
}): Promise<ToolCallResult> {
  if (typeof params.args.path !== "string") {
    throw new InvalidParamsError("`path` must be a non-empty string.");
  }
  const normalized = normalizeRelPath(params.args.path);
  if (normalized === null || hasGitMetadataSegment(normalized)) {
    throw new InvalidParamsError(
      `Invalid or forbidden path: ${JSON.stringify(params.args.path)}`,
    );
  }
  const branch = resolveBranchArg(
    params.args.branch,
    params.props.defaultBranch,
  );

  const result = await params.github.readFile(params.accessToken, {
    owner: params.props.repoOwner,
    repo: params.props.repoName,
    branch,
    path: normalized,
  });

  if (!result.exists) {
    return toolError(
      `File not found: ${normalized} (${params.props.repoFullName}@${branch})`,
      {
        repo: params.props.repoFullName,
        branch,
        path: normalized,
        exists: false,
        kind: "missing",
        headOid: result.headOid,
      },
    );
  }

  if (result.kind === "tree") {
    return toolError(
      `Path is a directory, not a file: ${normalized}. Use \`list\` with prefix "${normalized}/" to inspect its contents.`,
      {
        repo: params.props.repoFullName,
        branch,
        path: normalized,
        exists: true,
        kind: "tree",
        headOid: result.headOid,
      },
    );
  }

  if (result.isBinary || result.content === null) {
    return toolError(
      `File is binary or unreadable as UTF-8 text: ${normalized} (${result.byteSize} bytes).`,
      {
        repo: params.props.repoFullName,
        branch,
        path: normalized,
        exists: true,
        kind: "blob",
        isBinary: true,
        byteSize: result.byteSize,
        headOid: result.headOid,
      },
    );
  }

  return toolOk(result.content, {
    repo: params.props.repoFullName,
    branch,
    headOid: result.headOid,
    path: normalized,
    exists: true,
    kind: "blob",
    oid: result.oid,
    byteSize: result.byteSize,
    isBinary: false,
    content: result.content,
  });
}

async function handleCommitTool(params: {
  readonly args: Record<string, unknown>;
  readonly props: OAuthGrantProps;
  readonly accessToken: string;
  readonly github: GitHubClient;
}): Promise<ToolCallResult> {
  const { headline, body } = parseCommitMessage(params.args.message);
  const writes = parseWritesArg(params.args.writes);
  const deletions = parseDeletionsArg(params.args.deletions);
  const dryRun = parseOptionalBoolean(params.args.dry_run, "dry_run") ?? false;
  const autoIndex =
    parseOptionalBoolean(params.args.auto_index, "auto_index") ?? true;
  const allowConfigChange =
    parseOptionalBoolean(
      params.args.allow_config_change,
      "allow_config_change",
    ) ?? false;
  const branch = resolveBranchArg(
    params.args.branch,
    params.props.defaultBranch,
  );

  let expectedHeadOid: string | undefined;
  if (params.args.expectedHeadOid !== undefined) {
    if (
      typeof params.args.expectedHeadOid !== "string" ||
      !GIT_OID_RE.test(params.args.expectedHeadOid.trim())
    ) {
      throw new InvalidParamsError(
        "`expectedHeadOid` must be a 40-character hexadecimal Git commit OID.",
      );
    }
    expectedHeadOid = params.args.expectedHeadOid.trim();
  }

  if (writes.length === 0 && deletions.length === 0 && !autoIndex) {
    throw new InvalidParamsError(
      "Provide at least one entry in `writes` or `deletions` (or leave `auto_index: true` to resynchronize MEMORY.md indexes).",
    );
  }

  for (const w of writes) {
    if (w.content.includes("\u0000")) {
      return toolError(
        `File ${JSON.stringify(w.path)} contains a NUL (\\u0000) byte; binary content is not allowed in text MemFS commits.`,
        {
          code: "BINARY_CONTENT",
          path: w.path,
        },
      );
    }
    const byteLength = utf8ByteLength(w.content);
    if (byteLength > MAX_COMMIT_FILE_BYTES) {
      return toolError(
        `File ${JSON.stringify(w.path)} exceeds maximum ${MAX_COMMIT_FILE_BYTES}-byte per-file commit limit (${byteLength} bytes). Split or trim the file before committing.`,
        {
          code: "FILE_TOO_LARGE",
          path: w.path,
          byteLength,
          maxBytes: MAX_COMMIT_FILE_BYTES,
        },
      );
    }
  }

  const normalizedWritePaths = new Set<string>();
  const normalizedRequestedPaths = new Set<string>();
  const touchedSkillPaths = new Set<string>();
  for (const w of writes) {
    const norm = normalizeRelPath(w.path);
    if (norm !== null) {
      normalizedWritePaths.add(norm);
      normalizedRequestedPaths.add(norm);
      if (isSkillPath(norm)) {
        touchedSkillPaths.add(norm);
      }
    }
  }
  for (const d of deletions) {
    const norm = normalizeRelPath(d);
    if (norm !== null) {
      normalizedRequestedPaths.add(norm);
      if (isSkillPath(norm)) {
        touchedSkillPaths.add(norm);
      }
    }
  }

  // Load non-skill files independently from skills/** so large/abundant skills cannot
  // exhaust the 6 MiB snapshot cap and evict memory/config files, while preserving
  // all skill paths for link validation and fetching only targeted skill blobs.
  const snapshot = await loadSplitRepoSnapshot({
    github: params.github,
    accessToken: params.accessToken,
    owner: params.props.repoOwner,
    repo: params.props.repoName,
    branch,
    fetchSkillPaths: touchedSkillPaths,
  });

  if (snapshot.isEmpty || snapshot.headOid === null) {
    return toolError(
      `Repository ${params.props.repoFullName} (branch ${branch}) is empty. Call the \`init\` tool first.`,
      {
        code: "EMPTY_REPOSITORY",
        repo: params.props.repoFullName,
        branch,
      },
    );
  }

  if (snapshot.truncated) {
    return toolError(
      "Repository tree was truncated by GitHub API; refusing to commit on an incomplete MemFS snapshot.",
      {
        code: "SNAPSHOT_TRUNCATED",
        repo: params.props.repoFullName,
        branch,
        headOid: snapshot.headOid,
      },
    );
  }

  if (snapshot.skippedMemoryOversizedPaths.length > 0) {
    return toolError(
      `Refusing to commit on an incomplete snapshot because oversized non-skill file(s) were skipped: ${snapshot.skippedMemoryOversizedPaths.join(", ")}`,
      {
        code: "SNAPSHOT_INCOMPLETE",
        skippedOversizedPaths: snapshot.skippedMemoryOversizedPaths,
        headOid: snapshot.headOid,
      },
    );
  }

  const targetedBinary = [
    ...snapshot.skippedMemoryBinaryPaths,
    ...snapshot.skippedTouchedSkillBinaryPaths,
  ].filter((p) => normalizedRequestedPaths.has(p));
  if (targetedBinary.length > 0) {
    return toolError(
      `Cannot modify or delete binary file(s) via text MemFS commit: ${targetedBinary.join(", ")}`,
      {
        code: "BINARY_TARGET",
        paths: targetedBinary,
        headOid: snapshot.headOid,
      },
    );
  }

  if (
    expectedHeadOid !== undefined &&
    expectedHeadOid.toLowerCase() !== snapshot.headOid.toLowerCase()
  ) {
    return toolError(
      `Optimistic concurrency conflict: expected HEAD ${expectedHeadOid}, but branch ${branch} is at ${snapshot.headOid}. Re-read latest memory and retry.`,
      {
        code: "CONFLICT",
        expectedHeadOid,
        headOid: snapshot.headOid,
        repo: params.props.repoFullName,
        branch,
      },
    );
  }

  const baseTree = buildSplitValidationTree(snapshot, normalizedWritePaths);
  const plan = planCommit(baseTree, {
    writes,
    deletions,
    autoIndex,
    allowConfigChange,
  });

  if (!plan.ok) {
    return toolError(
      `Commit validation failed:\n${plan.errors.map((e) => `- ${e}`).join("\n")}`,
      {
        ok: false,
        dryRun,
        committed: false,
        repo: params.props.repoFullName,
        branch,
        headOid: snapshot.headOid,
        errors: plan.errors,
        doctor: plan.doctor,
        unifiedDiff: plan.unifiedDiff,
      },
    );
  }

  const nextNonSkillBytes = computeNonSkillBytes(plan.nextTree);
  if (nextNonSkillBytes > MAX_SNAPSHOT_TOTAL_BYTES) {
    return toolError(
      `Commit would exceed maximum ${MAX_SNAPSHOT_TOTAL_BYTES}-byte non-skill snapshot limit (${nextNonSkillBytes} bytes). Trim or split non-skill files before committing.`,
      {
        code: "SNAPSHOT_TOO_LARGE",
        ok: false,
        dryRun,
        committed: false,
        repo: params.props.repoFullName,
        branch,
        headOid: snapshot.headOid,
        totalBytes: nextNonSkillBytes,
        maxBytes: MAX_SNAPSHOT_TOTAL_BYTES,
      },
    );
  }

  const additionPaths = plan.additions.map((a) => a.path);

  if (dryRun) {
    const summary =
      additionPaths.length === 0 && plan.deletions.length === 0
        ? `Dry run OK (no file changes) at HEAD ${snapshot.headOid}.`
        : `Dry run OK at HEAD ${snapshot.headOid}: ${additionPaths.length} write(s), ${plan.deletions.length} deletion(s).\n\n${plan.unifiedDiff}`;
    return toolOk(summary, {
      ok: true,
      dryRun: true,
      committed: false,
      repo: params.props.repoFullName,
      branch,
      headOid: snapshot.headOid,
      additions: additionPaths,
      deletions: plan.deletions,
      autoIndexedPaths: plan.autoIndexedPaths,
      doctor: plan.doctor,
      unifiedDiff: plan.unifiedDiff,
    });
  }

  if (plan.additions.length === 0 && plan.deletions.length === 0) {
    return toolOk(
      `No effective file changes to commit at HEAD ${snapshot.headOid}.`,
      {
        ok: true,
        dryRun: false,
        committed: false,
        noOp: true,
        repo: params.props.repoFullName,
        branch,
        headOid: snapshot.headOid,
        doctor: plan.doctor,
      },
    );
  }

  const commit = await params.github.createSignedCommit(params.accessToken, {
    owner: params.props.repoOwner,
    repo: params.props.repoName,
    branch,
    expectedHeadOid: expectedHeadOid ?? snapshot.headOid,
    headline,
    ...(body !== undefined ? { body } : {}),
    additions: plan.additions,
    deletions: plan.deletions,
  });

  return toolOk(
    `Committed ${commit.oid} (${commit.signatureState}) to ${params.props.repoFullName}@${branch}: ${additionPaths.length} write(s), ${plan.deletions.length} deletion(s).\n${commit.url}`,
    {
      ok: true,
      dryRun: false,
      committed: true,
      repo: params.props.repoFullName,
      branch,
      oid: commit.oid,
      url: commit.url,
      committedDate: commit.committedDate,
      verified: commit.verified,
      signatureState: commit.signatureState,
      additions: additionPaths,
      deletions: plan.deletions,
      autoIndexedPaths: plan.autoIndexedPaths,
      doctor: plan.doctor,
      unifiedDiff: plan.unifiedDiff,
    },
  );
}

function matchesPathPrefix(
  relPath: string,
  prefix: string | undefined,
): boolean {
  if (prefix === undefined || prefix.length === 0) {
    return true;
  }
  const normalized = prefix.replace(/^\/+/, "");
  if (normalized.endsWith("/")) {
    return relPath.startsWith(normalized);
  }
  return relPath === normalized || relPath.startsWith(`${normalized}/`);
}

function isHiddenRelPath(relPath: string): boolean {
  return relPath.split("/").some((part) => part.startsWith("."));
}

function classifyListEntryKind(relPath: string): TreeEntryKind {
  if (relPath === MEMFS_CONFIG_PATH) {
    return "config";
  }
  if (isSkillPath(relPath)) {
    return "skill";
  }
  if (!isIgnoredMemoryPath(relPath) && relPath.endsWith(".md")) {
    if (baseName(relPath) === MEMORY_INDEX_FILENAME) {
      return "index";
    }
    return relPath.includes("/") ? "deferred" : "core";
  }
  return "other";
}

interface FilteredRepoSnapshot {
  readonly isEmpty: boolean;
  readonly headOid: string | null;
  readonly truncated: boolean;
  readonly tree: MemoryTree;
  readonly skippedBinaryPaths: readonly string[];
  readonly skippedOversizedPaths: readonly string[];
}

async function loadFilteredRepoSnapshot(params: {
  readonly github: GitHubClient;
  readonly accessToken: string;
  readonly owner: string;
  readonly repo: string;
  readonly branch: string;
  readonly includeSkills: boolean;
  readonly prefix?: string;
  readonly pathPredicate: (relPath: string) => boolean;
}): Promise<FilteredRepoSnapshot> {
  const normalizedPrefix = params.prefix?.replace(/^\/+/, "");
  const hasPrefix =
    normalizedPrefix !== undefined && normalizedPrefix.length > 0;
  const prefixIsSkillOnly = hasPrefix && isSkillPath(normalizedPrefix);
  const needsMemory = !prefixIsSkillOnly;
  const needsSkills = params.includeSkills && (!hasPrefix || prefixIsSkillOnly);

  if (!needsMemory && !needsSkills) {
    return params.github.loadMemorySnapshot(params.accessToken, {
      owner: params.owner,
      repo: params.repo,
      branch: params.branch,
      pathFilter: () => false,
    });
  }

  if (needsMemory && !needsSkills) {
    return params.github.loadMemorySnapshot(params.accessToken, {
      owner: params.owner,
      repo: params.repo,
      branch: params.branch,
      pathFilter: (relPath) =>
        !isSkillPath(relPath) && params.pathPredicate(relPath),
    });
  }

  if (!needsMemory && needsSkills) {
    return params.github.loadMemorySnapshot(params.accessToken, {
      owner: params.owner,
      repo: params.repo,
      branch: params.branch,
      pathFilter: (relPath) =>
        isSkillPath(relPath) && params.pathPredicate(relPath),
    });
  }

  // Both non-skill and skill files can match: load non-skill files first so large
  // skills/** cannot exhaust the 6 MiB budget and evict memory files like workflow.md.
  const memSnap = await params.github.loadMemorySnapshot(params.accessToken, {
    owner: params.owner,
    repo: params.repo,
    branch: params.branch,
    pathFilter: (relPath) =>
      !isSkillPath(relPath) && params.pathPredicate(relPath),
  });

  if (memSnap.isEmpty || memSnap.headOid === null) {
    return memSnap;
  }

  const skillSnap = await params.github.loadMemorySnapshot(params.accessToken, {
    owner: params.owner,
    repo: params.repo,
    branch: params.branch,
    pathFilter: (relPath) =>
      isSkillPath(relPath) && params.pathPredicate(relPath),
  });

  if (skillSnap.headOid !== memSnap.headOid) {
    throw new GitHubApiError({
      status: 409,
      code: "CONFLICT",
      message:
        "Repository HEAD advanced while loading snapshot; retry the request.",
    });
  }

  const mergedTree = cloneTree(memSnap.tree);
  for (const [relPath, content] of Object.entries(skillSnap.tree)) {
    mergedTree[relPath] = content;
  }

  return {
    isEmpty: false,
    headOid: memSnap.headOid,
    truncated: memSnap.truncated || skillSnap.truncated,
    tree: mergedTree,
    skippedBinaryPaths: [
      ...memSnap.skippedBinaryPaths,
      ...skillSnap.skippedBinaryPaths,
    ].sort(),
    skippedOversizedPaths: [
      ...memSnap.skippedOversizedPaths,
      ...skillSnap.skippedOversizedPaths,
    ].sort(),
  };
}

interface WorkerListEntry {
  readonly path: string;
  readonly kind: TreeEntryKind;
  readonly depth: number;
  readonly chars: number | null;
  readonly bytes: number | null;
  readonly description: string | null;
  readonly contentLoaded: boolean;
  readonly isBinary?: boolean;
}

async function handleSearchTool(params: {
  readonly args: Record<string, unknown>;
  readonly props: OAuthGrantProps;
  readonly accessToken: string;
  readonly github: GitHubClient;
}): Promise<ToolCallResult> {
  if (typeof params.args.query !== "string" || params.args.query.length === 0) {
    throw new InvalidParamsError("`query` must be a non-empty string.");
  }
  const regex = parseOptionalBoolean(params.args.regex, "regex") ?? false;
  const caseSensitive =
    parseOptionalBoolean(params.args.case_sensitive, "case_sensitive") ?? false;
  const includeSkills =
    parseOptionalBoolean(params.args.include_skills, "include_skills") ?? true;
  const prefix = parseOptionalPrefix(params.args.prefix);
  const branch = resolveBranchArg(
    params.args.branch,
    params.props.defaultBranch,
  );

  let maxMatches: number | undefined;
  if (params.args.max_matches !== undefined) {
    if (
      typeof params.args.max_matches !== "number" ||
      !Number.isInteger(params.args.max_matches) ||
      params.args.max_matches < 1 ||
      params.args.max_matches > MAX_SEARCH_MATCHES
    ) {
      throw new InvalidParamsError(
        `\`max_matches\` must be an integer between 1 and ${MAX_SEARCH_MATCHES}.`,
      );
    }
    maxMatches = params.args.max_matches;
  }

  const snapshot = await loadFilteredRepoSnapshot({
    github: params.github,
    accessToken: params.accessToken,
    owner: params.props.repoOwner,
    repo: params.props.repoName,
    branch,
    includeSkills,
    ...(prefix !== undefined ? { prefix } : {}),
    pathPredicate: (relPath) =>
      !hasGitMetadataSegment(relPath) && matchesPathPrefix(relPath, prefix),
  });

  const result = searchTree(snapshot.tree, {
    query: params.args.query,
    regex,
    caseSensitive,
    ...(prefix !== undefined ? { prefix } : {}),
    includeSkills,
    ...(maxMatches !== undefined ? { maxMatches } : {}),
  });

  if (result.error !== null) {
    return toolError(`Search error: ${result.error}`, {
      error: result.error,
      repo: params.props.repoFullName,
      branch,
      headOid: snapshot.headOid,
    });
  }

  const text =
    result.matches.length === 0
      ? `No matches for ${JSON.stringify(params.args.query)} in ${params.props.repoFullName}@${branch}.`
      : result.matches
          .map((m) => `${m.path}:${m.line}:${m.column}: ${m.text}`)
          .join("\n");

  return toolOk(text, {
    repo: params.props.repoFullName,
    branch,
    headOid: snapshot.headOid,
    isEmpty: snapshot.isEmpty,
    count: result.matches.length,
    matches: result.matches,
    truncated: result.truncated || snapshot.truncated,
    skippedBinaryPaths: snapshot.skippedBinaryPaths,
    skippedOversizedPaths: snapshot.skippedOversizedPaths,
  });
}

async function handleListTool(params: {
  readonly args: Record<string, unknown>;
  readonly props: OAuthGrantProps;
  readonly accessToken: string;
  readonly github: GitHubClient;
}): Promise<ToolCallResult> {
  const prefix = parseOptionalPrefix(params.args.prefix);
  const includeSkills =
    parseOptionalBoolean(params.args.include_skills, "include_skills") ?? true;
  const includeHidden =
    parseOptionalBoolean(params.args.include_hidden, "include_hidden") ?? false;
  const branch = resolveBranchArg(
    params.args.branch,
    params.props.defaultBranch,
  );

  const matchesListPath = (relPath: string): boolean => {
    if (hasGitMetadataSegment(relPath)) {
      return false;
    }
    if (
      !includeHidden &&
      isHiddenRelPath(relPath) &&
      relPath !== MEMFS_CONFIG_PATH
    ) {
      return false;
    }
    if (!includeSkills && isSkillPath(relPath)) {
      return false;
    }
    return matchesPathPrefix(relPath, prefix);
  };

  const snapshot = await loadFilteredRepoSnapshot({
    github: params.github,
    accessToken: params.accessToken,
    owner: params.props.repoOwner,
    repo: params.props.repoName,
    branch,
    includeSkills,
    ...(prefix !== undefined ? { prefix } : {}),
    pathPredicate: matchesListPath,
  });

  const loadedEntries = listTree(snapshot.tree, {
    ...(prefix !== undefined ? { prefix } : {}),
    includeSkills,
    includeHidden,
  });

  const entriesByPath = new Map<string, WorkerListEntry>();
  for (const entry of loadedEntries) {
    entriesByPath.set(entry.path, {
      ...entry,
      contentLoaded: true,
    });
  }

  for (const relPath of snapshot.skippedBinaryPaths) {
    if (matchesListPath(relPath) && !entriesByPath.has(relPath)) {
      entriesByPath.set(relPath, {
        path: relPath,
        kind: classifyListEntryKind(relPath),
        depth: pathDepth(relPath),
        chars: null,
        bytes: null,
        description: null,
        contentLoaded: false,
        isBinary: true,
      });
    }
  }

  for (const relPath of snapshot.skippedOversizedPaths) {
    if (matchesListPath(relPath) && !entriesByPath.has(relPath)) {
      entriesByPath.set(relPath, {
        path: relPath,
        kind: classifyListEntryKind(relPath),
        depth: pathDepth(relPath),
        chars: null,
        bytes: null,
        description: null,
        contentLoaded: false,
      });
    }
  }

  const entries = [...entriesByPath.values()].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );

  const text =
    entries.length === 0
      ? `No matching files in ${params.props.repoFullName}@${branch}.`
      : entries
          .map((e) => {
            if (!e.contentLoaded) {
              return e.isBinary
                ? `${e.path} [${e.kind}, binary]`
                : `${e.path} [${e.kind}, content omitted — use \`read\` to inspect]`;
            }
            return e.description !== null
              ? `${e.path} [${e.kind}, ${e.chars} chars] — ${e.description}`
              : `${e.path} [${e.kind}, ${e.chars} chars]`;
          })
          .join("\n");

  return toolOk(text, {
    repo: params.props.repoFullName,
    branch,
    headOid: snapshot.headOid,
    isEmpty: snapshot.isEmpty,
    count: entries.length,
    entries,
    truncated: snapshot.truncated,
    skippedBinaryPaths: snapshot.skippedBinaryPaths,
    skippedOversizedPaths: snapshot.skippedOversizedPaths,
  });
}

async function handleDoctorTool(params: {
  readonly args: Record<string, unknown>;
  readonly props: OAuthGrantProps;
  readonly accessToken: string;
  readonly github: GitHubClient;
}): Promise<ToolCallResult> {
  const branch = resolveBranchArg(
    params.args.branch,
    params.props.defaultBranch,
  );
  const snapshot = await loadSplitRepoSnapshot({
    github: params.github,
    accessToken: params.accessToken,
    owner: params.props.repoOwner,
    repo: params.props.repoName,
    branch,
  });

  const report = runDoctor(buildSplitValidationTree(snapshot));
  const lines = [
    `Doctor (${params.props.repoFullName}@${branch}): ${report.ok ? "OK" : "FAILED"}`,
    `Core budget: ${report.rootChars}/${report.rootMaxChars} chars (~${report.rootTokensEst} tokens), ${report.rootFileCount} root files, ${report.contentFileCount} total content files.`,
  ];
  if (report.errors.length > 0) {
    lines.push("Errors:");
    for (const err of report.errors) {
      lines.push(`- ${err}`);
    }
  }
  if (report.warnings.length > 0) {
    lines.push("Warnings:");
    for (const warn of report.warnings) {
      lines.push(`- ${warn}`);
    }
  }

  return toolOk(lines.join("\n"), {
    repo: params.props.repoFullName,
    branch,
    headOid: snapshot.headOid,
    isEmpty: snapshot.isEmpty,
    truncated: snapshot.truncated,
    skippedOversizedPaths: snapshot.skippedMemoryOversizedPaths,
    report,
  });
}

async function handleInitTool(params: {
  readonly args: Record<string, unknown>;
  readonly props: OAuthGrantProps;
  readonly accessToken: string;
  readonly github: GitHubClient;
}): Promise<ToolCallResult> {
  const includeReadme =
    parseOptionalBoolean(params.args.include_readme, "include_readme") ?? true;
  const branch = resolveBranchArg(
    params.args.branch,
    params.props.defaultBranch,
  );

  const snapshot = await loadSplitRepoSnapshot({
    github: params.github,
    accessToken: params.accessToken,
    owner: params.props.repoOwner,
    repo: params.props.repoName,
    branch,
  });

  const existingKeys = Object.keys(snapshot.memoryTree);
  // If an empty-repo bootstrap commit wrote only `.memfs.config.json` and the
  // follow-up scaffold commit failed transiently, allow retrying `init` to finish.
  const isPartialBootstrap =
    !snapshot.isEmpty &&
    !snapshot.truncated &&
    existingKeys.length === 1 &&
    existingKeys[0] === MEMFS_CONFIG_PATH &&
    snapshot.skillPaths.length === 0 &&
    snapshot.skippedMemoryBinaryPaths.length === 0 &&
    snapshot.skippedMemoryOversizedPaths.length === 0;

  if (
    !snapshot.isEmpty &&
    !isPartialBootstrap &&
    (Object.hasOwn(snapshot.memoryTree, MEMFS_CONFIG_PATH) ||
      Object.hasOwn(snapshot.memoryTree, MEMORY_INDEX_FILENAME) ||
      snapshot.skippedMemoryOversizedPaths.includes(MEMFS_CONFIG_PATH) ||
      snapshot.skippedMemoryOversizedPaths.includes(MEMORY_INDEX_FILENAME) ||
      snapshot.skippedMemoryBinaryPaths.includes(MEMFS_CONFIG_PATH) ||
      snapshot.skippedMemoryBinaryPaths.includes(MEMORY_INDEX_FILENAME))
  ) {
    return toolError(
      `Repository ${params.props.repoFullName}@${branch} is already initialized with MemFS v2 (${MEMFS_CONFIG_PATH} or ${MEMORY_INDEX_FILENAME} already exists).`,
      {
        code: "ALREADY_INITIALIZED",
        repo: params.props.repoFullName,
        branch,
        headOid: snapshot.headOid,
      },
    );
  }

  const scaffold = buildInitScaffold({
    repoName: params.props.repoName,
    includeReadme,
  });
  const sortedScaffoldPaths = Object.keys(scaffold).sort();

  if (snapshot.isEmpty || snapshot.headOid === null) {
    if (branch !== params.props.defaultBranch) {
      const defaultProbe = await params.github.readFile(params.accessToken, {
        owner: params.props.repoOwner,
        repo: params.props.repoName,
        branch: params.props.defaultBranch,
        path: MEMORY_INDEX_FILENAME,
      });
      if (defaultProbe.headOid !== null) {
        return toolError(
          `Branch ${branch} does not exist on ${params.props.repoFullName} (default branch ${params.props.defaultBranch} already has commits).`,
          {
            code: "BRANCH_NOT_FOUND",
            repo: params.props.repoFullName,
            branch,
            defaultBranch: params.props.defaultBranch,
          },
        );
      }
    }

    const configContent = scaffold[MEMFS_CONFIG_PATH];
    if (configContent === undefined) {
      throw new Error("Scaffold missing .memfs.config.json");
    }
    const bootstrap = await params.github.initializeEmptyRepo(
      params.accessToken,
      {
        owner: params.props.repoOwner,
        repo: params.props.repoName,
        branch,
        path: MEMFS_CONFIG_PATH,
        content: configContent,
        message: "chore(memfs): initialize memory repository",
      },
    );

    const remaining: FileWrite[] = [];
    for (const relPath of sortedScaffoldPaths) {
      if (relPath === MEMFS_CONFIG_PATH) {
        continue;
      }
      const content = scaffold[relPath];
      if (content !== undefined) {
        remaining.push({ path: relPath, content });
      }
    }

    const commit = await params.github.createSignedCommit(params.accessToken, {
      owner: params.props.repoOwner,
      repo: params.props.repoName,
      branch,
      expectedHeadOid: bootstrap.oid,
      headline: "feat(memfs): scaffold Letta MemFS v2 layout",
      additions: remaining,
      deletions: [],
    });

    return toolOk(
      `Initialized MemFS v2 repository ${params.props.repoFullName}@${branch} at ${commit.oid} (${commit.signatureState}) with ${sortedScaffoldPaths.length} files.\n${commit.url}`,
      {
        initialized: true,
        repo: params.props.repoFullName,
        branch,
        oid: commit.oid,
        url: commit.url,
        verified: commit.verified,
        signatureState: commit.signatureState,
        filesCreated: sortedScaffoldPaths,
      },
    );
  }

  if (snapshot.truncated || snapshot.skippedMemoryOversizedPaths.length > 0) {
    return toolError(
      "Repository snapshot is incomplete (truncated or contains oversized files); refusing to initialize.",
      {
        code: snapshot.truncated ? "SNAPSHOT_TRUNCATED" : "SNAPSHOT_INCOMPLETE",
        repo: params.props.repoFullName,
        branch,
        headOid: snapshot.headOid,
        skippedOversizedPaths: snapshot.skippedMemoryOversizedPaths,
      },
    );
  }

  const skippedBinarySet = new Set(snapshot.skippedMemoryBinaryPaths);
  const writes: FileWrite[] = [];
  for (const relPath of sortedScaffoldPaths) {
    if (
      Object.hasOwn(snapshot.memoryTree, relPath) ||
      skippedBinarySet.has(relPath)
    ) {
      continue;
    }
    const content = scaffold[relPath];
    if (content !== undefined) {
      writes.push({ path: relPath, content });
    }
  }

  const plan = planCommit(buildSplitValidationTree(snapshot), {
    writes,
    allowConfigChange: true,
  });

  if (!plan.ok) {
    return toolError(
      `Cannot initialize repository because existing files violate MemFS v2 invariants:\n${plan.errors.map((e) => `- ${e}`).join("\n")}`,
      {
        code: "VALIDATION_FAILED",
        repo: params.props.repoFullName,
        branch,
        headOid: snapshot.headOid,
        errors: plan.errors,
        doctor: plan.doctor,
      },
    );
  }

  const nextNonSkillBytes = computeNonSkillBytes(plan.nextTree);
  if (nextNonSkillBytes > MAX_SNAPSHOT_TOTAL_BYTES) {
    return toolError(
      `Initializing MemFS v2 would exceed maximum ${MAX_SNAPSHOT_TOTAL_BYTES}-byte non-skill snapshot limit (${nextNonSkillBytes} bytes).`,
      {
        code: "SNAPSHOT_TOO_LARGE",
        repo: params.props.repoFullName,
        branch,
        headOid: snapshot.headOid,
        totalBytes: nextNonSkillBytes,
        maxBytes: MAX_SNAPSHOT_TOTAL_BYTES,
      },
    );
  }

  const commit = await params.github.createSignedCommit(params.accessToken, {
    owner: params.props.repoOwner,
    repo: params.props.repoName,
    branch,
    expectedHeadOid: snapshot.headOid,
    headline: "feat(memfs): scaffold Letta MemFS v2 layout",
    additions: plan.additions,
    deletions: [],
  });

  const filesCreated = plan.additions.map((a) => a.path);
  return toolOk(
    `Initialized MemFS v2 layout on ${params.props.repoFullName}@${branch} at ${commit.oid} (${commit.signatureState}) with ${filesCreated.length} files.\n${commit.url}`,
    {
      initialized: true,
      repo: params.props.repoFullName,
      branch,
      oid: commit.oid,
      url: commit.url,
      verified: commit.verified,
      signatureState: commit.signatureState,
      filesCreated,
    },
  );
}

async function handleTagBackupTool(params: {
  readonly args: Record<string, unknown>;
  readonly props: OAuthGrantProps;
  readonly accessToken: string;
  readonly github: GitHubClient;
  readonly now: () => number;
}): Promise<ToolCallResult> {
  const branch = resolveBranchArg(
    params.args.branch,
    params.props.defaultBranch,
  );

  let tagName: string;
  if (params.args.tag_name === undefined) {
    tagName = formatUtcBackupTag(params.now());
  } else if (typeof params.args.tag_name === "string") {
    const trimmed = params.args.tag_name.trim();
    if (trimmed.length === 0 || !isValidGitRefName(trimmed)) {
      throw new InvalidParamsError(
        `Invalid Git tag name: ${JSON.stringify(params.args.tag_name)}`,
      );
    }
    tagName = trimmed;
  } else {
    throw new InvalidParamsError("`tag_name` must be a string.");
  }

  let targetOid: string;
  if (params.args.target_oid !== undefined) {
    if (
      typeof params.args.target_oid !== "string" ||
      !GIT_OID_RE.test(params.args.target_oid.trim())
    ) {
      throw new InvalidParamsError(
        "`target_oid` must be a 40-character hexadecimal Git commit OID.",
      );
    }
    targetOid = params.args.target_oid.trim();
  } else {
    const probe = await params.github.readFile(params.accessToken, {
      owner: params.props.repoOwner,
      repo: params.props.repoName,
      branch,
      path: MEMORY_INDEX_FILENAME,
    });
    if (probe.headOid === null) {
      return toolError(
        `Branch ${branch} has no commits yet to tag in ${params.props.repoFullName}.`,
        {
          code: "EMPTY_REPOSITORY",
          repo: params.props.repoFullName,
          branch,
        },
      );
    }
    targetOid = probe.headOid;
  }

  const created = await params.github.createBackupTag(params.accessToken, {
    owner: params.props.repoOwner,
    repo: params.props.repoName,
    tagName,
    targetOid,
  });

  return toolOk(
    `Created backup tag ${created.ref} at ${created.targetOid} in ${params.props.repoFullName}.`,
    {
      created: true,
      repo: params.props.repoFullName,
      branch,
      ref: created.ref,
      tagName: created.tagName,
      targetOid: created.targetOid,
    },
  );
}

async function revokeExpiredGrantBestEffort(
  env: WorkerEnv,
  ctx: OAuthResourceContext<OAuthGrantProps>,
): Promise<void> {
  if (env.OAUTH_PROVIDER === undefined) {
    return;
  }
  try {
    const summary = await env.OAUTH_PROVIDER.unwrapToken(ctx.auth.token);
    if (summary !== null) {
      await env.OAUTH_PROVIDER.revokeGrant(summary.grantId, summary.userId);
    }
  } catch {
    // Best-effort cleanup; the 401 Bearer challenge still forces client re-auth.
  }
}

function buildExpiredGitHubBearerResponse(env: WorkerEnv): Response {
  const mcpOrigin = resolveOrigin(env.MCP_ORIGIN, DEFAULT_MCP_ORIGIN);
  const metadataUrl = `${mcpOrigin}/.well-known/oauth-protected-resource/mcp`;
  return new Response(
    JSON.stringify({
      error: "invalid_token",
      error_description:
        "GitHub authorization expired or was revoked; please re-authorize Lasting Trace.",
    }),
    {
      status: 401,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "WWW-Authenticate": `Bearer error="invalid_token", error_description="GitHub authorization expired or was revoked", resource_metadata="${metadataUrl}"`,
      },
    },
  );
}

/**
 * Create the stateless Streamable HTTP `/mcp` handler wiring all 8 MemFS v2 MCP tools
 * (`boot`, `read`, `commit`, `search`, `list`, `doctor`, `init`, `tag_backup`) onto
 * `@lasting-trace/memfs`, `GitHubClient`, and the shared `EncryptedTokenStore`.
 */
export function createMcpHandler(
  deps: McpHandlerDependencies = {},
): McpApiHandler {
  const createGitHubClient =
    deps.createGitHubClient ?? defaultCreateGitHubClient;
  const now = deps.now ?? (() => Date.now());
  const getTokenStore = deps.getTokenStore ?? createTokenStoreResolver(now);

  return {
    async fetch(
      request: Request,
      env: WorkerEnv,
      ctx: OAuthResourceContext<OAuthGrantProps>,
    ): Promise<Response> {
      if (request.method !== "POST") {
        return new Response("Method Not Allowed", {
          status: 405,
          headers: {
            Allow: "POST, OPTIONS",
            "Cache-Control": "no-store",
          },
        });
      }

      // Check protocol version header if supplied
      const headerProtocolVersion = request.headers
        .get("MCP-Protocol-Version")
        ?.trim();
      const responseProtocolVersion =
        headerProtocolVersion !== undefined && headerProtocolVersion.length > 0
          ? headerProtocolVersion
          : MCP_PROTOCOL_VERSION;
      if (
        headerProtocolVersion !== undefined &&
        headerProtocolVersion.length > 0 &&
        !SUPPORTED_MCP_PROTOCOL_VERSIONS.has(headerProtocolVersion)
      ) {
        return jsonRpcErrorResponse(
          null,
          -32600,
          `Unsupported MCP-Protocol-Version: ${headerProtocolVersion}`,
          400,
          MCP_PROTOCOL_VERSION,
        );
      }

      if (!acceptsJsonResponse(request.headers.get("Accept"))) {
        return new Response("Not Acceptable: application/json required.", {
          status: 406,
          headers: { "Cache-Control": "no-store" },
        });
      }

      if (!isJsonContentType(request.headers.get("Content-Type"))) {
        return new Response(
          "Unsupported Media Type: Content-Type must be application/json.",
          {
            status: 415,
            headers: { "Cache-Control": "no-store" },
          },
        );
      }

      // Free-tier-safe per-user rate limiting via Workers Rate Limiting binding (0 KV writes)
      if (env.MCP_RATE_LIMITER !== undefined) {
        const outcome = await env.MCP_RATE_LIMITER.limit({
          key: `user:${ctx.props.githubUserId}`,
        });
        if (!outcome.success) {
          return jsonRpcErrorResponse(
            null,
            -32029,
            "Rate limit exceeded; please retry shortly.",
            429,
            responseProtocolVersion,
            { "Retry-After": "60" },
          );
        }
      }

      let rawBody: string;
      try {
        rawBody = await readLimitedUtf8Body(request, MAX_MCP_REQUEST_BYTES);
      } catch (err) {
        if (err instanceof PayloadTooLargeError) {
          return jsonRpcErrorResponse(
            null,
            -32600,
            `Request payload exceeds maximum limit of ${MAX_MCP_REQUEST_BYTES} bytes.`,
            413,
            responseProtocolVersion,
          );
        }
        return jsonRpcErrorResponse(
          null,
          -32700,
          "Parse error: invalid UTF-8 request payload.",
          400,
          responseProtocolVersion,
        );
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        return jsonRpcErrorResponse(
          null,
          -32700,
          "Parse error: invalid JSON.",
          400,
          responseProtocolVersion,
        );
      }

      if (!isPlainRecord(parsed) || parsed.jsonrpc !== "2.0") {
        return jsonRpcErrorResponse(
          null,
          -32600,
          "Invalid Request: expected a single JSON-RPC 2.0 object.",
          400,
          responseProtocolVersion,
        );
      }

      // Client JSON-RPC response payloads receive 202 Accepted per MCP Streamable HTTP
      if (
        typeof parsed.method !== "string" &&
        ("result" in parsed || "error" in parsed)
      ) {
        return new Response(null, {
          status: 202,
          headers: {
            "Cache-Control": "no-store",
            "MCP-Protocol-Version": responseProtocolVersion,
          },
        });
      }

      if (typeof parsed.method !== "string" || parsed.method.length === 0) {
        return jsonRpcErrorResponse(
          null,
          -32600,
          "Invalid Request: missing method.",
          400,
          responseProtocolVersion,
        );
      }

      const hasId = "id" in parsed && parsed.id !== undefined;
      let requestId: string | number | undefined;
      if (hasId) {
        if (
          typeof parsed.id === "string" ||
          (typeof parsed.id === "number" && Number.isFinite(parsed.id))
        ) {
          requestId = parsed.id;
        } else {
          return jsonRpcErrorResponse(
            null,
            -32600,
            "Invalid Request: `id` must be a string or finite number.",
            400,
            responseProtocolVersion,
          );
        }
      }

      const msg: JsonRpcRequest = {
        jsonrpc: "2.0",
        ...(requestId !== undefined ? { id: requestId } : {}),
        method: parsed.method,
        ...(parsed.params !== undefined ? { params: parsed.params } : {}),
      };

      // JSON-RPC notifications (no `id`) return 202 Accepted with empty body
      if (requestId === undefined) {
        return new Response(null, {
          status: 202,
          headers: {
            "Cache-Control": "no-store",
            "MCP-Protocol-Version": responseProtocolVersion,
          },
        });
      }

      if (msg.method === "initialize") {
        const initParams = isPlainRecord(msg.params) ? msg.params : {};
        const clientVersion =
          typeof initParams.protocolVersion === "string"
            ? initParams.protocolVersion.trim()
            : "";
        const negotiatedVersion = SUPPORTED_MCP_PROTOCOL_VERSIONS.has(
          clientVersion,
        )
          ? clientVersion
          : MCP_PROTOCOL_VERSION;

        return jsonRpcResponse(
          {
            jsonrpc: "2.0",
            id: requestId,
            result: {
              protocolVersion: negotiatedVersion,
              capabilities: {
                tools: {
                  listChanged: false,
                },
              },
              serverInfo: {
                name: "lasting-trace",
                title: "Lasting Trace MCP",
                version: WORKER_VERSION,
              },
              instructions: SERVER_INSTRUCTIONS,
            },
          },
          200,
          negotiatedVersion,
        );
      }

      if (msg.method === "ping") {
        return jsonRpcResponse(
          { jsonrpc: "2.0", id: requestId, result: {} },
          200,
          responseProtocolVersion,
        );
      }

      if (msg.method === "tools/list") {
        return jsonRpcResponse(
          {
            jsonrpc: "2.0",
            id: requestId,
            result: {
              tools: MCP_TOOL_DEFINITIONS,
            },
          },
          200,
          responseProtocolVersion,
        );
      }

      if (msg.method === "tools/call") {
        if (!isPlainRecord(msg.params)) {
          return jsonRpcErrorResponse(
            requestId,
            -32602,
            "Invalid params: expected an object with `name` and optional `arguments`.",
            200,
            responseProtocolVersion,
          );
        }

        const toolName = msg.params.name;
        if (typeof toolName !== "string" || !KNOWN_TOOL_NAMES.has(toolName)) {
          return jsonRpcErrorResponse(
            requestId,
            -32602,
            `Unknown tool: ${JSON.stringify(toolName)}`,
            200,
            responseProtocolVersion,
          );
        }

        const rawArgs = msg.params.arguments ?? {};
        if (!isPlainRecord(rawArgs)) {
          return jsonRpcErrorResponse(
            requestId,
            -32602,
            "Invalid params: `arguments` must be a JSON object.",
            200,
            responseProtocolVersion,
          );
        }

        const allowedKeys = TOOL_ALLOWED_KEYS.get(toolName);
        if (allowedKeys !== undefined) {
          try {
            assertAllowedKeys(rawArgs, allowedKeys);
          } catch (err) {
            if (err instanceof InvalidParamsError) {
              return jsonRpcErrorResponse(
                requestId,
                -32602,
                err.message,
                200,
                responseProtocolVersion,
              );
            }
            throw err;
          }
        }

        // Enforce OAuth 2.1 scopes with RFC 6750 / MCP 403 insufficient_scope step-up challenges
        const scopes = new Set(ctx.auth.scope);
        const needsWriteScope =
          toolName === "init" ||
          toolName === "tag_backup" ||
          (toolName === "commit" && rawArgs.dry_run !== true);

        if (needsWriteScope) {
          if (
            !scopes.has(LASTING_TRACE_SCOPE_READ) ||
            !scopes.has(LASTING_TRACE_SCOPE_WRITE)
          ) {
            return insufficientScope(
              ctx.auth,
              [LASTING_TRACE_SCOPE_READ, LASTING_TRACE_SCOPE_WRITE],
              "Write access (memory:write) is required to modify your memory repository.",
            );
          }
        } else if (!scopes.has(LASTING_TRACE_SCOPE_READ)) {
          return insufficientScope(
            ctx.auth,
            [LASTING_TRACE_SCOPE_READ],
            "Read access (memory:read) is required to read your memory repository.",
          );
        }

        const github = createGitHubClient(env);
        let accessToken: string;
        try {
          accessToken = await resolveGitHubAccessToken({
            env,
            props: ctx.props,
            github,
            getTokenStore,
          });
        } catch (err) {
          if (err instanceof GitHubAuthExpiredError) {
            await revokeExpiredGrantBestEffort(env, ctx);
            return buildExpiredGitHubBearerResponse(env);
          }
          if (err instanceof GitHubApiError) {
            return jsonRpcResponse(
              {
                jsonrpc: "2.0",
                id: requestId,
                result: formatGitHubErrorForTool(err),
              },
              200,
              responseProtocolVersion,
            );
          }
          throw err;
        }

        try {
          let result: ToolCallResult;
          switch (toolName) {
            case "boot":
              result = await handleBootTool({
                args: rawArgs,
                props: ctx.props,
                accessToken,
                github,
              });
              break;
            case "read":
              result = await handleReadTool({
                args: rawArgs,
                props: ctx.props,
                accessToken,
                github,
              });
              break;
            case "commit":
              result = await handleCommitTool({
                args: rawArgs,
                props: ctx.props,
                accessToken,
                github,
              });
              break;
            case "search":
              result = await handleSearchTool({
                args: rawArgs,
                props: ctx.props,
                accessToken,
                github,
              });
              break;
            case "list":
              result = await handleListTool({
                args: rawArgs,
                props: ctx.props,
                accessToken,
                github,
              });
              break;
            case "doctor":
              result = await handleDoctorTool({
                args: rawArgs,
                props: ctx.props,
                accessToken,
                github,
              });
              break;
            case "init":
              result = await handleInitTool({
                args: rawArgs,
                props: ctx.props,
                accessToken,
                github,
              });
              break;
            case "tag_backup":
              result = await handleTagBackupTool({
                args: rawArgs,
                props: ctx.props,
                accessToken,
                github,
                now,
              });
              break;
            default:
              return jsonRpcErrorResponse(
                requestId,
                -32602,
                `Unknown tool: ${toolName}`,
                200,
                responseProtocolVersion,
              );
          }

          return jsonRpcResponse(
            { jsonrpc: "2.0", id: requestId, result },
            200,
            responseProtocolVersion,
          );
        } catch (err) {
          if (err instanceof InvalidParamsError) {
            return jsonRpcErrorResponse(
              requestId,
              -32602,
              err.message,
              200,
              responseProtocolVersion,
            );
          }
          if (err instanceof GitHubApiError) {
            return jsonRpcResponse(
              {
                jsonrpc: "2.0",
                id: requestId,
                result: formatGitHubErrorForTool(err),
              },
              200,
              responseProtocolVersion,
            );
          }
          throw err;
        }
      }

      return jsonRpcErrorResponse(
        requestId,
        -32601,
        `Method not found: ${msg.method}`,
        200,
        responseProtocolVersion,
      );
    },
  };
}
