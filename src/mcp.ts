// MCP Server：Streamable HTTP 无状态模式（协议版本 2025-03-26），手写最小实现，不引新依赖。
// 鉴权与 /v1 一致：Authorization: Bearer gw_… 或 x-api-key；工具调用复用 resolveTarget +
// dispatch（路由、白名单、破甲注入、用量统计），因此 /mcp 不走 /api 的管理员会话与同源校验。
import { dispatch } from "./dispatch.js";
import { listKeyModels } from "./models.js";
import { authenticateKey, resolveTarget } from "./router.js";
import type { Env } from "./types.js";

export const MCP_PROTOCOL_VERSION = "2025-03-26";
export const MCP_SERVER_INFO = { name: "worker-purge", version: "2.0.0" } as const;

const JSONRPC = "2.0";

export const MCP_TOOLS = [
  {
    name: "chat",
    description: "Send a non-streaming chat completion through the gateway (routing, model allowlist and overlay injection apply).",
    inputSchema: {
      type: "object",
      properties: {
        model: { type: "string", description: "Model name, e.g. deepseek-chat" },
        messages: {
          type: "array",
          description: "OpenAI-format messages, e.g. [{role: \"user\", content: \"hi\"}]",
          items: { type: "object", properties: { role: { type: "string" }, content: {} }, required: ["role", "content"] },
        },
        temperature: { type: "number" },
        max_tokens: { type: "integer" },
      },
      required: ["model", "messages"],
      additionalProperties: false,
    },
  },
  {
    name: "list_models",
    description: "List the models this client key can actually route to.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
] as const;

type JsonRpcId = string | number | null;
type RecordValue = Record<string, unknown>;

const isRecord = (value: unknown): value is RecordValue =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const hasId = (value: RecordValue): value is RecordValue & { id: string | number } =>
  typeof value.id === "string" || typeof value.id === "number";
const rpcIdOf = (value: unknown): JsonRpcId => (isRecord(value) && hasId(value) ? value.id : null);

function rpcResult(id: JsonRpcId, result: unknown) {
  return { jsonrpc: JSONRPC, id, result };
}
function rpcError(id: JsonRpcId, code: number, message: string) {
  return { jsonrpc: JSONRPC, id, error: { code, message } };
}
function toolText(text: string) {
  return { content: [{ type: "text", text }], isError: false };
}
function toolError(text: string) {
  return { content: [{ type: "text", text }], isError: true };
}
function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function clientToken(request: Request) {
  return (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim()
    || request.headers.get("x-api-key") || "";
}

/** 从上游的 OpenAI 形状回复里取正文；返回 null 表示没有可用文本。 */
function replyText(data: unknown): string | null {
  const message = (data as { choices?: { message?: { content?: unknown; tool_calls?: unknown[] } }[] })
    ?.choices?.[0]?.message;
  if (!message) return null;
  if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) return null;
  const content = message.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const text = content
      .map((part) => (typeof part === "string" ? part : part?.type === "text" ? String(part.text ?? "") : ""))
      .join("");
    return text;
  }
  return null;
}

async function callChat(
  request: Request, env: Env, ctx: ExecutionContext, token: string, args: unknown,
): Promise<RecordValue> {
  if (!isRecord(args)) return toolError("invalid params: arguments must be an object");
  const { model, messages, temperature, max_tokens } = args as RecordValue;
  if (typeof model !== "string" || !model.trim()) return toolError("invalid params: model is required");
  if (!Array.isArray(messages) || messages.length === 0) {
    return toolError("invalid params: messages must be a non-empty array");
  }
  for (const message of messages) {
    if (!isRecord(message) || typeof message.role !== "string" || !message.role
      || !("content" in message) || message.content === undefined || message.content === null) {
      return toolError("invalid params: each message needs a role and content");
    }
  }
  if (temperature !== undefined && (typeof temperature !== "number" || !Number.isFinite(temperature))) {
    return toolError("invalid params: temperature must be a number");
  }
  if (max_tokens !== undefined && (!Number.isInteger(max_tokens) || (max_tokens as number) <= 0)) {
    return toolError("invalid params: max_tokens must be a positive integer");
  }

  const resolved = await resolveTarget(env.DB, token, model);
  if (resolved.error || !resolved.target) {
    const status = resolved.error?.status ?? 503;
    return toolError(`${resolved.error?.message || "route failed"} (${status})`);
  }

  const body: RecordValue = { model, messages, stream: false };
  if (temperature !== undefined) body.temperature = temperature;
  if (max_tokens !== undefined) body.max_tokens = max_tokens;
  const observed = { applied: null as boolean | null };
  let response: Response;
  try {
    response = await dispatch(request, env, resolved.target, "openai", ctx, body, observed);
  } catch {
    return toolError("upstream request failed");
  }
  if (!response.ok) return toolError(`upstream request failed (HTTP ${response.status})`);
  const data = await response.json().catch(() => null);
  if (!isRecord(data)) return toolError("upstream returned non-json");
  const text = replyText(data);
  if (text === null) {
    const message = (data as { choices?: { message?: { tool_calls?: unknown[] } }[] })?.choices?.[0]?.message;
    if (Array.isArray(message?.tool_calls) && message.tool_calls.length > 0) {
      return toolError("model returned tool calls, which are not supported by the MCP chat tool");
    }
    return toolError("upstream returned an empty reply");
  }
  return toolText(text);
}

async function callListModels(env: Env, key: Awaited<ReturnType<typeof authenticateKey>>): Promise<RecordValue> {
  if (!key) return toolError("invalid api key");
  try {
    const { data, failed, total } = await listKeyModels(env, key);
    if (failed && failed === total) return toolError("upstream model catalog unavailable");
    return toolText(JSON.stringify({ object: "list", data }));
  } catch {
    return toolError("model catalog unavailable");
  }
}

async function callTool(
  request: Request, env: Env, ctx: ExecutionContext, token: string, key: NonNullable<Awaited<ReturnType<typeof authenticateKey>>>,
  params: unknown,
): Promise<{ result: RecordValue } | { error: { code: number; message: string } }> {
  if (!isRecord(params)) return { error: { code: -32602, message: "invalid params" } };
  const { name, arguments: args } = params as RecordValue;
  if (typeof name !== "string" || !name) return { error: { code: -32602, message: "invalid params: name is required" } };
  if (args !== undefined && !isRecord(args)) return { error: { code: -32602, message: "invalid params: arguments must be an object" } };
  switch (name) {
    case "chat": return { result: await callChat(request, env, ctx, token, args ?? {}) };
    case "list_models": return { result: await callListModels(env, key) };
    default: return { error: { code: -32602, message: `unknown tool: ${name}` } };
  }
}

async function processRequest(
  request: Request, env: Env, ctx: ExecutionContext, token: string,
  key: NonNullable<Awaited<ReturnType<typeof authenticateKey>>>, raw: unknown,
): Promise<RecordValue | null> {
  // 通知（无 id）一律不回包；未知通知也静默丢弃。
  if (!isRecord(raw)) return rpcError(null, -32600, "invalid request");
  if (raw.jsonrpc !== JSONRPC || typeof raw.method !== "string") {
    return hasId(raw) ? rpcError(raw.id, -32600, "invalid request") : null;
  }
  const id = rpcIdOf(raw);
  const isNotification = !hasId(raw);
  try {
    switch (raw.method) {
      case "initialize": {
        const params = raw.params;
        if (params !== undefined && !isRecord(params)) return rpcError(id, -32602, "invalid params");
        const protocolVersion = typeof (params as RecordValue)?.protocolVersion === "string"
          ? (params as RecordValue).protocolVersion as string
          : MCP_PROTOCOL_VERSION;
        return rpcResult(id, {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { ...MCP_SERVER_INFO },
        });
      }
      case "notifications/initialized":
      case "notifications/cancelled":
      case "notifications/progress":
        return null;
      case "ping":
        return rpcResult(id, {});
      case "tools/list":
        return rpcResult(id, { tools: MCP_TOOLS });
      case "tools/call": {
        const outcome = await callTool(request, env, ctx, token, key, raw.params);
        if ("error" in outcome) return rpcError(id, outcome.error.code, outcome.error.message);
        return rpcResult(id, outcome.result);
      }
      case "resources/list":
        return rpcResult(id, { resources: [] });
      case "prompts/list":
        return rpcResult(id, { prompts: [] });
      default:
        return isNotification ? null : rpcError(id, -32601, `method not found: ${raw.method}`);
    }
  } catch {
    return isNotification ? null : rpcError(id, -32603, "internal error");
  }
}

/**
 * POST /mcp：MCP Streamable HTTP（无状态，不用 SSE、不记会话）。
 * GET / 其他方法：405。鉴权失败时返回 HTTP 401 + JSON-RPC 错误（-32000）。
 */
export async function handleMcp(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  if (request.method !== "POST") {
    return jsonResponse({ error: { message: "method not allowed" } }, 405);
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonResponse(rpcError(null, -32700, "parse error"));
  }

  const token = clientToken(request);
  if (!token) return jsonResponse(rpcError(rpcIdOf(body), -32000, "missing api key"), 401);
  let key: Awaited<ReturnType<typeof authenticateKey>>;
  try {
    key = await authenticateKey(env.DB, token);
  } catch {
    return jsonResponse(rpcError(rpcIdOf(body), -32000, "invalid api key"), 401);
  }
  if (!key) return jsonResponse(rpcError(rpcIdOf(body), -32000, "invalid api key"), 401);

  if (Array.isArray(body)) {
    if (body.length === 0) return jsonResponse(rpcError(null, -32600, "invalid request"));
    const results: unknown[] = [];
    for (const item of body) {
      const result = await processRequest(request, env, ctx, token, key, item);
      if (result !== null) results.push(result);
    }
    if (results.length === 0) return new Response(null, { status: 204 });
    return jsonResponse(results);
  }
  const result = await processRequest(request, env, ctx, token, key, body);
  if (result === null) return new Response(null, { status: 204 });
  return jsonResponse(result);
}
