import http from "node:http";
import net from "node:net";
import path from "node:path";
import type { Duplex } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { silentLogger } from "../src/main/logger";
import {
  CompanionProxy,
  createPinnedLookup,
  type CompanionProxyOptions,
  type SignResponse,
} from "../src/main/proxy";

const BOOTSTRAP = "bootstrap-secret-token";
const SESSION = "session-secret-token";
const SIGN = "sign-secret-token";
const COOKIE = `bili_rechat_companion=${SESSION}`;

interface RawResponse {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

interface UpstreamFixture {
  server: http.Server;
  port: number;
  hits: Array<{ method: string; url: string }>;
  upgradeHits: Array<{ url: string; cookie: string | undefined }>;
  upgradedSockets: Set<Duplex>;
}

interface ProxyFixture<T extends CompanionProxy = CompanionProxy> {
  proxy: T;
  port: number;
  upstream: UpstreamFixture;
}

const cleanups: Array<() => Promise<void> | void> = [];

function request(
  port: number,
  requestPath: string,
  options: {
    method?: string;
    headers?: Record<string, string | number>;
    body?: string | Buffer;
  } = {},
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: requestPath,
        method: options.method ?? "GET",
        headers: {
          host: `127.0.0.1:${port}`,
          ...options.headers,
        },
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

async function startUpstream(): Promise<UpstreamFixture> {
  const hits: Array<{ method: string; url: string }> = [];
  const upgradeHits: Array<{ url: string; cookie: string | undefined }> = [];
  const upgradedSockets = new Set<Duplex>();
  const server = http.createServer((req, res) => {
    hits.push({ method: req.method ?? "", url: req.url ?? "" });
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      if (pathname === "/api/echo") {
        res.writeHead(200, {
          "content-type": "application/json",
          "set-cookie": "upstream=1; Path=/",
        });
        res.end(
          JSON.stringify({
            method: req.method,
            url: req.url,
            host: req.headers.host,
            origin: req.headers.origin ?? null,
            cookie: req.headers.cookie ?? null,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
        return;
      }
      if (pathname === "/api/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"ok":true}');
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<html>rechat console</html>");
    });
  });
  server.on("upgrade", (req, socket) => {
    upgradeHits.push({ url: req.url ?? "", cookie: req.headers.cookie });
    upgradedSockets.add(socket);
    socket.once("close", () => upgradedSockets.delete(socket));
    if (req.url !== "/overlay/ws") {
      socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      return;
    }
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: dummy\r\n\r\n",
    );
    socket.on("data", (chunk: Buffer) => {
      socket.write(`echo:${chunk.toString("utf8")}`);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address !== "object") throw new Error("mock server failed");
  cleanups.push(async () => {
    for (const socket of upgradedSockets) socket.destroy();
    upgradedSockets.clear();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { server, port: address.port, hits, upgradeHits, upgradedSockets };
}

async function startFixture<T extends CompanionProxy = CompanionProxy>(
  options: Partial<CompanionProxyOptions> = {},
  proxyClass: new (options: CompanionProxyOptions) => T = CompanionProxy as new (
    options: CompanionProxyOptions,
  ) => T,
): Promise<ProxyFixture<T>> {
  const upstream = await startUpstream();
  const proxy = new proxyClass({
    upstreamPort: upstream.port,
    upstreamHttps: false,
    bootstrapToken: BOOTSTRAP,
    sessionToken: SESSION,
    signToken: SIGN,
    logger: silentLogger,
    ...options,
  });
  const port = await proxy.start();
  cleanups.push(async () => {
    await proxy.close();
  });
  return { proxy, port, upstream };
}

afterEach(async () => {
  for (const cleanup of cleanups.reverse().splice(0)) {
    await cleanup();
  }
});

describe("CompanionProxy HTTP security", () => {
  it("hides console and overlay routes without a session cookie", async () => {
    const { port, upstream } = await startFixture();
    expect((await request(port, "/api/health")).statusCode).toBe(404);
    expect((await request(port, "/")).statusCode).toBe(404);
    expect((await request(port, "/overlay")).statusCode).toBe(404);
    expect(upstream.hits).toHaveLength(0);

    const bootstrap = await request(port, `/__companion/open/${BOOTSTRAP}`);
    expect(bootstrap.statusCode).toBe(302);
    const cookie = bootstrap.headers["set-cookie"]?.[0]?.split(";")[0] ?? "";
    expect(cookie).toBe(COOKIE);

    const hostileHost = await request(port, "/api/health", {
      headers: { host: "evil.example", cookie: COOKIE },
    });
    expect(hostileHost.statusCode).toBe(404);
    expect((await request(port, "/api/health", { headers: { cookie } })).statusCode).toBe(200);
  });

  it("consumes the bootstrap token once and rejects wrong tokens", async () => {
    const { port } = await startFixture();
    expect((await request(port, "/__companion/open/wrong")).statusCode).toBe(404);
    const first = await request(port, `/__companion/open/${BOOTSTRAP}`);
    expect(first.statusCode).toBe(302);
    expect(first.headers.location).toBe("/");
    expect(first.headers["set-cookie"]?.[0]).toContain("HttpOnly");
    expect(first.headers["set-cookie"]?.[0]).toContain("SameSite=Strict");
    expect((await request(port, `/__companion/open/${BOOTSTRAP}`)).statusCode).toBe(404);
  });

  it("proxies the console with the original Host/Origin and strips its own cookie", async () => {
    const { port, upstream } = await startFixture();
    await request(port, `/__companion/open/${BOOTSTRAP}`);
    const origin = `http://127.0.0.1:${port}`;
    const echo = await request(port, "/api/echo?x=1", {
      method: "POST",
      headers: {
        cookie: `theme=dark; ${COOKIE}; other=1`,
        origin,
        "content-type": "application/json",
      },
      body: '{"hello":"world"}',
    });
    expect(echo.statusCode).toBe(200);
    const parsed = JSON.parse(echo.body);
    expect(parsed).toMatchObject({
      method: "POST",
      url: "/api/echo?x=1",
      host: `127.0.0.1:${port}`,
      origin,
      cookie: "theme=dark; other=1",
      body: '{"hello":"world"}',
    });
    expect(echo.headers["set-cookie"]).toEqual(["upstream=1; Path=/"]);
    expect(upstream.hits).toEqual([{ method: "POST", url: "/api/echo?x=1" }]);
  });

  it("does not expose internal companion routes after authentication", async () => {
    const { port, upstream } = await startFixture();
    const headers = { cookie: COOKIE };
    expect(
      (await request(port, "/__companion/overlay-chrome", { headers })).statusCode,
    ).toBe(404);
    expect(
      (await request(port, "/__companion/not-a-file", { headers })).statusCode,
    ).toBe(404);
    expect(upstream.hits).toHaveLength(0);
  });
});

describe("CompanionProxy WebSocket forwarding", () => {
  async function rawUpgrade(
    port: number,
    cookie: string | undefined,
  ): Promise<{ head: string; socket: net.Socket }> {
    return new Promise((resolve, reject) => {
      const socket = net.connect({ host: "127.0.0.1", port }, () => {
        socket.write(
          [
            "GET /overlay/ws HTTP/1.1",
            `Host: 127.0.0.1:${port}`,
            "Connection: Upgrade",
            "Upgrade: websocket",
            "Sec-WebSocket-Version: 13",
            "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
            ...(cookie ? [`Cookie: ${cookie}`] : []),
            "",
            "",
          ].join("\r\n"),
        );
      });
      let buffer = "";
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        socket.destroy();
        reject(new Error("upgrade timeout"));
      }, 3000);
      const onData = (chunk: Buffer): void => {
        buffer += chunk.toString("latin1");
        if (buffer.includes("\r\n\r\n")) {
          settled = true;
          clearTimeout(timer);
          socket.off("data", onData);
          resolve({ head: buffer, socket });
        }
      };
      socket.on("data", onData);
      socket.on("error", (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      });
    });
  }

  it("rejects upgrade handshakes without the session cookie", async () => {
    const { port, upstream } = await startFixture();
    const result = await rawUpgrade(port, undefined);
    expect(result.head).toContain("404");
    result.socket.destroy();
    expect(upstream.upgradeHits).toHaveLength(0);
  });

  it("authenticates and pipes upgrade traffic in both directions", async () => {
    const { port, upstream } = await startFixture();
    const result = await rawUpgrade(port, `other=1; ${COOKIE}`);
    expect(result.head).toContain("101 Switching Protocols");
    result.socket.write("ping");
    const echoed = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("echo timeout")), 2000);
      result.socket.once("data", (chunk: Buffer) => {
        clearTimeout(timer);
        resolve(chunk.toString("utf8"));
      });
    });
    expect(echoed).toContain("echo:ping");
    expect(upstream.upgradeHits).toEqual([
      { url: "/overlay/ws", cookie: "other=1" },
    ]);
    result.socket.destroy();
  });
});

class SignRouteProxy extends CompanionProxy {
  calls: Array<{ pinnedIp: string | null; body: string; contentType: string }> = [];
  responses: Array<{ statusCode: number; body: string } | Error> = [];

  override async requestSign(
    body: Buffer,
    contentType: string,
    pinnedIp: string | null,
  ): Promise<Omit<SignResponse, "route">> {
    this.calls.push({ pinnedIp, body: body.toString("utf8"), contentType });
    const next = this.responses.shift();
    if (!next) throw new Error("no mocked response");
    if (next instanceof Error) throw next;
    return {
      statusCode: next.statusCode,
      contentType: "application/json",
      body: Buffer.from(next.body),
    };
  }
}

describe("signature relay routing", () => {
  it("builds a pinned lookup that supports both single and all-address queries", () => {
    const lookup = createPinnedLookup("203.0.113.9") as unknown as (
      hostname: string,
      options: { all?: boolean },
      callback: (...args: unknown[]) => void,
    ) => void;
    let single: unknown[] = [];
    let all: unknown[] = [];
    lookup("rechat.kre3.net", {}, (...args) => {
      single = args;
    });
    lookup("rechat.kre3.net", { all: true }, (...args) => {
      all = args;
    });
    expect(single).toEqual([null, "203.0.113.9", 4]);
    expect(all).toEqual([null, [{ address: "203.0.113.9", family: 4 }]]);
    expect(() => createPinnedLookup("not-an-ip")).toThrow(/invalid pinned IP/);
  });

  it("only accepts POST on the exact tokenized sign path", async () => {
    const { proxy, port } = await startFixture<SignRouteProxy>(
      { pinnedIp: "203.0.113.9" },
      SignRouteProxy,
    );
    const pathName = `/__sign/${SIGN}/sign/bopen`;
    expect((await request(port, pathName)).statusCode).toBe(405);
    expect((await request(port, `/__sign/wrong/sign/bopen`, { method: "POST" })).statusCode).toBe(404);
    expect((await request(port, `/__sign/${SIGN}/other`, { method: "POST" })).statusCode).toBe(404);
    proxy.responses.push({ statusCode: 200, body: '{"X-Sign":"ok"}' });
    const response = await request(port, pathName, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"app_id":"1800837288258","code":"secret"}',
    });
    expect(response.statusCode).toBe(200);
    expect(response.body).toBe('{"X-Sign":"ok"}');
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(proxy.calls).toEqual([
      {
        pinnedIp: "203.0.113.9",
        contentType: "application/json",
        body: '{"app_id":"1800837288258","code":"secret"}',
      },
    ]);
  });

  it("uses only the pinned IP when it succeeds", async () => {
    const { proxy } = await startFixture<SignRouteProxy>(
      { pinnedIp: "203.0.113.9" },
      SignRouteProxy,
    );
    proxy.responses.push({ statusCode: 200, body: "{}" });
    const result = await proxy.forwardSign(Buffer.from("{}"), "application/json");
    expect(result?.route).toBe("pinned");
    expect(proxy.calls.map((call) => call.pinnedIp)).toEqual(["203.0.113.9"]);
  });

  it("falls back to system DNS after pinned network errors, 5xx and timeouts", async () => {
    const { proxy } = await startFixture<SignRouteProxy>(
      { pinnedIp: "203.0.113.9" },
      SignRouteProxy,
    );
    for (const first of [new Error("connect ETIMEDOUT"), { statusCode: 503, body: "down" }]) {
      proxy.calls = [];
      proxy.responses = [first, { statusCode: 200, body: "{}" }];
      const result = await proxy.forwardSign(Buffer.from("{}"), "application/json");
      expect(result?.route).toBe("direct");
      expect(proxy.calls.map((call) => call.pinnedIp)).toEqual(["203.0.113.9", null]);
    }
  });

  it("does not retry a 4xx response from the pinned IP", async () => {
    const { proxy } = await startFixture<SignRouteProxy>(
      { pinnedIp: "203.0.113.9" },
      SignRouteProxy,
    );
    proxy.responses = [{ statusCode: 400, body: '{"error":"bad code"}' }];
    const result = await proxy.forwardSign(Buffer.from("{}"), "application/json");
    expect(result).toMatchObject({ route: "pinned", statusCode: 400 });
    expect(proxy.calls).toHaveLength(1);
  });

  it("uses system DNS directly when no IP is pinned or both attempts fail", async () => {
    const { proxy } = await startFixture<SignRouteProxy>({}, SignRouteProxy);
    proxy.responses.push({ statusCode: 200, body: "{}" });
    expect((await proxy.forwardSign(Buffer.from("{}"), "application/json"))?.route).toBe("direct");
    expect(proxy.calls.map((call) => call.pinnedIp)).toEqual([null]);

    proxy.setPinnedIp("203.0.113.9");
    proxy.calls = [];
    proxy.responses = [new Error("pinned failed"), new Error("direct failed")];
    expect(await proxy.forwardSign(Buffer.from("{}"), "application/json")).toBeNull();
    expect(proxy.calls.map((call) => call.pinnedIp)).toEqual(["203.0.113.9", null]);
    expect(() => proxy.setPinnedIp("not-an-ip")).toThrow(/invalid pinned IP/);
  });
});
