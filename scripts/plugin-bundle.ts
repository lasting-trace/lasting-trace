import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { deflateRawSync, inflateRawSync } from "node:zlib";

export const ANTIGRAVITY_PLUGIN_SCHEMA_URL =
  "https://antigravity.google/schemas/v1/plugin.json" as const;

const KEBAB_CASE_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

const RESERVED_BRAND_PREFIXES = [
  "antigravity",
  "gemini",
  "claude",
  "cursor",
] as const;

const FORBIDDEN_DISPLAY_NAME_SUFFIXES = ["plugin", "mcp"] as const;

const ALLOWED_MANIFEST_KEYS: ReadonlySet<string> = new Set([
  "$schema",
  "name",
  "displayName",
  "description",
  "version",
  "disabled",
  "logo",
  "suggestedPrompts",
  "skills",
  "author",
  "homepage",
  "repository",
  "license",
  "keywords",
  "extensions",
]);

const ALLOWED_AUTHOR_KEYS: ReadonlySet<string> = new Set([
  "name",
  "email",
  "url",
]);

const ALLOWED_LOGO_EXTENSIONS: ReadonlySet<string> = new Set([
  ".svg",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
]);

const ALLOWED_MCP_SERVER_KEYS: ReadonlySet<string> = new Set([
  "command",
  "serverUrl",
  "url",
  "args",
  "env",
  "cwd",
  "headers",
  "authProviderType",
  "oauth",
  "disabled",
  "enabledTools",
  "disabledTools",
  "tools",
  "timeoutSeconds",
  "variables",
]);

const ALLOWED_MCP_TOOL_KEYS: ReadonlySet<string> = new Set([
  "eager",
  "background",
]);

const ALLOWED_SKILL_FRONTMATTER_KEYS: ReadonlySet<string> = new Set([
  "name",
  "description",
  "disable-model-invocation",
  "license",
  "compatibility",
]);

const ALLOWED_AGENT_FRONTMATTER_KEYS: ReadonlySet<string> = new Set([
  "name",
  "description",
  "mainAgent",
  "subagent",
  "model",
  "tools",
  "commandExecutionPolicy",
  "skills",
  "inheritMcp",
  "inheritCustomizations",
]);

const ALLOWED_AGENT_MODELS: ReadonlySet<string> = new Set([
  "inherit",
  "flash_lite",
  "flash",
  "pro",
]);

const ALLOWED_COMMAND_EXECUTION_POLICIES: ReadonlySet<string> = new Set([
  "off",
  "auto",
  "eager",
  "sandbox",
]);

const ALLOWED_RULE_FRONTMATTER_KEYS: ReadonlySet<string> = new Set([
  "trigger",
  "globs",
  "description",
]);

const ALLOWED_RULE_TRIGGERS: ReadonlySet<string> = new Set([
  "always_on",
  "model_decision",
  "glob",
  "manual",
]);

const DISALLOWED_BASENAMES: ReadonlySet<string> = new Set([
  ".DS_Store",
  "Thumbs.db",
  "desktop.ini",
]);

const DISALLOWED_ROOT_FILES: ReadonlySet<string> = new Set([
  ".mcp.json",
  "mcp.json",
  "AGENTS.md",
  "GEMINI.md",
  "package.json",
  "tsconfig.json",
  "bun.lock",
  "bunfig.toml",
  "moon.yml",
  "wrangler.jsonc",
]);

const ALLOWED_ROOT_FILES: ReadonlySet<string> = new Set([
  "plugin.json",
  "README.md",
  "mcp_config.json",
  "hooks.json",
]);

const ALLOWED_TOP_LEVEL_DIRS: ReadonlySet<string> = new Set([
  "assets",
  "scripts",
  "skills",
  "agents",
  "rules",
]);

const PNG_SIGNATURE = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

export type PluginFindingSeverity = "error" | "warning";

export interface PluginFinding {
  readonly severity: PluginFindingSeverity;
  readonly file: string;
  readonly message: string;
}

export interface PluginManifestSummary {
  readonly name: string;
  readonly displayName?: string;
  readonly version?: string;
  readonly logo?: string;
}

export interface ValidatePluginOptions {
  readonly expectedMcpEndpoint?: string;
  readonly knownToolNames?: ReadonlySet<string>;
  readonly expectedVersion?: string;
  readonly forbidHooks?: boolean;
  readonly forbidMcpVariables?: boolean;
  readonly requireMarketplaceFields?: boolean;
}

export interface PluginValidationResult {
  readonly ok: boolean;
  readonly errors: readonly PluginFinding[];
  readonly warnings: readonly PluginFinding[];
  readonly findings: readonly PluginFinding[];
  readonly manifest: PluginManifestSummary | null;
  readonly files: readonly string[];
}

export type FrontmatterValue = string | boolean | readonly string[];

export interface ParsedFrontmatterResult {
  readonly hasFrontmatter: boolean;
  readonly data: Readonly<Record<string, FrontmatterValue>>;
  readonly body: string;
  readonly error: string | null;
}

export interface ZipInputEntry {
  readonly archivePath: string;
  readonly data: Uint8Array;
  readonly executable?: boolean;
}

export interface ZipEntryInfo {
  readonly path: string;
  readonly data: Uint8Array;
  readonly compressionMethod: number;
  readonly crc32: number;
  readonly unixMode: number;
}

export interface PackagePluginOptions extends ValidatePluginOptions {
  readonly pluginDir: string;
  readonly outputZipPath: string;
  readonly writeSha256?: boolean;
}

export interface PackagePluginResult {
  readonly outputZipPath: string;
  readonly sha256Path: string | null;
  readonly sha256: string;
  readonly byteLength: number;
  readonly entryPaths: readonly string[];
  readonly validation: PluginValidationResult;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function parseYamlScalar(raw: string): string | boolean {
  const trimmed = raw.trim();
  if (trimmed === "true") {
    return true;
  }
  if (trimmed === "false") {
    return false;
  }
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replace(/\\(["\\nrt])/g, (_match, ch: string) => {
        switch (ch) {
          case "n":
            return "\n";
          case "r":
            return "\r";
          case "t":
            return "\t";
          default:
            return ch;
        }
      });
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

/**
 * Parse YAML frontmatter used in Antigravity SKILL.md, agents/*.md, and rules/*.md files.
 * Supports scalar strings/booleans, folded/literal block scalars (`>`, `>-`, `|`, `|-`),
 * and simple block arrays (`- item`) as well as inline arrays (`[a, b]`).
 */
export function parseYamlFrontmatter(text: string): ParsedFrontmatterResult {
  if (!text.startsWith("---\n") && !text.startsWith("---\r\n")) {
    return { hasFrontmatter: false, data: {}, body: text, error: null };
  }

  const lines = text.split(/\r?\n/);
  let endIdx = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i]?.trim() === "---") {
      endIdx = i;
      break;
    }
  }

  if (endIdx === -1) {
    return {
      hasFrontmatter: true,
      data: {},
      body: text,
      error: "Unclosed YAML frontmatter delimiter '---'.",
    };
  }

  const data = Object.create(null) as Record<string, FrontmatterValue>;
  let i = 1;
  while (i < endIdx) {
    const rawLine = lines[i] ?? "";
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) {
      i += 1;
      continue;
    }
    if (/^\s/.test(rawLine)) {
      return {
        hasFrontmatter: true,
        data: {},
        body: text,
        error: `Unexpected indentation on frontmatter line ${i + 1}.`,
      };
    }

    const colonIdx = rawLine.indexOf(":");
    if (colonIdx === -1) {
      return {
        hasFrontmatter: true,
        data: {},
        body: text,
        error: `Malformed frontmatter line ${i + 1}: ${JSON.stringify(rawLine)}.`,
      };
    }

    const key = rawLine.slice(0, colonIdx).trim();
    const rawVal = rawLine.slice(colonIdx + 1).trim();
    if (key.length === 0) {
      return {
        hasFrontmatter: true,
        data: {},
        body: text,
        error: `Empty frontmatter key on line ${i + 1}.`,
      };
    }
    if (Object.hasOwn(data, key)) {
      return {
        hasFrontmatter: true,
        data: {},
        body: text,
        error: `Duplicate frontmatter key '${key}' on line ${i + 1}.`,
      };
    }

    // Block scalar (>- / > / |- / |)
    if (
      rawVal === ">" ||
      rawVal === ">-" ||
      rawVal === "|" ||
      rawVal === "|-"
    ) {
      const folded = rawVal.startsWith(">");
      const blockLines: string[] = [];
      let indentWidth: number | null = null;
      i += 1;
      while (i < endIdx) {
        const nextLine = lines[i] ?? "";
        if (nextLine.trim().length === 0) {
          blockLines.push("");
          i += 1;
          continue;
        }
        const match = /^(\s+)/.exec(nextLine);
        if (match === null) {
          break;
        }
        const leading = match[1]?.length ?? 0;
        if (indentWidth === null) {
          indentWidth = leading;
        }
        if (leading < indentWidth) {
          break;
        }
        blockLines.push(nextLine.slice(indentWidth));
        i += 1;
      }
      while (
        blockLines.length > 0 &&
        blockLines[blockLines.length - 1] === ""
      ) {
        blockLines.pop();
      }
      if (folded) {
        const paragraphs: string[] = [];
        let current: string[] = [];
        for (const bl of blockLines) {
          if (bl.trim().length === 0) {
            if (current.length > 0) {
              paragraphs.push(current.join(" "));
              current = [];
            }
          } else {
            current.push(bl.trim());
          }
        }
        if (current.length > 0) {
          paragraphs.push(current.join(" "));
        }
        data[key] = paragraphs.join("\n\n");
      } else {
        data[key] = blockLines.join("\n");
      }
      continue;
    }

    // Inline flow array: [a, b]
    if (rawVal.startsWith("[") && rawVal.endsWith("]")) {
      const inner = rawVal.slice(1, -1).trim();
      if (inner.length === 0) {
        data[key] = [];
      } else {
        data[key] = inner
          .split(",")
          .map((item) => String(parseYamlScalar(item)));
      }
      i += 1;
      continue;
    }

    // Block array under `key:`
    if (rawVal.length === 0) {
      const items: string[] = [];
      i += 1;
      while (i < endIdx) {
        const nextLine = lines[i] ?? "";
        const nextTrimmed = nextLine.trim();
        if (nextTrimmed.length === 0 || nextTrimmed.startsWith("#")) {
          i += 1;
          continue;
        }
        const listMatch = /^\s*-\s+(.*)$/.exec(nextLine);
        if (listMatch === null) {
          break;
        }
        items.push(String(parseYamlScalar(listMatch[1] ?? "")));
        i += 1;
      }
      data[key] = items;
      continue;
    }

    data[key] = parseYamlScalar(rawVal);
    i += 1;
  }

  const body = lines
    .slice(endIdx + 1)
    .join("\n")
    .replace(/^\n+/, "");

  return { hasFrontmatter: true, data, body, error: null };
}

function isSafeRelativePosixPath(relPath: string): boolean {
  if (
    relPath.length === 0 ||
    relPath.startsWith("/") ||
    relPath.includes("\\")
  ) {
    return false;
  }
  const segments = relPath.split("/");
  return segments.every((seg) => seg.length > 0 && seg !== "." && seg !== "..");
}

function isHttpsUrl(
  raw: string,
  options?: { allowCredentials?: boolean },
): boolean {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") {
    return false;
  }
  if (
    options?.allowCredentials !== true &&
    (parsed.username !== "" || parsed.password !== "")
  ) {
    return false;
  }
  return parsed.hostname.length > 0;
}

function validateAllowedRelativePath(
  relPath: string,
  options: ValidatePluginOptions,
  addFinding: (
    severity: PluginFindingSeverity,
    file: string,
    message: string,
  ) => void,
): void {
  const segments = relPath.split("/");
  const top = segments[0] ?? "";
  const base = segments[segments.length - 1] ?? "";

  if (DISALLOWED_BASENAMES.has(base) || base.endsWith(".swp")) {
    addFinding(
      "error",
      relPath,
      `OS or editor temporary file '${base}' must not exist inside plugin bundle.`,
    );
    return;
  }

  if (segments.includes(".git") || segments.includes("node_modules")) {
    addFinding(
      "error",
      relPath,
      "Repository metadata or node_modules must not exist inside plugin bundle.",
    );
    return;
  }

  if (/\.(test|spec)\.[cm]?[jt]sx?$/i.test(base)) {
    addFinding(
      "error",
      relPath,
      "Test files must not live inside the plugin bundle.",
    );
    return;
  }

  if (segments.length === 1) {
    if (DISALLOWED_ROOT_FILES.has(top)) {
      addFinding(
        "warning",
        relPath,
        `Disallowed or shadowed root file '${top}' triggers agy plugin validate --strict warnings.`,
      );
      return;
    }
    if (top === "hooks.json" && options.forbidHooks) {
      addFinding(
        "error",
        relPath,
        "hooks.json is forbidden for this remote-only plugin.",
      );
      return;
    }
    if (!ALLOWED_ROOT_FILES.has(top)) {
      addFinding(
        "warning",
        relPath,
        `Unexpected root file '${top}' is ignored by Antigravity plugin loader.`,
      );
    }
    return;
  }

  if (!ALLOWED_TOP_LEVEL_DIRS.has(top)) {
    addFinding(
      "warning",
      relPath,
      `Unexpected top-level directory '${top}/' is ignored by Antigravity plugin loader.`,
    );
    return;
  }

  if (top === "agents") {
    if (
      !(
        (segments.length === 2 && base.endsWith(".md")) ||
        (segments.length === 3 && base === "agent.md")
      )
    ) {
      addFinding(
        "warning",
        relPath,
        "Agent definitions must live at agents/<agent-name>.md or agents/<agent-name>/agent.md.",
      );
    }
    return;
  }

  if (top === "rules") {
    if (segments.length !== 2 || !base.endsWith(".md")) {
      addFinding(
        "warning",
        relPath,
        "Plugin rules must be Markdown files directly under rules/ (for example rules/AGENTS.md or rules/<rule-name>.md).",
      );
    }
    return;
  }

  if (top === "skills") {
    if (segments.length < 3) {
      addFinding(
        "warning",
        relPath,
        "Files under skills/ must belong to a skills/<skill-name>/ subdirectory.",
      );
      return;
    }
    const skillFolder = segments[1] ?? "";
    if (!KEBAB_CASE_RE.test(skillFolder) || skillFolder.length > 64) {
      addFinding(
        "error",
        relPath,
        `Skill folder '${skillFolder}' must be lowercase kebab-case (1-64 chars).`,
      );
    }
    const sub = segments[2] ?? "";
    if (segments.length === 3 && sub !== "SKILL.md") {
      addFinding(
        "warning",
        relPath,
        `Unexpected file directly under skills/${skillFolder}/; place helper resources under scripts/, references/, or assets/.`,
      );
    } else if (
      segments.length > 3 &&
      sub !== "scripts" &&
      sub !== "references" &&
      sub !== "assets"
    ) {
      addFinding(
        "warning",
        relPath,
        `Unexpected subdirectory skills/${skillFolder}/${sub}/; use scripts/, references/, or assets/.`,
      );
    }
  }
}

function validateLogoAsset(
  pluginDir: string,
  logoRelPath: string,
  addFinding: (
    severity: PluginFindingSeverity,
    file: string,
    message: string,
  ) => void,
): void {
  if (!isSafeRelativePosixPath(logoRelPath)) {
    addFinding(
      "error",
      "plugin.json",
      `logo path '${logoRelPath}' must be a relative POSIX path inside the plugin directory.`,
    );
    return;
  }

  const ext = path.posix.extname(logoRelPath).toLowerCase();
  if (!ALLOWED_LOGO_EXTENSIONS.has(ext)) {
    addFinding(
      "warning",
      "plugin.json",
      `logo '${logoRelPath}' uses unsupported extension '${ext}'; expected .svg, .png, .jpg, .jpeg, or .webp.`,
    );
    return;
  }

  const absLogo = path.join(pluginDir, ...logoRelPath.split("/"));
  let bytes: Uint8Array;
  try {
    const stat = lstatSync(absLogo);
    if (!stat.isFile()) {
      addFinding(
        "error",
        "plugin.json",
        `logo '${logoRelPath}' is not a regular file.`,
      );
      return;
    }
    bytes = new Uint8Array(readFileSync(absLogo));
  } catch {
    addFinding(
      "error",
      "plugin.json",
      `logo file '${logoRelPath}' does not exist inside the plugin directory.`,
    );
    return;
  }

  if (bytes.byteLength === 0) {
    addFinding("error", logoRelPath, "Logo asset is empty.");
    return;
  }

  if (ext === ".svg") {
    const svg = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (!/<svg\b/i.test(svg) || !/<\/svg>\s*$/i.test(svg)) {
      addFinding(
        "error",
        logoRelPath,
        "SVG logo must be a complete <svg>...</svg> document.",
      );
      return;
    }
    if (
      /<script\b/i.test(svg) ||
      /<foreignObject\b/i.test(svg) ||
      /\bon[a-z]+\s*=/i.test(svg) ||
      /javascript:/i.test(svg) ||
      /\b(?:xlink:)?href\s*=\s*["']https?:/i.test(svg)
    ) {
      addFinding(
        "error",
        logoRelPath,
        "SVG logo must be purely static (no scripts, event handlers, foreignObject, or external hrefs).",
      );
    }
    const vbMatch = /\bviewBox\s*=\s*["']([^"']+)["']/i.exec(svg);
    if (vbMatch === null) {
      addFinding(
        "warning",
        logoRelPath,
        "SVG logo should declare a square viewBox (e.g. '0 0 256 256').",
      );
    } else {
      const nums = (vbMatch[1] ?? "")
        .trim()
        .split(/[\s,]+/)
        .map((n) => Number(n));
      if (
        nums.length !== 4 ||
        nums.some((n) => !Number.isFinite(n)) ||
        (nums[2] ?? 0) <= 0 ||
        (nums[3] ?? 0) <= 0
      ) {
        addFinding(
          "error",
          logoRelPath,
          `SVG logo has invalid viewBox '${vbMatch[1]}'.`,
        );
      } else if (nums[2] !== nums[3]) {
        addFinding(
          "warning",
          logoRelPath,
          `SVG logo viewBox must be a 1:1 square (got ${nums[2]}x${nums[3]}).`,
        );
      } else if ((nums[2] ?? 0) < 128) {
        addFinding(
          "warning",
          logoRelPath,
          `SVG logo viewBox should be at least 128x128 (got ${nums[2]}x${nums[3]}).`,
        );
      }
    }
    return;
  }

  if (ext === ".png") {
    if (
      bytes.byteLength < 24 ||
      PNG_SIGNATURE.some((b, idx) => bytes[idx] !== b)
    ) {
      addFinding(
        "error",
        logoRelPath,
        "PNG logo does not have a valid PNG header.",
      );
      return;
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const width = view.getUint32(16, false);
    const height = view.getUint32(20, false);
    if (width !== height || width < 128) {
      addFinding(
        "warning",
        logoRelPath,
        `PNG logo must be 1:1 square and >= 128x128px (got ${width}x${height}).`,
      );
    }
  }
}

function validateManifest(
  pluginDir: string,
  options: ValidatePluginOptions,
  addFinding: (
    severity: PluginFindingSeverity,
    file: string,
    message: string,
  ) => void,
): PluginManifestSummary | null {
  const manifestPath = path.join(pluginDir, "plugin.json");
  let rawText: string;
  try {
    rawText = readFileSync(manifestPath, "utf8");
  } catch {
    addFinding(
      "error",
      "plugin.json",
      "Missing required plugin.json manifest.",
    );
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    addFinding("error", "plugin.json", `Invalid JSON in plugin.json: ${msg}`);
    return null;
  }

  if (!isPlainRecord(parsed)) {
    addFinding(
      "error",
      "plugin.json",
      "plugin.json root must be a JSON object.",
    );
    return null;
  }

  for (const key of Object.keys(parsed).sort(compareCodeUnits)) {
    if (!ALLOWED_MANIFEST_KEYS.has(key)) {
      addFinding(
        "error",
        "plugin.json",
        `Unknown property '${key}' violates https://antigravity.google/schemas/v1/plugin.json (additionalProperties: false).`,
      );
    }
  }

  if (
    parsed.$schema !== undefined &&
    parsed.$schema !== ANTIGRAVITY_PLUGIN_SCHEMA_URL
  ) {
    addFinding(
      "warning",
      "plugin.json",
      `$schema should be '${ANTIGRAVITY_PLUGIN_SCHEMA_URL}'.`,
    );
  }

  const name = parsed.name;
  if (typeof name !== "string" || !KEBAB_CASE_RE.test(name)) {
    addFinding(
      "error",
      "plugin.json",
      "name is required and must match lowercase kebab-case (^[a-z0-9]+(-[a-z0-9]+)*$).",
    );
    return null;
  }
  for (const prefix of RESERVED_BRAND_PREFIXES) {
    if (name === prefix || name.startsWith(`${prefix}-`)) {
      addFinding(
        "warning",
        "plugin.json",
        `name '${name}' must not start with reserved prefix '${prefix}'.`,
      );
    }
  }

  const requireMarketplace = options.requireMarketplaceFields !== false;

  const displayName = parsed.displayName;
  if (displayName === undefined) {
    if (requireMarketplace) {
      addFinding(
        "warning",
        "plugin.json",
        "displayName is required for Antigravity Marketplace publishing.",
      );
    }
  } else if (
    typeof displayName !== "string" ||
    displayName.trim().length === 0
  ) {
    addFinding(
      "error",
      "plugin.json",
      "displayName must be a non-empty string.",
    );
  } else {
    const lower = displayName.trim().toLowerCase();
    for (const prefix of RESERVED_BRAND_PREFIXES) {
      if (lower === prefix || lower.startsWith(`${prefix} `)) {
        addFinding(
          "warning",
          "plugin.json",
          `displayName '${displayName}' must not start with '${prefix}'.`,
        );
      }
    }
    for (const suffix of FORBIDDEN_DISPLAY_NAME_SUFFIXES) {
      if (lower === suffix || lower.endsWith(` ${suffix}`)) {
        addFinding(
          "warning",
          "plugin.json",
          `displayName '${displayName}' should omit trailing '${suffix}' suffix.`,
        );
      }
    }
  }

  const description = parsed.description;
  if (description === undefined) {
    if (requireMarketplace) {
      addFinding(
        "warning",
        "plugin.json",
        "description is required for Antigravity Marketplace publishing.",
      );
    }
  } else if (
    typeof description !== "string" ||
    description.trim().length === 0
  ) {
    addFinding(
      "error",
      "plugin.json",
      "description must be a non-empty string.",
    );
  } else if (description.length < 40 || description.length > 240) {
    addFinding(
      "warning",
      "plugin.json",
      `description length (${description.length} chars) is outside concise Marketplace bounds (120-160 chars recommended).`,
    );
  }

  const version = parsed.version;
  if (version === undefined) {
    if (requireMarketplace) {
      addFinding(
        "warning",
        "plugin.json",
        "version is required for Antigravity Marketplace publishing.",
      );
    }
  } else if (typeof version !== "string" || !SEMVER_RE.test(version)) {
    addFinding(
      "error",
      "plugin.json",
      "version must be a valid SemVer string (e.g. '0.1.0').",
    );
  } else if (
    options.expectedVersion !== undefined &&
    version !== options.expectedVersion
  ) {
    addFinding(
      "error",
      "plugin.json",
      `version '${version}' does not match expected version '${options.expectedVersion}'.`,
    );
  }

  if (parsed.disabled !== undefined && typeof parsed.disabled !== "boolean") {
    addFinding("error", "plugin.json", "disabled must be a boolean.");
  }

  const logo = parsed.logo;
  if (logo === undefined) {
    if (requireMarketplace) {
      addFinding(
        "warning",
        "plugin.json",
        "logo is required for Antigravity Marketplace publishing.",
      );
    }
  } else if (typeof logo !== "string" || logo.trim().length === 0) {
    addFinding(
      "error",
      "plugin.json",
      "logo must be a non-empty relative path string.",
    );
  } else {
    validateLogoAsset(pluginDir, logo, addFinding);
  }

  const suggestedPrompts = parsed.suggestedPrompts;
  if (suggestedPrompts !== undefined) {
    if (!Array.isArray(suggestedPrompts)) {
      addFinding(
        "error",
        "plugin.json",
        "suggestedPrompts must be an array of strings.",
      );
    } else {
      if (suggestedPrompts.length > 3) {
        addFinding(
          "error",
          "plugin.json",
          `suggestedPrompts supports at most 3 items (found ${suggestedPrompts.length}).`,
        );
      }
      for (let i = 0; i < suggestedPrompts.length; i += 1) {
        const prompt = suggestedPrompts[i];
        if (typeof prompt !== "string" || !/\S/.test(prompt)) {
          addFinding(
            "error",
            "plugin.json",
            `suggestedPrompts[${i}] must be a non-empty string.`,
          );
        }
      }
    }
  }

  if (parsed.skills !== undefined) {
    const skillDirs = Array.isArray(parsed.skills)
      ? parsed.skills
      : typeof parsed.skills === "string"
        ? [parsed.skills]
        : null;
    if (skillDirs === null) {
      addFinding(
        "error",
        "plugin.json",
        "skills must be a string or array of non-empty strings.",
      );
    } else {
      for (const dir of skillDirs) {
        if (typeof dir !== "string" || !/\S/.test(dir)) {
          addFinding(
            "error",
            "plugin.json",
            "skills entries must be non-empty strings.",
          );
        } else if (dir === "skills" || dir === "./skills") {
          addFinding(
            "warning",
            "plugin.json",
            "Omit 'skills' in plugin.json when using the default skills/ directory.",
          );
        }
      }
    }
  }

  const author = parsed.author;
  if (author === undefined) {
    if (requireMarketplace) {
      addFinding(
        "warning",
        "plugin.json",
        "author is required for Antigravity Marketplace publishing.",
      );
    }
  } else if (typeof author === "string") {
    if (author.trim().length === 0) {
      addFinding("error", "plugin.json", "author string must be non-empty.");
    }
  } else if (isPlainRecord(author)) {
    for (const key of Object.keys(author).sort(compareCodeUnits)) {
      if (!ALLOWED_AUTHOR_KEYS.has(key)) {
        addFinding(
          "error",
          "plugin.json",
          `author.${key} is not allowed by the Antigravity plugin schema.`,
        );
      }
    }
    if (typeof author.name !== "string" || author.name.trim().length === 0) {
      addFinding(
        "error",
        "plugin.json",
        "author.name must be a non-empty string.",
      );
    }
    if (
      author.email !== undefined &&
      (typeof author.email !== "string" || !author.email.includes("@"))
    ) {
      addFinding(
        "error",
        "plugin.json",
        "author.email must be a valid email string.",
      );
    }
    if (
      author.url !== undefined &&
      (typeof author.url !== "string" || !isHttpsUrl(author.url))
    ) {
      addFinding(
        "error",
        "plugin.json",
        "author.url must be a valid https:// URL.",
      );
    }
  } else {
    addFinding(
      "error",
      "plugin.json",
      "author must be a string or { name, email?, url? } object.",
    );
  }

  if (
    parsed.homepage !== undefined &&
    (typeof parsed.homepage !== "string" || !isHttpsUrl(parsed.homepage))
  ) {
    addFinding(
      "error",
      "plugin.json",
      "homepage must be a valid https:// URL.",
    );
  }

  if (
    parsed.repository !== undefined &&
    (typeof parsed.repository !== "string" || !isHttpsUrl(parsed.repository))
  ) {
    addFinding(
      "error",
      "plugin.json",
      "repository must be a valid https:// URL.",
    );
  }

  if (
    parsed.license !== undefined &&
    (typeof parsed.license !== "string" || parsed.license.trim().length === 0)
  ) {
    addFinding(
      "error",
      "plugin.json",
      "license must be a non-empty SPDX string.",
    );
  }

  if (parsed.keywords !== undefined) {
    if (!Array.isArray(parsed.keywords)) {
      addFinding(
        "error",
        "plugin.json",
        "keywords must be an array of lowercase strings.",
      );
    } else {
      for (let i = 0; i < parsed.keywords.length; i += 1) {
        const kw = parsed.keywords[i];
        if (
          typeof kw !== "string" ||
          kw.trim().length === 0 ||
          kw !== kw.toLowerCase()
        ) {
          addFinding(
            "warning",
            "plugin.json",
            `keywords[${i}] should be a non-empty lowercase string.`,
          );
        }
      }
    }
  }

  if (parsed.extensions !== undefined) {
    if (!isPlainRecord(parsed.extensions)) {
      addFinding(
        "error",
        "plugin.json",
        "extensions must be a map of objects.",
      );
    } else {
      for (const [extKey, extVal] of Object.entries(parsed.extensions)) {
        if (!isPlainRecord(extVal)) {
          addFinding(
            "error",
            "plugin.json",
            `extensions.${extKey} must be an object.`,
          );
        }
      }
    }
  }

  return {
    name,
    ...(typeof displayName === "string" ? { displayName } : {}),
    ...(typeof version === "string" ? { version } : {}),
    ...(typeof logo === "string" ? { logo } : {}),
  };
}

function validateMcpConfig(
  pluginDir: string,
  options: ValidatePluginOptions,
  addFinding: (
    severity: PluginFindingSeverity,
    file: string,
    message: string,
  ) => void,
): void {
  const mcpConfigPath = path.join(pluginDir, "mcp_config.json");
  let rawText: string;
  try {
    rawText = readFileSync(mcpConfigPath, "utf8");
  } catch {
    if (options.expectedMcpEndpoint !== undefined) {
      addFinding(
        "error",
        "mcp_config.json",
        "Missing required mcp_config.json.",
      );
    }
    return;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    addFinding(
      "error",
      "mcp_config.json",
      `Invalid JSON in mcp_config.json: ${msg}`,
    );
    return;
  }

  if (!isPlainRecord(parsed)) {
    addFinding(
      "error",
      "mcp_config.json",
      "mcp_config.json root must be a JSON object.",
    );
    return;
  }

  for (const key of Object.keys(parsed).sort(compareCodeUnits)) {
    if (key !== "mcpServers") {
      addFinding(
        "error",
        "mcp_config.json",
        `Unexpected top-level property '${key}' (only 'mcpServers' is allowed; declare variables inside mcpServers.<server>.variables).`,
      );
    }
  }

  if (!isPlainRecord(parsed.mcpServers)) {
    addFinding(
      "error",
      "mcp_config.json",
      "mcp_config.json must define an 'mcpServers' object.",
    );
    return;
  }

  const serverEntries = Object.entries(parsed.mcpServers);
  if (serverEntries.length === 0) {
    addFinding("warning", "mcp_config.json", "mcpServers is empty.");
    return;
  }

  let matchedExpectedEndpoint = false;

  for (const [serverKey, serverVal] of serverEntries) {
    if (!KEBAB_CASE_RE.test(serverKey)) {
      addFinding(
        "warning",
        "mcp_config.json",
        `MCP server key '${serverKey}' should be lowercase kebab-case.`,
      );
    }
    if (!isPlainRecord(serverVal)) {
      addFinding(
        "error",
        "mcp_config.json",
        `mcpServers.${serverKey} must be an object.`,
      );
      continue;
    }

    for (const prop of Object.keys(serverVal).sort(compareCodeUnits)) {
      if (prop === "httpUrl" || prop === "sseUrl") {
        addFinding(
          "error",
          "mcp_config.json",
          `mcpServers.${serverKey}.${prop} is unsupported; use 'serverUrl' with Streamable HTTP transport.`,
        );
      } else if (!ALLOWED_MCP_SERVER_KEYS.has(prop)) {
        addFinding(
          "error",
          "mcp_config.json",
          `Unknown property mcpServers.${serverKey}.${prop}.`,
        );
      }
    }

    const hasCommand = typeof serverVal.command === "string";
    const remoteUrl =
      typeof serverVal.serverUrl === "string"
        ? serverVal.serverUrl
        : typeof serverVal.url === "string"
          ? serverVal.url
          : null;

    if (serverVal.serverUrl !== undefined && serverVal.url !== undefined) {
      addFinding(
        "warning",
        "mcp_config.json",
        `mcpServers.${serverKey} declares both serverUrl and url; use serverUrl only.`,
      );
    }

    if (hasCommand && remoteUrl !== null) {
      addFinding(
        "error",
        "mcp_config.json",
        `mcpServers.${serverKey} cannot set both stdio 'command' and remote 'serverUrl'/'url'.`,
      );
    } else if (!hasCommand && remoteUrl === null) {
      addFinding(
        "error",
        "mcp_config.json",
        `mcpServers.${serverKey} must declare either 'command' or 'serverUrl'.`,
      );
    }

    if (remoteUrl !== null) {
      if (!isHttpsUrl(remoteUrl)) {
        addFinding(
          "error",
          "mcp_config.json",
          `mcpServers.${serverKey} remote endpoint '${remoteUrl}' must be a valid https:// URL without embedded credentials.`,
        );
      }
      if (
        options.expectedMcpEndpoint !== undefined &&
        remoteUrl === options.expectedMcpEndpoint
      ) {
        matchedExpectedEndpoint = true;
      }
    }

    if (serverVal.oauth !== undefined) {
      if (!isPlainRecord(serverVal.oauth)) {
        addFinding(
          "error",
          "mcp_config.json",
          `mcpServers.${serverKey}.oauth must be an object.`,
        );
      } else if (serverVal.oauth.clientSecret !== undefined) {
        addFinding(
          "error",
          "mcp_config.json",
          `mcpServers.${serverKey}.oauth must never commit a plaintext clientSecret.`,
        );
      }
    }

    if (serverVal.variables !== undefined) {
      if (options.forbidMcpVariables) {
        addFinding(
          "error",
          "mcp_config.json",
          `mcpServers.${serverKey}.variables must be omitted so the plugin installs enabled and uses automatic OAuth.`,
        );
      } else if (!Array.isArray(serverVal.variables)) {
        addFinding(
          "error",
          "mcp_config.json",
          `mcpServers.${serverKey}.variables must be an array.`,
        );
      }
    }

    if (serverVal.tools !== undefined) {
      if (!isPlainRecord(serverVal.tools)) {
        addFinding(
          "error",
          "mcp_config.json",
          `mcpServers.${serverKey}.tools must be an object.`,
        );
      } else {
        for (const [toolName, toolCfg] of Object.entries(serverVal.tools)) {
          if (
            options.knownToolNames !== undefined &&
            !options.knownToolNames.has(toolName)
          ) {
            addFinding(
              "error",
              "mcp_config.json",
              `mcpServers.${serverKey}.tools.${toolName} does not match any tool exported by the MCP server.`,
            );
          }
          if (!isPlainRecord(toolCfg)) {
            addFinding(
              "error",
              "mcp_config.json",
              `mcpServers.${serverKey}.tools.${toolName} must be an object.`,
            );
            continue;
          }
          for (const tk of Object.keys(toolCfg).sort(compareCodeUnits)) {
            if (!ALLOWED_MCP_TOOL_KEYS.has(tk)) {
              addFinding(
                "error",
                "mcp_config.json",
                `Unknown tool setting mcpServers.${serverKey}.tools.${toolName}.${tk}.`,
              );
            }
          }
          if (
            toolCfg.eager !== undefined &&
            typeof toolCfg.eager !== "boolean"
          ) {
            addFinding(
              "error",
              "mcp_config.json",
              `mcpServers.${serverKey}.tools.${toolName}.eager must be a boolean.`,
            );
          }
          if (
            toolCfg.background !== undefined &&
            toolCfg.background !== "off" &&
            toolCfg.background !== "always"
          ) {
            addFinding(
              "error",
              "mcp_config.json",
              `mcpServers.${serverKey}.tools.${toolName}.background must be 'off' or 'always'.`,
            );
          }
        }
      }
    }
  }

  if (options.expectedMcpEndpoint !== undefined && !matchedExpectedEndpoint) {
    addFinding(
      "error",
      "mcp_config.json",
      `Expected an MCP server with serverUrl '${options.expectedMcpEndpoint}'.`,
    );
  }
}

function validateSkillFile(
  pluginDir: string,
  relPath: string,
  addFinding: (
    severity: PluginFindingSeverity,
    file: string,
    message: string,
  ) => void,
): void {
  const folderName = relPath.split("/")[1] ?? "";
  const content = readFileSync(
    path.join(pluginDir, ...relPath.split("/")),
    "utf8",
  );
  const parsed = parseYamlFrontmatter(content);

  if (!parsed.hasFrontmatter) {
    addFinding(
      "error",
      relPath,
      "SKILL.md must start with YAML frontmatter ('---').",
    );
    return;
  }
  if (parsed.error !== null) {
    addFinding("error", relPath, parsed.error);
    return;
  }

  for (const key of Object.keys(parsed.data).sort(compareCodeUnits)) {
    if (!ALLOWED_SKILL_FRONTMATTER_KEYS.has(key)) {
      addFinding(
        "warning",
        relPath,
        `Unknown skill frontmatter field '${key}'.`,
      );
    }
  }

  const skillName = parsed.data.name;
  if (typeof skillName !== "string" || !KEBAB_CASE_RE.test(skillName)) {
    addFinding(
      "error",
      relPath,
      "Skill frontmatter 'name' must be lowercase kebab-case.",
    );
  } else if (skillName !== folderName) {
    addFinding(
      "error",
      relPath,
      `Skill frontmatter name '${skillName}' must match parent directory name '${folderName}'.`,
    );
  }

  const desc = parsed.data.description;
  if (typeof desc !== "string" || desc.trim().length === 0) {
    addFinding(
      "error",
      relPath,
      "Skill frontmatter 'description' must be a non-empty string.",
    );
  } else if (desc.length > 1024) {
    addFinding(
      "error",
      relPath,
      `Skill frontmatter 'description' exceeds 1,024 characters (${desc.length}).`,
    );
  }

  if (
    parsed.data["disable-model-invocation"] !== undefined &&
    typeof parsed.data["disable-model-invocation"] !== "boolean"
  ) {
    addFinding(
      "error",
      relPath,
      "Skill frontmatter 'disable-model-invocation' must be a boolean.",
    );
  }

  if (parsed.body.trim().length === 0) {
    addFinding(
      "error",
      relPath,
      "SKILL.md must contain non-empty instructions after frontmatter.",
    );
  }
}

function validateAgentFile(
  pluginDir: string,
  relPath: string,
  addFinding: (
    severity: PluginFindingSeverity,
    file: string,
    message: string,
  ) => void,
): void {
  const segments = relPath.split("/");
  const stem =
    segments.length === 2
      ? (segments[1] ?? "").replace(/\.md$/, "")
      : (segments[1] ?? "");

  if (!KEBAB_CASE_RE.test(stem)) {
    addFinding(
      "error",
      relPath,
      `Agent identifier '${stem}' must be lowercase kebab-case.`,
    );
  }

  const content = readFileSync(path.join(pluginDir, ...segments), "utf8");
  const parsed = parseYamlFrontmatter(content);
  if (!parsed.hasFrontmatter) {
    addFinding(
      "error",
      relPath,
      "Agent definition must start with YAML frontmatter ('---').",
    );
    return;
  }
  if (parsed.error !== null) {
    addFinding("error", relPath, parsed.error);
    return;
  }

  for (const key of Object.keys(parsed.data).sort(compareCodeUnits)) {
    if (!ALLOWED_AGENT_FRONTMATTER_KEYS.has(key)) {
      addFinding(
        "warning",
        relPath,
        `Unknown agent frontmatter field '${key}'.`,
      );
    }
  }

  const agentName = parsed.data.name;
  if (typeof agentName !== "string" || !KEBAB_CASE_RE.test(agentName)) {
    addFinding(
      "error",
      relPath,
      "Agent frontmatter 'name' must be lowercase kebab-case.",
    );
  } else if (agentName !== stem) {
    addFinding(
      "warning",
      relPath,
      `Agent frontmatter name '${agentName}' should match filename '${stem}'.`,
    );
  }

  const desc = parsed.data.description;
  if (typeof desc !== "string" || desc.trim().length === 0) {
    addFinding(
      "error",
      relPath,
      "Agent frontmatter 'description' must be a non-empty string.",
    );
  }

  for (const boolField of [
    "mainAgent",
    "subagent",
    "inheritMcp",
    "inheritCustomizations",
  ] as const) {
    const val = parsed.data[boolField];
    if (val !== undefined && typeof val !== "boolean") {
      addFinding(
        "error",
        relPath,
        `Agent frontmatter '${boolField}' must be a boolean.`,
      );
    }
  }

  if (parsed.data.mainAgent === false && parsed.data.subagent === false) {
    addFinding(
      "warning",
      relPath,
      "Agent has both mainAgent: false and subagent: false, making it unreachable.",
    );
  }

  const model = parsed.data.model;
  if (
    model !== undefined &&
    (typeof model !== "string" || !ALLOWED_AGENT_MODELS.has(model))
  ) {
    addFinding(
      "error",
      relPath,
      `Agent frontmatter 'model' must be one of inherit, flash_lite, flash, or pro.`,
    );
  }

  const policy = parsed.data.commandExecutionPolicy;
  if (
    policy !== undefined &&
    (typeof policy !== "string" ||
      !ALLOWED_COMMAND_EXECUTION_POLICIES.has(policy))
  ) {
    addFinding(
      "error",
      relPath,
      "Agent frontmatter 'commandExecutionPolicy' must be one of off, auto, eager, or sandbox.",
    );
  }

  const tools = parsed.data.tools;
  if (tools !== undefined) {
    if (
      !Array.isArray(tools) ||
      tools.some((t) => typeof t !== "string" || t.trim().length === 0)
    ) {
      addFinding(
        "error",
        relPath,
        "Agent frontmatter 'tools' must be a list of non-empty tool names.",
      );
    }
  }

  if (parsed.body.trim().length === 0) {
    addFinding(
      "error",
      relPath,
      "Agent definition must contain non-empty instructions.",
    );
  }
}

function validateRuleFile(
  pluginDir: string,
  relPath: string,
  addFinding: (
    severity: PluginFindingSeverity,
    file: string,
    message: string,
  ) => void,
): void {
  const base = path.posix.basename(relPath);
  const content = readFileSync(
    path.join(pluginDir, ...relPath.split("/")),
    "utf8",
  );

  if (base === "AGENTS.md" || base === "GEMINI.md") {
    const parsed = parseYamlFrontmatter(content);
    if (parsed.hasFrontmatter) {
      addFinding(
        "warning",
        relPath,
        `${relPath} is an always-on plugin rule and should not contain YAML frontmatter.`,
      );
    }
    if (content.trim().length === 0) {
      addFinding("error", relPath, `${relPath} must not be empty.`);
    }
    return;
  }

  const parsed = parseYamlFrontmatter(content);
  if (!parsed.hasFrontmatter) {
    addFinding(
      "error",
      relPath,
      "Named rule files under rules/ must declare YAML frontmatter with 'trigger'.",
    );
    return;
  }
  if (parsed.error !== null) {
    addFinding("error", relPath, parsed.error);
    return;
  }

  for (const key of Object.keys(parsed.data).sort(compareCodeUnits)) {
    if (!ALLOWED_RULE_FRONTMATTER_KEYS.has(key)) {
      addFinding(
        "warning",
        relPath,
        `Unknown rule frontmatter field '${key}'.`,
      );
    }
  }

  const trigger = parsed.data.trigger;
  if (typeof trigger !== "string" || !ALLOWED_RULE_TRIGGERS.has(trigger)) {
    addFinding(
      "error",
      relPath,
      "Rule frontmatter 'trigger' must be one of always_on, model_decision, glob, or manual.",
    );
  } else if (trigger === "glob") {
    if (
      typeof parsed.data.globs !== "string" ||
      parsed.data.globs.trim().length === 0
    ) {
      addFinding(
        "error",
        relPath,
        "Rule with trigger 'glob' requires 'globs' as a comma-separated string (not a YAML array).",
      );
    }
  } else if (trigger === "model_decision") {
    if (
      typeof parsed.data.description !== "string" ||
      parsed.data.description.trim().length === 0
    ) {
      addFinding(
        "error",
        relPath,
        "Rule with trigger 'model_decision' requires a non-empty 'description'.",
      );
    }
  }

  if (parsed.body.trim().length === 0) {
    addFinding(
      "error",
      relPath,
      "Rule file must contain non-empty content after frontmatter.",
    );
  }
}

/**
 * Recursively collect all regular files inside `pluginDir` as sorted POSIX relative paths.
 * Records errors if symlinks or special filesystem entries are encountered.
 */
function walkPluginFiles(
  pluginDir: string,
  addFinding: (
    severity: PluginFindingSeverity,
    file: string,
    message: string,
  ) => void,
): string[] {
  const files: string[] = [];

  function walk(absDir: string, relPrefix: string): void {
    const entries = readdirSync(absDir).sort(compareCodeUnits);
    for (const entry of entries) {
      const absPath = path.join(absDir, entry);
      const relPath = relPrefix.length === 0 ? entry : `${relPrefix}/${entry}`;
      const stat = lstatSync(absPath);
      if (stat.isSymbolicLink()) {
        addFinding(
          "error",
          relPath,
          "Symlinks are not permitted inside a plugin bundle.",
        );
        continue;
      }
      if (stat.isDirectory()) {
        walk(absPath, relPath);
      } else if (stat.isFile()) {
        files.push(relPath);
      } else {
        addFinding(
          "error",
          relPath,
          "Unsupported special filesystem entry inside plugin bundle.",
        );
      }
    }
  }

  walk(pluginDir, "");
  return files.sort(compareCodeUnits);
}

/**
 * Strictly validate an Antigravity Marketplace plugin directory, mirroring `agy plugin validate --strict`.
 */
export function validatePluginBundle(
  pluginDir: string,
  options: ValidatePluginOptions = {},
): PluginValidationResult {
  const findings: PluginFinding[] = [];
  const addFinding = (
    severity: PluginFindingSeverity,
    file: string,
    message: string,
  ): void => {
    findings.push({ severity, file, message });
  };

  let files: string[] = [];
  try {
    const rootStat = lstatSync(pluginDir);
    if (!rootStat.isDirectory()) {
      addFinding(
        "error",
        ".",
        `Plugin path '${pluginDir}' is not a directory.`,
      );
    } else {
      files = walkPluginFiles(pluginDir, addFinding);
    }
  } catch {
    addFinding("error", ".", `Plugin directory '${pluginDir}' does not exist.`);
  }

  for (const relPath of files) {
    validateAllowedRelativePath(relPath, options, addFinding);
  }

  const manifest = validateManifest(pluginDir, options, addFinding);
  validateMcpConfig(pluginDir, options, addFinding);

  if (options.requireMarketplaceFields !== false) {
    if (!files.includes("README.md")) {
      addFinding(
        "warning",
        "README.md",
        "README.md is recommended for Antigravity Marketplace pre-install documentation.",
      );
    } else {
      const readme = readFileSync(path.join(pluginDir, "README.md"), "utf8");
      if (readme.trim().length === 0) {
        addFinding("error", "README.md", "README.md must not be empty.");
      }
    }
  }

  // Validate every skill directory has a SKILL.md and passes strict checks
  const skillDirs = new Set<string>();
  for (const relPath of files) {
    const parts = relPath.split("/");
    if (parts[0] === "skills" && parts.length >= 3 && parts[1] !== undefined) {
      skillDirs.add(parts[1]);
    }
  }
  for (const skillDir of [...skillDirs].sort(compareCodeUnits)) {
    const skillMd = `skills/${skillDir}/SKILL.md`;
    if (!files.includes(skillMd)) {
      addFinding(
        "error",
        `skills/${skillDir}`,
        `Skill directory '${skillDir}' is missing required SKILL.md.`,
      );
    } else {
      validateSkillFile(pluginDir, skillMd, addFinding);
    }
  }

  for (const relPath of files) {
    const parts = relPath.split("/");
    if (
      parts[0] === "agents" &&
      ((parts.length === 2 && relPath.endsWith(".md")) ||
        (parts.length === 3 && parts[2] === "agent.md"))
    ) {
      validateAgentFile(pluginDir, relPath, addFinding);
    } else if (
      parts[0] === "rules" &&
      parts.length === 2 &&
      relPath.endsWith(".md")
    ) {
      validateRuleFile(pluginDir, relPath, addFinding);
    }
  }

  const errors = findings.filter((f) => f.severity === "error");
  const warnings = findings.filter((f) => f.severity === "warning");

  return {
    ok: errors.length === 0 && warnings.length === 0,
    errors,
    warnings,
    findings,
    manifest,
    files,
  };
}

// IEEE 802.3 CRC-32 lookup table
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) {
    const byte = data[i] ?? 0;
    crc = (CRC32_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function sha256Hex(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function concatUint8Arrays(chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const chunk of chunks) {
    total += chunk.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

// Fixed ZIP DOS epoch (1980-01-01 00:00:00) for byte-for-byte reproducible builds
const FIXED_DOS_TIME = 0x0000;
const FIXED_DOS_DATE = 0x0021;
const ZIP_UTF8_FLAG = 0x0800;
const ZIP_VERSION_MADE_BY_UNIX = (3 << 8) | 20;
const ZIP_VERSION_NEEDED = 20;

/**
 * Build a byte-for-byte deterministic standard PKZIP archive (DEFLATE/STORE + CRC-32 + fixed epoch).
 */
export function buildDeterministicZip(
  entries: readonly ZipInputEntry[],
): Uint8Array {
  const encoder = new TextEncoder();
  const sorted = [...entries].sort((a, b) =>
    compareCodeUnits(a.archivePath, b.archivePath),
  );

  const seenPaths = new Set<string>();
  const localChunks: Uint8Array[] = [];
  const centralChunks: Uint8Array[] = [];
  let localOffset = 0;

  for (const entry of sorted) {
    if (!isSafeRelativePosixPath(entry.archivePath)) {
      throw new Error(
        `Invalid ZIP archive path: ${JSON.stringify(entry.archivePath)}`,
      );
    }
    if (seenPaths.has(entry.archivePath)) {
      throw new Error(
        `Duplicate ZIP archive path: ${JSON.stringify(entry.archivePath)}`,
      );
    }
    seenPaths.add(entry.archivePath);

    const nameBytes = encoder.encode(entry.archivePath);
    const uncompressed = entry.data;
    const checksum = crc32(uncompressed);

    const deflated = new Uint8Array(deflateRawSync(uncompressed, { level: 9 }));
    const useDeflate = deflated.byteLength < uncompressed.byteLength;
    const compressionMethod = useDeflate ? 8 : 0;
    const payload = useDeflate ? deflated : uncompressed;

    const unixMode = entry.executable === true ? 0o100755 : 0o100644;
    const externalAttributes = (unixMode << 16) >>> 0;

    // Local File Header (30 bytes + filename)
    const localHeader = new Uint8Array(30 + nameBytes.byteLength);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, ZIP_VERSION_NEEDED, true);
    lv.setUint16(6, ZIP_UTF8_FLAG, true);
    lv.setUint16(8, compressionMethod, true);
    lv.setUint16(10, FIXED_DOS_TIME, true);
    lv.setUint16(12, FIXED_DOS_DATE, true);
    lv.setUint32(14, checksum, true);
    lv.setUint32(18, payload.byteLength, true);
    lv.setUint32(22, uncompressed.byteLength, true);
    lv.setUint16(26, nameBytes.byteLength, true);
    lv.setUint16(28, 0, true);
    localHeader.set(nameBytes, 30);

    // Central Directory Header (46 bytes + filename)
    const centralHeader = new Uint8Array(46 + nameBytes.byteLength);
    const cv = new DataView(centralHeader.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, ZIP_VERSION_MADE_BY_UNIX, true);
    cv.setUint16(6, ZIP_VERSION_NEEDED, true);
    cv.setUint16(8, ZIP_UTF8_FLAG, true);
    cv.setUint16(10, compressionMethod, true);
    cv.setUint16(12, FIXED_DOS_TIME, true);
    cv.setUint16(14, FIXED_DOS_DATE, true);
    cv.setUint32(16, checksum, true);
    cv.setUint32(20, payload.byteLength, true);
    cv.setUint32(24, uncompressed.byteLength, true);
    cv.setUint16(28, nameBytes.byteLength, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, externalAttributes, true);
    cv.setUint32(42, localOffset, true);
    centralHeader.set(nameBytes, 46);

    localChunks.push(localHeader, payload);
    centralChunks.push(centralHeader);
    localOffset += localHeader.byteLength + payload.byteLength;
  }

  const centralDirectorySize = centralChunks.reduce(
    (sum, chunk) => sum + chunk.byteLength,
    0,
  );

  // End of Central Directory Record (22 bytes)
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, sorted.length, true);
  ev.setUint16(10, sorted.length, true);
  ev.setUint32(12, centralDirectorySize, true);
  ev.setUint32(16, localOffset, true);
  ev.setUint16(20, 0, true);

  return concatUint8Arrays([...localChunks, ...centralChunks, eocd]);
}

/**
 * Parse and CRC-verify all entries in a standard PKZIP archive.
 */
export function readZipEntries(zipBytes: Uint8Array): ZipEntryInfo[] {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const view = new DataView(
    zipBytes.buffer,
    zipBytes.byteOffset,
    zipBytes.byteLength,
  );

  // Find End of Central Directory signature scanning backwards
  let eocdOffset = -1;
  const minOffset = Math.max(0, zipBytes.byteLength - 65557);
  for (let pos = zipBytes.byteLength - 22; pos >= minOffset; pos -= 1) {
    if (view.getUint32(pos, true) === 0x06054b50) {
      eocdOffset = pos;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error("Invalid ZIP: missing End of Central Directory record.");
  }

  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const centralDirSize = view.getUint32(eocdOffset + 12, true);
  const centralDirOffset = view.getUint32(eocdOffset + 16, true);

  const centralDirEnd = centralDirOffset + centralDirSize;
  if (centralDirEnd > eocdOffset) {
    throw new Error("Invalid ZIP: central directory extends past EOCD.");
  }

  const results: ZipEntryInfo[] = [];
  let cursor = centralDirOffset;

  for (let i = 0; i < totalEntries; i += 1) {
    if (cursor + 46 > centralDirEnd) {
      throw new Error(
        `Invalid ZIP: truncated Central Directory header at offset ${cursor}.`,
      );
    }
    if (view.getUint32(cursor, true) !== 0x02014b50) {
      throw new Error(
        `Invalid ZIP: corrupt Central Directory header at offset ${cursor}.`,
      );
    }
    const compressionMethod = view.getUint16(cursor + 10, true);
    const expectedCrc = view.getUint32(cursor + 16, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const externalAttr = view.getUint32(cursor + 38, true);
    const localHeaderOffset = view.getUint32(cursor + 42, true);

    if (cursor + 46 + nameLen + extraLen + commentLen > centralDirEnd) {
      throw new Error(
        `Invalid ZIP: Central Directory entry extends past directory bounds at offset ${cursor}.`,
      );
    }
    const entryPath = decoder.decode(
      zipBytes.subarray(cursor + 46, cursor + 46 + nameLen),
    );
    cursor += 46 + nameLen + extraLen + commentLen;

    if (localHeaderOffset + 30 > centralDirOffset) {
      throw new Error(
        `Invalid ZIP: truncated Local File Header for '${entryPath}'.`,
      );
    }
    if (view.getUint32(localHeaderOffset, true) !== 0x04034b50) {
      throw new Error(
        `Invalid ZIP: corrupt Local File Header for '${entryPath}'.`,
      );
    }
    const localNameLen = view.getUint16(localHeaderOffset + 26, true);
    const localExtraLen = view.getUint16(localHeaderOffset + 28, true);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    if (dataStart + compressedSize > centralDirOffset) {
      throw new Error(
        `Invalid ZIP: compressed payload for '${entryPath}' extends past data section.`,
      );
    }
    const rawPayload = zipBytes.subarray(dataStart, dataStart + compressedSize);

    let data: Uint8Array;
    if (compressionMethod === 0) {
      data = new Uint8Array(rawPayload);
    } else if (compressionMethod === 8) {
      data = new Uint8Array(inflateRawSync(rawPayload));
    } else {
      throw new Error(
        `Unsupported ZIP compression method ${compressionMethod} for '${entryPath}'.`,
      );
    }

    if (data.byteLength !== uncompressedSize) {
      throw new Error(
        `Size mismatch for '${entryPath}': expected ${uncompressedSize}, got ${data.byteLength}.`,
      );
    }
    const actualCrc = crc32(data);
    if (actualCrc !== expectedCrc) {
      throw new Error(
        `CRC-32 mismatch for '${entryPath}': expected ${expectedCrc.toString(16)}, got ${actualCrc.toString(16)}.`,
      );
    }

    results.push({
      path: entryPath,
      data,
      compressionMethod,
      crc32: actualCrc,
      unixMode: externalAttr >>> 16,
    });
  }

  return results;
}

function isExecutablePluginScript(relPath: string): boolean {
  const parts = relPath.split("/");
  return (
    parts[0] === "scripts" ||
    (parts[0] === "skills" && parts.length >= 4 && parts[2] === "scripts")
  );
}

/**
 * Strictly validate `pluginDir`, pack into a reproducible ZIP nested under `<plugin-name>/`,
 * verify round-trip integrity, and optionally write `<zip>.sha256`.
 */
export function packagePluginBundle(
  options: PackagePluginOptions,
): PackagePluginResult {
  const validation = validatePluginBundle(options.pluginDir, options);
  if (!validation.ok || validation.manifest === null) {
    const details = validation.findings
      .map((f) => `[${f.severity.toUpperCase()}] ${f.file}: ${f.message}`)
      .join("\n");
    throw new Error(`Plugin validation failed:\n${details}`);
  }

  const pluginName = validation.manifest.name;
  const inputs: ZipInputEntry[] = validation.files.map((relPath) => {
    const absPath = path.join(options.pluginDir, ...relPath.split("/"));
    return {
      archivePath: `${pluginName}/${relPath}`,
      data: new Uint8Array(readFileSync(absPath)),
      executable: isExecutablePluginScript(relPath),
    };
  });

  const zipBytes = buildDeterministicZip(inputs);

  // Round-trip verification before emitting artifact
  const decoded = readZipEntries(zipBytes);
  if (decoded.length !== inputs.length) {
    throw new Error(
      `ZIP verification failed: expected ${inputs.length} entries, decoded ${decoded.length}.`,
    );
  }
  for (let i = 0; i < inputs.length; i += 1) {
    const expected = inputs[i];
    const actual = decoded[i];
    if (
      expected === undefined ||
      actual === undefined ||
      actual.path !== expected.archivePath ||
      actual.data.byteLength !== expected.data.byteLength
    ) {
      throw new Error(`ZIP round-trip mismatch at entry index ${i}.`);
    }
  }

  mkdirSync(path.dirname(options.outputZipPath), { recursive: true });
  writeFileSync(options.outputZipPath, zipBytes);

  const sha256 = sha256Hex(zipBytes);
  let sha256Path: string | null = null;
  if (options.writeSha256 === true) {
    sha256Path = `${options.outputZipPath}.sha256`;
    const zipBasename = path.basename(options.outputZipPath);
    writeFileSync(sha256Path, `${sha256}  ${zipBasename}\n`, "utf8");
  }

  return {
    outputZipPath: options.outputZipPath,
    sha256Path,
    sha256,
    byteLength: zipBytes.byteLength,
    entryPaths: inputs.map((entry) => entry.archivePath),
    validation,
  };
}
