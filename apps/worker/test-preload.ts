import { mock } from "bun:test";

// Provide minimal Cloudflare runtime globals for running @cloudflare/workers-oauth-provider
// directly in Bun unit tests without spawning workerd/Miniflare.
class MockWorkerEntrypoint<Env = unknown, Props = unknown> {
  readonly ctx: ExecutionContext<Props>;
  readonly env: Env;

  constructor(ctx: ExecutionContext<Props>, env: Env) {
    this.ctx = ctx;
    this.env = env;
  }
}

mock.module("cloudflare:workers", () => ({
  WorkerEntrypoint: MockWorkerEntrypoint,
}));

const globalWithCloudflare = globalThis as unknown as {
  Cloudflare?: { compatibilityFlags?: Record<string, boolean> };
};
globalWithCloudflare.Cloudflare = {
  compatibilityFlags: {
    global_fetch_strictly_public: true,
  },
};
