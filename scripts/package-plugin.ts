import { readFileSync } from "node:fs";
import path from "node:path";
import { packagePluginBundle, validatePluginBundle } from "./plugin-bundle.ts";

const DEFAULT_EXPECTED_ENDPOINT = "https://mcp.lastingtrace.dev/mcp";

interface CliArgs {
  readonly pluginDir: string;
  readonly outPath: string;
  readonly validateOnly: boolean;
  readonly writeSha256: boolean;
  readonly expectedVersion?: string;
  readonly expectedEndpoint: string;
}

function readRootPackageVersion(repoRoot: string): string | undefined {
  try {
    const pkg = JSON.parse(
      readFileSync(path.join(repoRoot, "package.json"), "utf8"),
    ) as { version?: unknown };
    return typeof pkg.version === "string" ? pkg.version : undefined;
  } catch {
    return undefined;
  }
}

function parseCliArgs(argv: readonly string[], repoRoot: string): CliArgs {
  let pluginDir = path.join(repoRoot, "plugin");
  let outPath = path.join(repoRoot, "dist", "lasting-trace-plugin.zip");
  let validateOnly = false;
  let writeSha256 = false;
  let expectedVersion: string | undefined;
  let expectedEndpoint = DEFAULT_EXPECTED_ENDPOINT;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--validate-only") {
      validateOnly = true;
    } else if (arg === "--write-sha256") {
      writeSha256 = true;
    } else if (arg === "--plugin-dir") {
      const next = argv[++i];
      if (next === undefined) {
        throw new Error("--plugin-dir requires a path argument.");
      }
      pluginDir = path.resolve(next);
    } else if (arg === "--out") {
      const next = argv[++i];
      if (next === undefined) {
        throw new Error("--out requires a path argument.");
      }
      outPath = path.resolve(next);
    } else if (arg === "--expected-version") {
      const next = argv[++i];
      if (next === undefined) {
        throw new Error("--expected-version requires a SemVer argument.");
      }
      expectedVersion = next;
    } else if (arg === "--expected-endpoint") {
      const next = argv[++i];
      if (next === undefined) {
        throw new Error(
          "--expected-endpoint requires an https:// URL argument.",
        );
      }
      expectedEndpoint = next;
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  const resolvedVersion = expectedVersion ?? readRootPackageVersion(repoRoot);
  return {
    pluginDir,
    outPath,
    validateOnly,
    writeSha256,
    ...(resolvedVersion !== undefined
      ? { expectedVersion: resolvedVersion }
      : {}),
    expectedEndpoint,
  };
}

function main(): void {
  const repoRoot = path.resolve(import.meta.dir, "..");
  const args = parseCliArgs(process.argv.slice(2), repoRoot);

  const sharedOptions = {
    expectedMcpEndpoint: args.expectedEndpoint,
    forbidHooks: true,
    forbidMcpVariables: true,
    requireMarketplaceFields: true,
    ...(args.expectedVersion !== undefined
      ? { expectedVersion: args.expectedVersion }
      : {}),
  };

  if (args.validateOnly) {
    const result = validatePluginBundle(args.pluginDir, sharedOptions);
    if (!result.ok) {
      for (const finding of result.findings) {
        console.error(
          `[${finding.severity.toUpperCase()}] ${finding.file}: ${finding.message}`,
        );
      }
      process.exit(1);
    }
    console.log(
      `Validated plugin '${result.manifest?.name ?? "unknown"}' v${result.manifest?.version ?? "?"} (${result.files.length} files, 0 errors, 0 warnings).`,
    );
    return;
  }

  const packaged = packagePluginBundle({
    ...sharedOptions,
    pluginDir: args.pluginDir,
    outputZipPath: args.outPath,
    writeSha256: args.writeSha256,
  });

  console.log(
    `Packaged ${packaged.outputZipPath} (${packaged.byteLength} bytes, ${packaged.entryPaths.length} entries, sha256=${packaged.sha256}).`,
  );
  if (packaged.sha256Path !== null) {
    console.log(`Wrote checksum file ${packaged.sha256Path}.`);
  }
}

main();
