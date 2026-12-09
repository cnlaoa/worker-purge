import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index.js";
import { sha256Hex } from "../src/lib/crypto.js";
import { getApiKeyByHash } from "../src/repo/keys.js";
import { listRoutes } from "../src/repo/routes.js";
import { getUpstream } from "../src/repo/upstreams.js";
import { dispatch } from "../src/dispatch.js";
import { listKeyModels } from "../src/models.js";
import type { ApiKey, Env, Upstream } from "../src/types.js";

vi.mock("../src/lib/db.js", async (load) => ({ ...await load<typeof import("../src/lib/db.js")>(), migrate: vi.fn() }));
vi.mock("../src/repo/keys.js", () => ({ getApiKeyByHash: vi.fn() }));
vi.mock("../src/repo/routes.js", () => ({ listRoutes: vi.fn() }));
vi.mock("../src/repo/upstreams.js", () => ({ listUpstreams: vi.fn(), getUpstream: vi.fn() }));
vi.mock("../src/models.js", () => ({ listKeyModels: vi.fn() }));
vi.mock("../src/dispatch.js", () => ({ dispatch: vi.fn() }));

const env = { DB: {} as D1Database, MASTER_ENCRYPTION_KEY: "m".repeat(32) } satisfies Env;
const ctx = {} as ExecutionContext;
const token = "gw_mcp_test";
let key: ApiKey;
let deepseek: Upstream;

const completion = (content: string) => ({
  id: "completion-fixture",
  choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }],
});
const headers = (extra: Record<string, string> = {}) => ({ Authorization: `Bearer ${token}`, ...extra });
const post = (body: unknown, extraHeaders: Record<string, string> = {}) =>
  worker.fetch(new Request("https://gateway.example.com/mcp", {
    method: "POST", headers: { "content-type": "application/json", ...headers(extraHeaders) },
    body: typeof body === "string" ? body : JSON.stringify(body),
  }), env, ctx);
const rpc = async (body: unknown, extraHeaders: Record<string, string> = {}) => {
  const res = await post(body, extraHeaders);
  return { res, data: await res.json<any>() };
};
const callTool = (name: string, args: unknown, id = 1) =>
  rpc({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });

beforeEach(async () => {
  vi.resetAllMocks();
  key = {
    id: "key-1", name: "test", tokenHash: await sha256Hex(token), upstreamIds: ["deepseek"], modelAllowlist: null,
    modelRoutes: [], enabled: true, captureContent: false, quotaTotal: 0, quotaUsed: 0, rateLimitPerMin: 0, createdAt: 0, lastUsedAt: null,
  };
  deepseek = {
    id: "deepseek", name: "DeepSeek", provider: "openai-compatible", baseUrl: "https://api.deepseek.com/v1",
    apiKeyEnc: "v1:ignored", apiKeyHint: "...test",
    enabled: true, overlayEnabled: false, extraHeaders: {}, createdAt: 0,
  };
  vi.mocked(getApiKeyByHash).mockImplementation(async (_db, hash) => hash === key.tokenHash ? key : null);
  vi.mocked(listRoutes).mockResolvedValue([]);
  vi.mocked(getUpstream).mockImplementation(async (_db, id) => id === deepseek.id ? deepseek : null);
  vi.mocked(listKeyModels).mockResolvedValue({
    data: [{ id: "deepseek-chat", object: "model", owned_by: "deepseek" }], failed: 0, total: 1,
  });
  vi.mocked(dispatch).mockResolvedValue(Response.json(completion("hello back")));
});

afterEach(() => vi.unstubAllGlobals());

describe("MCP Streamable HTTP (stateless)", () => {
  it("initialize negotiates the client protocol version and identifies the server", async () => {
    const { data } = await rpc({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test-client", version: "0.1.0" } },
    });
    expect(data).toEqual({
      jsonrpc: "2.0", id: 1,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "worker-purge", version: "2.0.0" },
      },
    });
    const fallback = await rpc({ jsonrpc: "2.0", id: 2, method: "initialize", params: {} });
    expect(fallback.data.result.protocolVersion).toBe("2025-03-26");
  });

  it("notifications/initialized returns 204 with no body", async () => {
    const res = await post({ jsonrpc: "2.0", method: "notifications/initialized" });
    expect(res.status).toBe(204);
    expect(await res.text()).toBe("");
  });

  it("ping returns an empty result", async () => {
    const { data } = await rpc({ jsonrpc: "2.0", id: 7, method: "ping" });
    expect(data).toEqual({ jsonrpc: "2.0", id: 7, result: {} });
  });

  it("tools/list exposes chat and list_models", async () => {
    const { data } = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(data.result.tools.map((tool: { name: string }) => tool.name)).toEqual(["chat", "list_models"]);
    const chat = data.result.tools[0];
    expect(chat.inputSchema.required).toEqual(["model", "messages"]);
    expect(chat.inputSchema.properties.model.type).toBe("string");
  });

  it("tools/call chat reuses dispatch non-streaming and returns the reply as text content", async () => {
    const { data } = await callTool("chat", {
      model: "deepseek-chat",
      messages: [{ role: "user", content: "hi" }],
      temperature: 0.5,
    });
    expect(data.result).toEqual({ content: [{ type: "text", text: "hello back" }], isError: false });
    expect(vi.mocked(dispatch)).toHaveBeenCalledTimes(1);
    const body = vi.mocked(dispatch).mock.calls[0]?.[5] as Record<string, unknown>;
    expect(body).toMatchObject({ model: "deepseek-chat", stream: false, temperature: 0.5 });
    expect(body.messages).toEqual([{ role: "user", content: "hi" }]);
  });

  it("tools/call list_models returns the gateway model catalog as JSON text", async () => {
    const { data } = await callTool("list_models", {});
    expect(data.result.isError).toBe(false);
    expect(JSON.parse(data.result.content[0].text)).toEqual({
      object: "list", data: [{ id: "deepseek-chat", object: "model", owned_by: "deepseek" }],
    });
    expect(vi.mocked(listKeyModels)).toHaveBeenCalledTimes(1);
  });

  it("rejects missing and invalid keys with a 401 JSON-RPC error before dispatch", async () => {
    const missing = await rpc(
      { jsonrpc: "2.0", id: 1, method: "ping" }, { Authorization: "" },
    );
    expect(missing.res.status).toBe(401);
    expect(missing.data.error.code).toBe(-32000);
    expect(missing.data.id).toBe(1);

    const invalid = await rpc(
      { jsonrpc: "2.0", id: 2, method: "ping" }, { Authorization: "Bearer not-valid" },
    );
    expect(invalid.res.status).toBe(401);
    expect(vi.mocked(dispatch)).not.toHaveBeenCalled();
  });

  it("returns -32601 for unknown methods and -32602 for bad params", async () => {
    const unknown = await rpc({ jsonrpc: "2.0", id: 1, method: "resources/read", params: {} });
    expect(unknown.data.error).toEqual({ code: -32601, message: "method not found: resources/read" });

    // 工具参数缺失属于工具执行失败，按 MCP 约定以 isError 结果返回（协议层 -32602 只用于 tools/call 本身的参数错误）。
    const badParams = await callTool("chat", { model: "deepseek-chat" });
    expect(badParams.data.result.isError).toBe(true);
    expect(badParams.data.result.content[0].text).toContain("messages");

    const badCallParams = await rpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: 42 } });
    expect(badCallParams.data.error.code).toBe(-32602);

    const unknownTool = await callTool("nope", {});
    expect(unknownTool.data.error.code).toBe(-32602);
    expect(unknownTool.data.error.message).toContain("unknown tool");
  });

  it("returns tool errors with 403/503 semantics instead of JSON-RPC errors", async () => {
    key.modelAllowlist = ["deepseek-chat"];
    const denied = await callTool("chat", { model: "gpt-4o", messages: [{ role: "user", content: "hi" }] });
    expect(denied.data.result.isError).toBe(true);
    expect(denied.data.result.content[0].text).toContain("(403)");
    expect(vi.mocked(dispatch)).not.toHaveBeenCalled();

    key.modelAllowlist = null;
    key.upstreamIds = [];
    const unavailable = await callTool("chat", { model: "deepseek-chat", messages: [{ role: "user", content: "hi" }] });
    expect(unavailable.data.result.isError).toBe(true);
    expect(unavailable.data.result.content[0].text).toContain("(503)");
  });

  it("does not leak upstream failures and reports empty or tool-call replies as errors", async () => {
    vi.mocked(dispatch).mockResolvedValueOnce(new Response("upstream secret", { status: 502 }));
    const failed = await callTool("chat", { model: "deepseek-chat", messages: [{ role: "user", content: "hi" }] });
    expect(failed.data.result.isError).toBe(true);
    expect(failed.data.result.content[0].text).toContain("HTTP 502");
    expect(failed.data.result.content[0].text).not.toContain("upstream secret");

    vi.mocked(dispatch).mockResolvedValueOnce(Response.json({
      choices: [{ message: { role: "assistant", content: "", tool_calls: [{ id: "1", type: "function" }] }, finish_reason: "tool_calls" }],
    }));
    const toolCalls = await callTool("chat", { model: "deepseek-chat", messages: [{ role: "user", content: "hi" }] });
    expect(toolCalls.data.result.isError).toBe(true);
    expect(toolCalls.data.result.content[0].text).toContain("tool calls");
  });

  it("resources/list and prompts/list are empty", async () => {
    expect((await rpc({ jsonrpc: "2.0", id: 1, method: "resources/list" })).data.result).toEqual({ resources: [] });
    expect((await rpc({ jsonrpc: "2.0", id: 2, method: "prompts/list" })).data.result).toEqual({ prompts: [] });
  });

  it("handles batch requests item by item and drops notifications", async () => {
    const { res, data } = await rpc([
      { jsonrpc: "2.0", id: "a", method: "ping" },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: "b", method: "nope" },
    ]);
    expect(res.status).toBe(200);
    expect(data).toEqual([
      { jsonrpc: "2.0", id: "a", result: {} },
      { jsonrpc: "2.0", id: "b", error: { code: -32601, message: "method not found: nope" } },
    ]);
  });

  it("returns -32700 for unparsable JSON", async () => {
    const { res, data } = await rpc("not json");
    expect(res.status).toBe(200);
    expect(data.error).toEqual({ code: -32700, message: "parse error" });
  });

  it("GET /mcp returns 405 because stateless mode has no SSE stream", async () => {
    const res = await worker.fetch(new Request("https://gateway.example.com/mcp", { headers: headers() }), env, ctx);
    expect(res.status).toBe(405);
  });
});
