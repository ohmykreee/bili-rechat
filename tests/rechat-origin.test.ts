import { afterEach, describe, expect, it, vi } from "vitest";
import {
  RECHAT_ORIGIN_ARGUMENT_PREFIX,
  readRechatOriginArgument,
} from "../src/shared/rechat-origin";
import { installRechatOriginUrlShim } from "../src/preload/rechat-origin-page";

const NativeURL = globalThis.URL;

afterEach(() => {
  Reflect.deleteProperty(
    globalThis,
    Symbol.for("bili-rechat.rechat-origin-url-shim"),
  );
  Object.defineProperty(globalThis, "URL", {
    value: NativeURL,
    configurable: true,
    writable: true,
  });
  vi.unstubAllGlobals();
});

describe("runtime rechat origin", () => {
  it("reads the actual rechat origin passed by the main process", () => {
    expect(
      readRechatOriginArgument([
        "--unrelated",
        `${RECHAT_ORIGIN_ARGUMENT_PREFIX}http://127.0.0.1:8420/some/path`,
      ]),
    ).toBe("http://127.0.0.1:8420");
  });

  it("supports an HTTPS origin with the actual fallback port", () => {
    expect(
      readRechatOriginArgument([
        `${RECHAT_ORIGIN_ARGUMENT_PREFIX}https://127.0.0.1:54321`,
      ]),
    ).toBe("https://127.0.0.1:54321");
  });

  it("rejects missing and non-loopback origins", () => {
    expect(readRechatOriginArgument([])).toBeUndefined();
    expect(
      readRechatOriginArgument([
        `${RECHAT_ORIGIN_ARGUMENT_PREFIX}https://example.com`,
      ]),
    ).toBeUndefined();
    expect(
      readRechatOriginArgument([
        `${RECHAT_ORIGIN_ARGUMENT_PREFIX}file:///tmp/config.toml`,
      ]),
    ).toBeUndefined();
  });
});

describe("rechat page origin injection", () => {
  it("uses the runtime rechat origin for URLs based on the proxy origin", () => {
    vi.stubGlobal("location", { origin: "http://127.0.0.1:61570" });
    installRechatOriginUrlShim("http://127.0.0.1:8420");

    expect(
      new URL("/overlay", "http://127.0.0.1:61570").toString(),
    ).toBe("http://127.0.0.1:8420/overlay");
    expect(
      new URL("/api/health", "http://127.0.0.1:61570").origin,
    ).toBe("http://127.0.0.1:8420");
  });

  it("leaves other bases and protocol-relative URLs unchanged", () => {
    vi.stubGlobal("location", { origin: "http://127.0.0.1:61570" });
    installRechatOriginUrlShim("http://127.0.0.1:8420");

    expect(
      new URL("/overlay", "https://example.com").toString(),
    ).toBe("https://example.com/overlay");
    expect(
      new URL("//cdn.example.com/a", "https://example.com").toString(),
    ).toBe("https://cdn.example.com/a");
  });

  it("does not replace URL when the page already has the rechat origin", () => {
    vi.stubGlobal("location", { origin: "http://127.0.0.1:8420" });
    installRechatOriginUrlShim("http://127.0.0.1:8420");

    expect(globalThis.URL).toBe(NativeURL);
  });

  it("is idempotent and supports HTTPS", () => {
    vi.stubGlobal("location", { origin: "http://127.0.0.1:61570" });
    installRechatOriginUrlShim("https://127.0.0.1:54321");
    const installedURL = globalThis.URL;
    installRechatOriginUrlShim("https://127.0.0.1:54321");

    expect(globalThis.URL).toBe(installedURL);
    expect(
      new URL("/overlay", "http://127.0.0.1:61570").toString(),
    ).toBe("https://127.0.0.1:54321/overlay");
  });
});
