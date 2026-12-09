// 入口：网关转发 + 面板静态资源 + 管理 API 路由
// /admin 与 /api/* 可被 Cloudflare Access 统一保护；/v1/*、/health、/ready、/setup 不需要 Access。
import type { Env } from "./types.js";
import { migrate } from "./lib/db.js";
import { verifySession, buildSessionCookie, validatePassword, RateLimiter, SESSION_COOKIE } from "./lib/auth.js";
import { accessConfigured, verifyAccessJwt } from "./lib/access.js";
import { handleAdmin } from "./api/admin.js";
import { handleMcp } from "./mcp.js";
import { authenticateKey, resolveTarget } from "./router.js";
import { listKeyModels } from "./models.js";
import { dispatch } from "./dispatch.js";
import { logAudit } from "./repo/audit.js";
import { recordRequest, purgeExpired, type Transcript } from './repo/requests.js';
import { lastUserText, observeText } from './lib/transcript.js';
import { checkReadiness, configurationIssues } from './lib/readiness.js';

const j = (obj: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json; charset=utf-8", ...extra } });

function corsHeaders(env: Env): Record<string, string> {
  const origin = env.ALLOWED_ORIGIN || "*";
  const h: Record<string, string> = {
    "access-control-allow-methods": "POST, GET, OPTIONS, PUT, DELETE",
    "access-control-allow-headers": "authorization, content-type, x-api-key, x-record-content",
    vary: "Origin",
  };
  if (origin === "*") {
    h["access-control-allow-origin"] = "*";
  } else {
    h["access-control-allow-origin"] = origin;
    h["access-control-allow-credentials"] = "true";
  }
  return h;
}

function withCors(response: Response, cors: Record<string, string>): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(cors)) {
    if (name === "vary" && headers.has(name)) {
      const fields = headers.get(name)!.split(",").map((field) => field.trim().toLowerCase());
      if (!fields.includes(value.toLowerCase()) && !fields.includes("*")) headers.append(name, value);
    } else headers.set(name, value);
  }
  // 保留原始 body stream，避免为添加响应头缓冲或消费 SSE。
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

const MODEL_PATHS = new Set(["/models", "/v1/models", "/v1/v1/models"]);

const loginLimiter = new RateLimiter(5, 60_000);

export default {
  async scheduled(_event: ScheduledController, env: Env) { await migrate(env); await purgeExpired(env.DB); },
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const cors = corsHeaders(env);

    // 存活检查不访问数据库；就绪检查覆盖配置和实际 D1 连接。
    if (url.pathname === "/health") return j({ ok: true, ts: Date.now() }, 200, { ...cors, "cache-control": "no-store" });
    if (url.pathname === "/ready" && request.method === "GET") {
      const readiness = await checkReadiness(env);
      return j(readiness, readiness.ok ? 200 : 503, { ...cors, "cache-control": "no-store" });
    }
    if (url.pathname === "/") return Response.redirect(new URL("/admin", url).toString(), 302);
    if (url.pathname === "/setup" || url.pathname === "/setup.html") return serveAsset(env, request, "/setup.html", cors);
    if (url.pathname === "/setup.js" || url.pathname === "/setup.css") return serveAsset(env, request, url.pathname, cors);

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

    // 静态页面先于 D1 初始化：配置缺失时仍可显示自检结果和修复说明。
    // admin.html 与 /admin 走同一保护路径，避免直接访问静态文件绕过 Access。
    const panelPath = url.pathname.startsWith("/admin") || url.pathname.startsWith("/api/");
    let accessVerified = false;
    if (panelPath && accessConfigured(env)) {
      const result = await verifyAccessJwt(request, env);
      if (!result.ok) {
        console.warn("access denied:", result.reason);
        return j({ error: { message: "cloudflare access required" } }, 403, cors);
      }
      accessVerified = true;
    }
    if (url.pathname === "/admin" || url.pathname === "/admin/" || url.pathname === "/admin.html") return serveAsset(env, request, "/admin.html", cors);
    if (url.pathname === "/admin.css" || url.pathname === "/admin.js") return serveAsset(env, request, url.pathname, cors);

    // 宽容匹配：/chat/completions、/v1/chat/completions、/v1/v1/chat/completions 都接受
    const isChatPath = url.pathname.endsWith("/chat/completions");
    const isMessagesPath = url.pathname.endsWith("/messages");
    const databasePath = MODEL_PATHS.has(url.pathname) || isChatPath || isMessagesPath || url.pathname === "/mcp" || url.pathname.startsWith("/api/");
    if (!databasePath) return j({ error: { message: "not found" } }, 404, cors);
    try {
      await migrate(env);
    } catch {
      console.error("database initialization unavailable");
      return j({ error: { message: "数据库初始化失败，请检查 DB 绑定并访问 /ready 查看状态。", code: "database_unavailable", field: "DB" } }, 503, { ...cors, "cache-control": "no-store" });
    }

    if (request.method === "GET" && MODEL_PATHS.has(url.pathname)) return handleModels(request, env, cors);
    if (request.method === "POST" && (isChatPath || isMessagesPath)) {
      return withCors(await handleGateway(request, env, ctx, isMessagesPath ? "anthropic" : "openai", cors), cors);
    }

    // MCP Server（Streamable HTTP 无状态）：鉴权与 /v1 一致，不走 /api 的管理员会话与同源校验。
    if (url.pathname === "/mcp") return withCors(await handleMcp(request, env, ctx), cors);

    if (url.pathname.startsWith("/api/")) {
      // CSRF：写操作做同源校验（配合 SameSite=Strict cookie 双保险）
      const origin = request.headers.get("origin");
      if (origin && request.method !== "GET") {
        let sameOrigin = false;
        try {
          sameOrigin = new URL(origin).host === url.host;
        } catch {
          sameOrigin = false;
        }
        if (!sameOrigin) return j({ error: { message: "cross-origin request blocked" } }, 403, cors);
      }

      if (url.pathname === "/api/auth/login") return handleLogin(request, env, cors);

      const accessOnly = env.ACCESS_ONLY === "on" && accessVerified;
      const session = await verifySession(request.headers.get("cookie"), env.SESSION_SECRET || "");
      if (!session && !accessOnly) return j({ error: { message: "unauthorized" } }, 401, cors);

      if (url.pathname === "/api/auth/logout") {
        if (request.method !== "POST") return j({ error: { message: "method not allowed" } }, 405, cors);
        return j({ ok: true }, 200, {
          ...cors,
          "set-cookie": `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`,
        });
      }
      if (url.pathname === "/api/auth/me") {
        if (request.method !== "GET") return j({ error: { message: "method not allowed" } }, 405, cors);
        return j({ ok: true, access: accessVerified }, 200, cors);
      }

      return handleAdmin(request, env, url, cors);
    }

    return j({ error: { message: "not found" } }, 404, cors);
  },
};

async function serveAsset(env: Env, request: Request, path: string, cors: Record<string, string>) {
  if (!env.ASSETS) return new Response("assets binding missing", { status: 500, headers: { ...cors, "content-type": "text/plain" } });
  const resp = await env.ASSETS.fetch(new URL(path, request.url).toString());
  const headers = new Headers(resp.headers);
  for (const [k, v] of Object.entries(cors)) headers.set(k, v);
  return new Response(resp.body, { status: resp.status, headers });
}

function clientToken(request: Request) {
  return (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim() || request.headers.get("x-api-key") || "";
}

async function handleModels(request: Request, env: Env, cors: Record<string, string>) {
  const headers = { ...cors, "cache-control": "private, no-store", "access-control-expose-headers": "x-model-catalog-partial" };
  const token = clientToken(request);
  if (!token) return j({ error: { message: "missing api key", type: "authentication_error" } }, 401, headers);
  try {
    const key = await authenticateKey(env.DB, token);
    if (!key) return j({ error: { message: "invalid api key", type: "authentication_error" } }, 401, headers);
    const { data, failed, total } = await listKeyModels(env, key);
    if (failed && failed === total) return j({ error: { message: "upstream model catalog unavailable" } }, 502, headers);
    return j({ object: "list", data }, 200, failed ? { ...headers, "x-model-catalog-partial": "true" } : headers);
  } catch {
    return j({ error: { message: "model catalog unavailable" } }, 503, headers);
  }
}

async function handleGateway(request: Request, env: Env, ctx: ExecutionContext, kind: "openai" | "anthropic", cors: Record<string, string>) {
  const token = clientToken(request);
  if (!token) return j({ error: { message: "missing api key", type: "authentication_error" } }, 401, cors);

  const body = (await request.json().catch(() => null)) as any;
  if (!body || typeof body !== "object") return j({ error: { message: "invalid json" } }, 400, cors);

  const res = await resolveTarget(env.DB, token, String(body.model || ""));
  if (res.error || !res.target) return j({ error: { message: res.error?.message || "route failed" } }, res.error?.status || 503, cors);
  const observed = { applied: null as boolean | null };
  const ts = Math.floor(Date.now() / 1000);
  const target = res.target;
  const preference = request.headers.get('x-record-content');
  const capture = preference === null ? target.apiKey.captureContent : preference === '1';
  const text = capture ? lastUserText(body.messages) : undefined;
  const response = await dispatch(request, env, target, kind, ctx, body, observed)
    .catch(() => j({ error: { message: 'upstream request failed' } }, 502, cors));
  const save = (transcript?: Transcript) => ctx.waitUntil(recordRequest(env, {
    ts, model: target.model, upstream: target.upstream.name, status: response.status, stream: !!body.stream, applied: observed.applied,
  }, transcript).catch(() => console.warn('request record unavailable')));
  if (text) return observeText(response, text, save);
  save(); return response;
}

async function loginAllowed(env: Env, ip: string): Promise<boolean> {
  try {
    const r = await env.DB.prepare("SELECT COUNT(*) AS c FROM audit_log WHERE action = 'login_fail' AND ip = ? AND ts > ?")
      .bind(ip, Math.floor(Date.now() / 1000) - 60)
      .first();
    return Number((r as any)?.c ?? 0) < 5;
  } catch {
    return false;
  }
}

async function handleLogin(request: Request, env: Env, cors: Record<string, string>) {
  if (request.method !== "POST") return j({ error: { message: "method not allowed" } }, 405, cors);

  const authIssues = configurationIssues({ ...env, ACCESS_ONLY: undefined }).filter((issue) =>
    ["ADMIN_PASSWORD", "ADMIN_PASSWORD_HASH", "SESSION_SECRET"].includes(issue.field),
  );
  if (authIssues.length) {
    console.error("admin auth not configured");
    return j({ error: { message: "管理员登录配置未完成，请访问 /ready 查看需要设置的字段。", code: "configuration_error" }, issues: authIssues }, 503, { ...cors, "cache-control": "no-store" });
  }

  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  if (!loginLimiter.check(ip)) return j({ error: { message: "too many attempts" } }, 429, cors);
  if (!(await loginAllowed(env, ip))) return j({ error: { message: "too many attempts" } }, 429, cors);

  const body = (await request.json().catch(() => ({}))) as any;
  const ok = await validatePassword(String(body?.password ?? ""), env);

  try {
    await logAudit(env.DB, { actor: "login", action: ok ? "login_ok" : "login_fail", detail: "", ip });
  } catch {
    /* 记录失败不影响认证结果 */
  }

  if (!ok) return j({ error: { message: "invalid password" } }, 401, cors);

  let cookie: string;
  try {
    cookie = await buildSessionCookie(env.SESSION_SECRET ?? "");
  } catch {
    return j({ error: { message: "session unavailable" } }, 500, cors);
  }
  return j({ ok: true }, 200, { ...cors, "set-cookie": cookie });
}
