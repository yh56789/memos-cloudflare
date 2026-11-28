import { Hono } from "hono";
import type { Env } from "../types";
import { ConnectError, internal, unauthenticated, unimplemented } from "./connect";
import { authenticate, type AuthContext } from "./auth";

// 每个 RPC handler 收到解析后的请求 JSON 与上下文，返回响应 JSON。
export interface RpcContext {
  env: Env;
  req: Request;
  auth: AuthContext | null;
  /** 响应上的 Set-Cookie 等额外头，由 handler 按需写入 */
  responseHeaders: Headers;
}

export type RpcHandler = (request: any, ctx: RpcContext) => Promise<Record<string, unknown>>;

type AuthPolicy = "required" | "optional";

interface RpcRegistration {
  handler: RpcHandler;
  auth: AuthPolicy;
}

const registry = new Map<string, RpcRegistration>();

// 26.11.2 上游把 proto 包名从 memos.api.v1 改为 memos.api。两种 key 都注册，
// 保证同一 handler 同时服务新旧前端。
const PACKAGES = ["memos.api.v1", "memos.api"];

export function rpc(service: string, method: string, auth: AuthPolicy, handler: RpcHandler) {
  const registration = { handler, auth };
  for (const pkg of PACKAGES) registry.set(`${pkg}.${service}/${method}`, registration);
}

/** 为已注册方法再加一个别名方法名（两种包名都生效），用于新旧 RPC 名兼容。 */
export function rpcAlias(service: string, method: string, aliasMethod: string) {
  for (const pkg of PACKAGES) {
    const registration = registry.get(`${pkg}.${service}/${method}`);
    if (registration) registry.set(`${pkg}.${service}/${aliasMethod}`, registration);
  }
}

// ============================================================================
// google.protobuf.FieldMask 归一化
// connect-es / @bufbuild/protobuf 按 proto3 JSON 规范把 FieldMask 序列化为
// **逗号分隔的 lowerCamelCase 字符串**（例如 updateMask: "displayName,avatarUrl"），
// 而不是 { paths: [...] } 对象。本后端各 handler 统一按 req.updateMask.paths 读取，
// 故在 RPC 边界把字符串/数组/对象三种形态统一还原为 { paths: string[] }，
// 且每条 path 统一转成 snake_case（handler 的 switch 用 snake_case）。
// 注意：只处理 updateMask 字段本身，不做全局键名转换，避免破坏 idp.config /
// memo.property 等自由 JSON。
// ============================================================================

const toSnakePath = (p: string): string => p.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

const parseFieldMaskValue = (v: unknown): { paths: string[] } | null => {
  if (typeof v === "string") {
    return { paths: v.split(",").map((s) => s.trim()).filter(Boolean).map(toSnakePath) };
  }
  if (Array.isArray(v)) {
    return { paths: v.filter((x): x is string => typeof x === "string").map(toSnakePath) };
  }
  if (v && typeof v === "object" && Array.isArray((v as { paths?: unknown }).paths)) {
    return {
      paths: (v as { paths: unknown[] }).paths
        .filter((x): x is string => typeof x === "string")
        .map(toSnakePath),
    };
  }
  return null;
};

const normalizeFieldMasks = (obj: unknown): void => {
  if (Array.isArray(obj)) {
    for (const item of obj) normalizeFieldMasks(item);
    return;
  }
  if (!obj || typeof obj !== "object") return;
  const rec = obj as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (key === "updateMask" || key === "update_mask") {
      const normalized = parseFieldMaskValue(rec[key]);
      if (normalized) {
        rec.updateMask = normalized;
        if (key !== "updateMask") delete rec[key];
      }
    } else {
      normalizeFieldMasks(rec[key]);
    }
  }
};

/** 挂载 Connect JSON 路由。RPC 为 POST /memos.api[.v1].<Service>/<Method> */
export function mountConnectRoutes(app: Hono<{ Bindings: Env }>) {
  // 路径形如 /memos.api.MemoService/ListMemos 或 /memos.api.v1.MemoService/ListMemos。
  // “.”不是段分隔符，Hono 段内不支持静态前缀混写，这里用段内正则参数匹配整个 service 全名。
  // 两种包名分别注册路由，避免在 Hono 路径模式里混用可选分组。
  for (const pattern of [
    "/:service{memos\\.api\\.v1\\.[A-Za-z]+}/:method",
    "/:service{memos\\.api\\.[A-Za-z]+}/:method",
  ]) {
  app.post(pattern, async (c) => {
    const key = `${c.req.param("service")}/${c.req.param("method")}`;
    const registration = registry.get(key);

    try {
      if (!registration) {
        throw unimplemented(key);
      }

      let requestBody: any = {};
      const raw = await c.req.text();
      if (raw) {
        try {
          requestBody = JSON.parse(raw);
          // 归一化 FieldMask（proto3 JSON 是逗号分隔字符串）
          normalizeFieldMasks(requestBody);
        } catch {
          throw new ConnectError("invalid_argument", "malformed JSON request body");
        }
      }

      const auth = await authenticate(c.req.raw, c.env);
      if (registration.auth === "required" && !auth) {
        throw unauthenticated();
      }

      const responseHeaders = new Headers();
      const result = await registration.handler(requestBody, {
        env: c.env,
        req: c.req.raw,
        auth,
        responseHeaders,
      });

      responseHeaders.set("Content-Type", "application/json");
      // 出站按 proto3 JSON（camelCase）序列化；connect-es 同时接受 camelCase/snake_case
      return new Response(JSON.stringify(result ?? {}), { status: 200, headers: responseHeaders });
    } catch (err) {
      const connectErr =
        err instanceof ConnectError ? err : internal(err instanceof Error ? err.message : "unknown error");
      if (!(err instanceof ConnectError)) {
        console.error(`RPC ${key} failed:`, err);
      }
      return new Response(JSON.stringify(connectErr.toBody()), {
        status: connectErr.httpStatus,
        headers: { "Content-Type": "application/json" },
      });
    }
  });
  }
}
