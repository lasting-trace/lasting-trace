import { describe, expect, it } from "bun:test";
import { SUPPORTED_MEMFS_VERSION, WORKER_SERVICE_NAME } from "./index.ts";

describe("@lasting-trace/worker bootstrap", () => {
  it("resolves @lasting-trace/memfs workspace dependency", () => {
    expect(WORKER_SERVICE_NAME).toBe("lasting-trace-mcp-worker");
    expect(SUPPORTED_MEMFS_VERSION).toBe(2);
  });
});
