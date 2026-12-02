import { bodyTooLarge, createApi } from "../api.js";
import { HttpError } from "../http-error.js";
import { SitesWorkspaceStore } from "./store.js";

async function readWebBody({ webRequest }, limit) {
  if (Number(webRequest.headers.get("Content-Length")) > limit) throw bodyTooLarge();
  if (!webRequest.body) return "";
  const reader = webRequest.body.getReader();
  const decoder = new TextDecoder();
  const parts = [];
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) {
        await reader.cancel();
        throw bodyTooLarge();
      }
      parts.push(decoder.decode(value, { stream: true }));
    }
    parts.push(decoder.decode());
    return parts.join("");
  } finally {
    reader.releaseLock();
  }
}

const unavailableModelMessage = "当前站点尚未配置模型服务。";
const modelClient = {
  config: () => ({ ready: false, model: "", provider: "", revision: 0, timeoutSeconds: 30, message: unavailableModelMessage }),
  chat() { throw new HttpError(503, "model_unconfigured", unavailableModelMessage); }
};

export function createSitesWorker({ assets, instanceId, version, binding }) {
  const routes = new Map(assets);
  return {
    async fetch(request, env) {
      const { host, pathname } = new URL(request.url);
      const headers = new Headers({
        "Cache-Control": "no-store",
        "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff"
      });
      const send = (status, type, body) => {
        headers.set("Content-Type", type);
        return new Response(request.method === "HEAD" ? null : body, { status, headers });
      };
      const json = (status, value) => send(status, "application/json; charset=utf-8", JSON.stringify(value));
      if (pathname.startsWith("/api/")) {
        if (!env[binding] && pathname !== "/api/health") {
          return json(503, { error: "storage_unavailable", message: "账号服务暂时不可用，请稍后重试。" });
        }
        const store = new SitesWorkspaceStore(env[binding], instanceId);
        const api = createApi(store, version, modelClient, {
          secureCookies: true, readBody: readWebBody, loginAttempts: store
        });
        let response;
        await api({
          method: request.method,
          headers: { ...Object.fromEntries(request.headers), host },
          socket: { remoteAddress: request.headers.get("CF-Connecting-IP") },
          webRequest: request
        }, { setHeader: (name, value) => headers.set(name, value) }, pathname, (status, value) => {
          response = json(status, value);
        });
        return response;
      }
      if (request.method !== "GET" && request.method !== "HEAD") {
        headers.set("Allow", "GET, HEAD");
        return json(405, { error: "method_not_allowed" });
      }
      const route = routes.get(pathname === "/index.html" ? "/" : pathname);
      if (!route) return json(404, { error: "not_found" });
      return send(200, route.type, route.body);
    }
  };
}
