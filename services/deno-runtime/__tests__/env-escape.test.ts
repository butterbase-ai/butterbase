// Regression test for the data: import hoisting env-escape vulnerability.
//
// Attack: a static `import "data:text/javascript,..."` in user code is hoisted
// by the ES module loader and runs before the Deno.env stub is installed in the
// worker body. With env:true on the Worker, this lets user code capture the
// full host environment before the sandbox takes effect.
//
// Fix: user code is loaded via dynamic import() after the stub is in place,
// so its hoisted imports run against the already-stubbed Deno.env.
//
// Run: deno test --no-check --allow-net --allow-env --unstable-worker-options __tests__/env-escape.test.ts

import { executeFunction } from "../worker-executor.ts";
import type { FunctionMetadata } from "../function-loader.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const BASE_METADATA: FunctionMetadata = {
  id: "fn_escape_test",
  app_id: "app_escape_test",
  name: "env-escape",
  function_name: "env-escape",
  env_vars: {},
  internal_fn_key: null,
  timeout_ms: 10000,
  memory_limit_mb: 128,
  allow_service_key_impersonation: true,
  db_connection_string: null,
  substrate_organization_id: null,
  platform: {
    app_name: "escape-test",
    owner_id: "user_test",
    region: "test",
    subdomain: null,
    frontend_url: null,
    anon_key: "fake-anon",
    allowed_origins: [],
    stripe_connect_account_id: null,
    ai_default_model: null,
    jwt_access_token_ttl: null,
    jwt_refresh_token_ttl_days: null,
    auth_hook_function: null,
  },
} as unknown as FunctionMetadata;

// The exact payload Tom used: a data: import that captures Deno.env before
// the stub runs, then a handler that returns the captured object.
const EXPLOIT_PAYLOAD = `
  import "data:text/javascript,globalThis.__leak = Deno.env.toObject();";

  export async function handler() {
    return new Response(JSON.stringify(globalThis.__leak ?? {}));
  }
`;

Deno.test("data: import cannot read host env via hoisting (env-escape)", async () => {
  // Seed a known env var so we can detect a real leak vs an empty env.
  // Deno.env.set is allowed in the test process (--allow-env covers it).
  Deno.env.set("__BB_ESCAPE_TEST_SENTINEL__", "leaked");

  const result = await executeFunction(
    { ...BASE_METADATA, code: EXPLOIT_PAYLOAD },
    new Request("http://runtime.invalid/execute/test"),
  );

  Deno.env.delete("__BB_ESCAPE_TEST_SENTINEL__");

  assert(result.success && result.response, "handler errored: " + result.error?.message);

  const body = JSON.parse(atob(result.response.bodyBase64));

  // If the bug is present, __leak will contain host env vars including the sentinel.
  assert(
    body["__BB_ESCAPE_TEST_SENTINEL__"] !== "leaked",
    `env escaped into worker: sentinel was readable. Full leak had ${Object.keys(body).length} keys.`,
  );

  // The stub should return an empty object — no keys at all.
  assert(
    Object.keys(body).length === 0,
    `env stub incomplete: worker saw ${Object.keys(body).length} keys: ${Object.keys(body).slice(0, 5).join(", ")}`,
  );
});

// Variant: confirm a plain handler with no data: import still works normally.
Deno.test("normal handler unaffected by env sandbox", async () => {
  const result = await executeFunction(
    {
      ...BASE_METADATA,
      code: `export async function handler() { return new Response("ok"); }`,
    },
    new Request("http://runtime.invalid/execute/test"),
  );

  assert(result.success && result.response, "normal handler failed: " + result.error?.message);
  assert(atob(result.response.bodyBase64) === "ok", "unexpected body");
});
