import crypto from "node:crypto";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import type { Duplex } from "node:stream";
import type { LoggerLike } from "./logger";

export const COMPANION_COOKIE = "bili_rechat_companion";

export interface CompanionProxyOptions {
  upstreamPort: number;
  upstreamHttps: boolean;
  bootstrapToken: string;
  sessionToken: string;
  signToken: string;
  logger: LoggerLike;
  signHost?: string;
  signPath?: string;
  signPort?: number;
  pinnedIp?: string | null;
}

export interface SignResponse {
  statusCode: number;
  contentType: string;
  body: Buffer;
  route: "pinned" | "direct";
}

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

const SIGN_TIMEOUT_MS = 8_000;
const SIGN_REQUEST_LIMIT = 256 * 1024;
const SIGN_RESPONSE_LIMIT = 1024 * 1024;

export function randomToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString("base64url");
}

/**
 * Builds the lookup callback used to connect to a pinned Cloudflare edge IP
 * while keeping the real hostname for TLS SNI and certificate verification.
 * Node asks for either a single address or an array depending on
 * autoSelectFamily / the `all` option, so both forms must be supported.
 */
export function createPinnedLookup(ip: string): https.RequestOptions["lookup"] {
  const family = net.isIP(ip);
  if (family === 0) throw new Error("invalid pinned IP");
  return (((
    _hostname: string,
    options: unknown,
    callback: unknown,
  ): void => {
    let lookupOptions = options;
    let done = callback;
    if (typeof lookupOptions === "function") {
      done = lookupOptions;
      lookupOptions = {};
    }
    const all = Boolean(
      lookupOptions &&
        typeof lookupOptions === "object" &&
        (lookupOptions as { all?: boolean }).all,
    );
    if (typeof done !== "function") return;
    if (all) {
      (done as (error: null, addresses: Array<{ address: string; family: number }>) => void)(
        null,
        [{ address: ip, family }],
      );
    } else {
      (done as (error: null, address: string, family: number) => void)(null, ip, family);
    }
  }) as unknown as https.RequestOptions["lookup"]);
}

function safeEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  if (leftBuffer.length !== rightBuffer.length) return false;
  return crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

function parseCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const trimmed = part.trim();
    const equals = trimmed.indexOf("=");
    if (equals <= 0) continue;
    if (trimmed.slice(0, equals).trim() === name) {
      return trimmed.slice(equals + 1).trim();
    }
  }
  return undefined;
}

function stripCompanionCookie(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const kept = header
    .split(";")
    .map((part) => part.trim())
    .filter((part) => !part.startsWith(`${COMPANION_COOKIE}=`));
  return kept.length > 0 ? kept.join("; ") : undefined;
}

function sanitizeRequestHeaders(
  headers: http.IncomingHttpHeaders,
): http.OutgoingHttpHeaders {
  const result: http.OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (HOP_BY_HOP.has(lower)) continue;
    if (lower === "cookie") {
      const cookie = stripCompanionCookie(
        Array.isArray(value) ? value.join("; ") : value,
      );
      if (cookie) result.cookie = cookie;
      continue;
    }
    result[lower] = value;
  }
  return result;
}

function sanitizeResponseHeaders(
  headers: http.IncomingHttpHeaders,
): http.OutgoingHttpHeaders {
  const result: http.OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    if (HOP_BY_HOP.has(key.toLowerCase())) continue;
    result[key] = value;
  }
  return result;
}

function collectBody(request: http.IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    request.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > limit) {
        reject(new Error("request body too large"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks)));
    request.on("error", reject);
  });
}

function writeNotFound(response: http.ServerResponse): void {
  response.writeHead(404, {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  response.end("Not found");
}

function writeRawHttpResponse(
  socket: Duplex,
  response: http.IncomingMessage,
): void {
  let head = `HTTP/1.1 ${response.statusCode ?? 502} ${response.statusMessage ?? ""}\r\n`;
  for (let index = 0; index < response.rawHeaders.length; index += 2) {
    const name = response.rawHeaders[index];
    const value = response.rawHeaders[index + 1];
    if (name !== undefined && value !== undefined) head += `${name}: ${value}\r\n`;
  }
  head += "\r\n";
  if (!socket.destroyed) socket.write(head);
  response.on("data", (chunk: Buffer) => {
    if (!socket.destroyed) socket.write(chunk);
  });
  response.on("end", () => {
    if (!socket.destroyed) socket.end();
  });
  response.on("error", () => socket.destroy());
}

export class CompanionProxy {
  private server: http.Server | undefined;
  private listenPort = 0;
  private started = false;
  private bootstrapConsumed = false;
  private pinnedIp: string | null;
  private readonly sockets = new Set<Duplex>();
  private readonly signRoute: string;
  private readonly signHost: string;
  private readonly signPath: string;
  private readonly signPort: number;

  constructor(private readonly options: CompanionProxyOptions) {
    this.pinnedIp = options.pinnedIp ?? null;
    this.signHost = options.signHost ?? "rechat.kre3.net";
    this.signPath = options.signPath ?? "/sign/bopen";
    this.signPort = options.signPort ?? 443;
    this.signRoute = `/__sign/${options.signToken}${this.signPath}`;
  }

  get port(): number {
    return this.listenPort;
  }

  get origin(): string {
    return `http://127.0.0.1:${this.listenPort}`;
  }

  get bootstrapUrl(): string {
    return `${this.origin}/__companion/open/${this.options.bootstrapToken}`;
  }

  get signUrl(): string {
    return `${this.origin}${this.signRoute}`;
  }

  get pinnedAddress(): string | null {
    return this.pinnedIp;
  }

  setPinnedIp(ip: string | null): void {
    if (ip !== null && net.isIP(ip) === 0) {
      throw new Error("invalid pinned IP");
    }
    this.pinnedIp = ip;
  }

  async start(): Promise<number> {
    if (this.started) throw new Error("proxy already started");
    const server = http.createServer((request, response) => {
      void this.handleRequest(request, response);
    });
    server.on("upgrade", (request, socket, head) => {
      this.handleUpgrade(request, socket, head);
    });
    server.on("clientError", (_error, socket) => {
      socket.destroy();
    });
    server.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.once("close", () => this.sockets.delete(socket));
    });
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => reject(error);
      server.once("error", onError);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", onError);
        resolve();
      });
    });
    const address = server.address();
    if (!address || typeof address !== "object") {
      server.close();
      throw new Error("proxy did not obtain a local port");
    }
    this.server = server;
    this.listenPort = address.port;
    this.started = true;
    this.options.logger.info("local companion proxy listening", {
      port: this.listenPort,
      bind: "127.0.0.1",
    });
    return this.listenPort;
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    this.started = false;
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    if (!server) return;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      setTimeout(resolve, 1500).unref();
    });
  }

  private isAllowedHost(hostHeader: string | undefined): boolean {
    if (!hostHeader) return false;
    const match = /^(127\.0\.0\.1|localhost)(?::(\d+))?$/i.exec(hostHeader.trim());
    if (!match) return false;
    const port = match[2] ? Number(match[2]) : 80;
    return port === this.listenPort;
  }

  private isAuthenticated(request: http.IncomingMessage): boolean {
    const token = parseCookie(request.headers.cookie, COMPANION_COOKIE);
    return token !== undefined && safeEqual(token, this.options.sessionToken);
  }

  private redactPath(pathname: string): string {
    if (pathname.startsWith("/__sign/")) return "/__sign/<redacted>";
    if (pathname.startsWith("/__companion/open/")) {
      return "/__companion/open/<redacted>";
    }
    return pathname.length > 200 ? `${pathname.slice(0, 200)}…` : pathname;
  }

  private async handleRequest(
    request: http.IncomingMessage,
    response: http.ServerResponse,
  ): Promise<void> {
    try {
      if (!this.isAllowedHost(request.headers.host)) {
        writeNotFound(response);
        return;
      }
      let pathname: string;
      try {
        pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
      } catch {
        response.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
        response.end("Bad request");
        return;
      }
      const method = (request.method ?? "GET").toUpperCase();

      if (pathname.startsWith("/__sign/")) {
        await this.handleSign(request, response, pathname, method);
        return;
      }
      if (pathname.startsWith("/__companion/open/")) {
        this.handleBootstrap(request, response, pathname, method);
        return;
      }
      if (!this.isAuthenticated(request)) {
        writeNotFound(response);
        return;
      }
      if (pathname.startsWith("/__companion/")) {
        writeNotFound(response);
        return;
      }
      this.forwardHttp(request, response);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.options.logger.error("proxy request failed", { error: message });
      if (!response.headersSent) {
        response.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
        response.end("Internal error");
      } else {
        response.destroy();
      }
    }
  }

  private handleBootstrap(
    _request: http.IncomingMessage,
    response: http.ServerResponse,
    pathname: string,
    method: string,
  ): void {
    const expected = `/__companion/open/${this.options.bootstrapToken}`;
    if (
      method !== "GET" ||
      this.bootstrapConsumed ||
      !safeEqual(pathname, expected)
    ) {
      writeNotFound(response);
      return;
    }
    this.bootstrapConsumed = true;
    response.writeHead(302, {
      location: "/",
      "set-cookie": `${COMPANION_COOKIE}=${this.options.sessionToken}; HttpOnly; SameSite=Strict; Path=/`,
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    });
    response.end();
  }

  private transport(): typeof http | typeof https {
    return this.options.upstreamHttps ? https : http;
  }

  private forwardHttp(
    request: http.IncomingMessage,
    response: http.ServerResponse,
  ): void {
    const headers = sanitizeRequestHeaders(request.headers);
    const transport = this.transport();
    const upstream = transport.request(
      {
        host: "127.0.0.1",
        port: this.options.upstreamPort,
        path: request.url ?? "/",
        method: request.method,
        headers,
        ...(this.options.upstreamHttps ? { rejectUnauthorized: false } : {}),
      },
      (upstreamResponse) => {
        response.writeHead(
          upstreamResponse.statusCode ?? 502,
          sanitizeResponseHeaders(upstreamResponse.headers),
        );
        upstreamResponse.on("error", () => response.destroy());
        upstreamResponse.pipe(response);
      },
    );
    upstream.setTimeout(120_000, () => upstream.destroy());
    upstream.on("error", (error) => {
      this.options.logger.debug("console proxy upstream error", {
        error: error.message,
        path: this.redactPath(request.url ?? "/"),
      });
      if (!response.headersSent) {
        response.writeHead(502, {
          "content-type": "text/plain; charset=utf-8",
          "cache-control": "no-store",
        });
        response.end("bili-rechat is not reachable");
      } else {
        response.destroy();
      }
    });
    request.on("aborted", () => upstream.destroy());
    request.on("error", () => upstream.destroy());
    request.pipe(upstream);
  }

  private handleUpgrade(
    request: http.IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): void {
    socket.on("error", () => socket.destroy());
    if (!this.isAllowedHost(request.headers.host) || !this.isAuthenticated(request)) {
      socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    let pathname: string;
    try {
      pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    } catch {
      socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    if (pathname.startsWith("/__sign/") || pathname.startsWith("/__companion/")) {
      socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    if (request.headers.upgrade?.toLowerCase() !== "websocket") {
      socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }

    const headers = sanitizeRequestHeaders(request.headers);
    headers.connection = "Upgrade";
    headers.upgrade = request.headers.upgrade;
    const transport = this.transport();
    const upstream = transport.request({
      host: "127.0.0.1",
      port: this.options.upstreamPort,
      path: request.url ?? "/",
      method: request.method ?? "GET",
      headers,
      ...(this.options.upstreamHttps ? { rejectUnauthorized: false } : {}),
    });
    upstream.on("upgrade", (upstreamResponse, upstreamSocket, upstreamHead) => {
      if (socket.destroyed) {
        upstreamSocket.destroy();
        return;
      }
      this.sockets.add(upstreamSocket);
      upstreamSocket.once("close", () => {
        this.sockets.delete(upstreamSocket);
        socket.destroy();
      });
      socket.once("close", () => upstreamSocket.destroy());
      let raw = `HTTP/1.1 ${upstreamResponse.statusCode ?? 101} ${upstreamResponse.statusMessage ?? "Switching Protocols"}\r\n`;
      for (let index = 0; index < upstreamResponse.rawHeaders.length; index += 2) {
        const name = upstreamResponse.rawHeaders[index];
        const value = upstreamResponse.rawHeaders[index + 1];
        if (name !== undefined && value !== undefined) raw += `${name}: ${value}\r\n`;
      }
      raw += "\r\n";
      socket.write(raw);
      if (upstreamHead.length > 0) socket.write(upstreamHead);
      if (head.length > 0) upstreamSocket.write(head);
      upstreamSocket.pipe(socket);
      socket.pipe(upstreamSocket);
    });
    upstream.on("response", (upstreamResponse) => {
      writeRawHttpResponse(socket, upstreamResponse);
    });
    upstream.on("error", (error) => {
      this.options.logger.debug("websocket proxy upstream error", {
        error: error.message,
        path: this.redactPath(pathname),
      });
      if (!socket.destroyed) {
        socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      }
    });
    upstream.end();
  }

  private async handleSign(
    request: http.IncomingMessage,
    response: http.ServerResponse,
    pathname: string,
    method: string,
  ): Promise<void> {
    if (!safeEqual(pathname, this.signRoute)) {
      writeNotFound(response);
      return;
    }
    if (method !== "POST") {
      response.writeHead(405, {
        allow: "POST",
        "content-type": "application/json",
        "cache-control": "no-store",
      });
      response.end(JSON.stringify({ error: "method not allowed" }));
      return;
    }
    let body: Buffer;
    try {
      body = await collectBody(request, SIGN_REQUEST_LIMIT);
    } catch (error) {
      const tooLarge = error instanceof Error && error.message === "request body too large";
      response.writeHead(tooLarge ? 413 : 400, {
        "content-type": "application/json",
        "cache-control": "no-store",
      });
      response.end(
        JSON.stringify({ error: tooLarge ? "request body too large" : "invalid request" }),
      );
      return;
    }

    const contentType =
      typeof request.headers["content-type"] === "string"
        ? request.headers["content-type"]
        : "application/json";
    const relayed = await this.forwardSign(body, contentType);
    if (!relayed) {
      response.writeHead(502, {
        "content-type": "application/json",
        "cache-control": "no-store",
      });
      response.end(JSON.stringify({ error: "signature service is unavailable" }));
      return;
    }
    response.writeHead(relayed.statusCode, {
      "content-type": relayed.contentType,
      "content-length": relayed.body.length,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    response.end(relayed.body);
  }

  /**
   * Sends a signing request to the built-in service. When a speedtest IP is
   * pinned, it is tried first with the real hostname used for SNI and
   * certificate verification. Network errors and 5xx answers fall back to
   * system DNS. This method is public so integration tests can exercise the
   * routing without exposing the tokenized HTTP path.
   */
  async forwardSign(body: Buffer, contentType: string): Promise<SignResponse | null> {
    const attempts: Array<{ ip: string | null; route: "pinned" | "direct" }> = [];
    if (this.pinnedIp) attempts.push({ ip: this.pinnedIp, route: "pinned" });
    attempts.push({ ip: null, route: "direct" });

    for (let index = 0; index < attempts.length; index += 1) {
      const attempt = attempts[index];
      if (!attempt) continue;
      let response: Omit<SignResponse, "route">;
      try {
        response = await this.requestSign(body, contentType, attempt.ip);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.options.logger.warn("sign request attempt failed", {
          route: attempt.route,
          ip: attempt.ip ?? undefined,
          error: message,
        });
        continue;
      }
      const hasFallback = index + 1 < attempts.length;
      if (attempt.route === "pinned" && hasFallback && response.statusCode >= 500) {
        this.options.logger.warn("pinned sign route returned server error", {
          ip: attempt.ip ?? undefined,
          status: response.statusCode,
        });
        continue;
      }
      this.options.logger.info("sign request forwarded", {
        route: attempt.route,
        ip: attempt.ip ?? undefined,
        status: response.statusCode,
        bytes: response.body.length,
      });
      return { ...response, route: attempt.route };
    }
    return null;
  }

  protected requestSign(
    body: Buffer,
    contentType: string,
    pinnedIp: string | null,
  ): Promise<Omit<SignResponse, "route">> {
    return new Promise((resolve, reject) => {
      let lookup: https.RequestOptions["lookup"];
      if (pinnedIp) {
        lookup = createPinnedLookup(pinnedIp);
      }
      const request = https.request(
        {
          host: this.signHost,
          port: this.signPort,
          path: this.signPath,
          method: "POST",
          headers: {
            accept: "application/json",
            "content-type": contentType || "application/json",
            "content-length": body.length,
            "user-agent": "bili-rechat-companion/1.0",
          },
          lookup,
          timeout: SIGN_TIMEOUT_MS,
        },
        (response) => {
          const chunks: Buffer[] = [];
          let total = 0;
          response.on("data", (chunk: Buffer) => {
            total += chunk.length;
            if (total > SIGN_RESPONSE_LIMIT) {
              response.destroy(new Error("signature response too large"));
              return;
            }
            chunks.push(chunk);
          });
          response.on("end", () => {
            resolve({
              statusCode: response.statusCode ?? 502,
              contentType:
                typeof response.headers["content-type"] === "string"
                  ? response.headers["content-type"]
                  : "application/json",
              body: Buffer.concat(chunks),
            });
          });
          response.on("error", reject);
        },
      );
      request.on("timeout", () => {
        request.destroy(new Error("signature request timed out"));
      });
      request.on("error", reject);
      request.end(body);
    });
  }
}
