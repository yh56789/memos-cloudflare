import type { Env } from "../types";
import { authenticate } from "./auth";

// 轻量 SSE 端点：长连接 + 注释心跳，避免前端在未实现接口时以 1s→30s 指数退避重连。
// 心跳复用同一条 HTTP 连接，不产生新的 Worker 请求；5 分钟后正常结束让前端重连。

const HEARTBEAT_INTERVAL_MS = 20_000;
const STREAM_LIFETIME_MS = 5 * 60_000;

export const handleSse = async (request: Request, env: Env): Promise<Response> => {
  const auth = await authenticate(request, env);
  if (!auth) {
    return new Response("Unauthorized", {
      status: 401,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }

  const encoder = new TextEncoder();
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let lifetimeTimer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  const cleanup = () => {
    closed = true;
    if (heartbeatTimer !== undefined) clearInterval(heartbeatTimer);
    if (lifetimeTimer !== undefined) clearTimeout(lifetimeTimer);
  };

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(": connected\n\n"));
      heartbeatTimer = setInterval(() => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(": heartbeat\n\n"));
        } catch {
          cleanup();
        }
      }, HEARTBEAT_INTERVAL_MS);
      lifetimeTimer = setTimeout(() => {
        if (closed) return;
        cleanup();
        try {
          controller.close();
        } catch {
          // 客户端可能已经断开
        }
      }, STREAM_LIFETIME_MS);
      request.signal?.addEventListener("abort", cleanup, { once: true });
    },
    cancel() {
      cleanup();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
};
