import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "smol-toml";
import {
  applyRechatOverrides,
  hasUsableBilibiliConfig,
  parseRechatConfig,
  readRechatRuntimeConfig,
} from "../src/main/rechat-config";
import { DEFAULT_APP_ID } from "../src/main/args";

const SIGN_URL = "http://127.0.0.1:34567/__sign/token/sign/bopen";

const BASE_CONFIG = `# user comment
schema_version = 1

[app]
language = "zh-Hans"

[server]
host = "127.0.0.1"
port = 8420
https = false

[sources.bilibili]
enabled = false
# keep this comment
identity_code = "EXISTING-CODE"

[sources.demo]
enabled = false

[middleware]
history_size = 200
`;

function bilibiliOf(text: string): Record<string, unknown> {
  const config = parse(text) as Record<string, any>;
  return config.sources.bilibili as Record<string, unknown>;
}

describe("rechat TOML overrides", () => {
  it("adds app_id and sign_url without touching code fields when no code is passed", () => {
    const result = applyRechatOverrides(BASE_CONFIG, { signUrl: SIGN_URL });
    const bilibili = bilibiliOf(result);
    expect(bilibili.sign_url).toBe(SIGN_URL);
    expect(bilibili.app_id).toBe(DEFAULT_APP_ID);
    expect(bilibili.identity_code).toBe("EXISTING-CODE");
    expect(bilibili.enabled).toBe(false);
    expect(result).toContain("# user comment");
    expect(result).toContain("# keep this comment");
    expect(result.match(/sign_url\s*=/g)).toHaveLength(1);
    expect(result.match(/app_id\s*=/g)).toHaveLength(1);
  });

  it("writes identity_code and enables Bilibili when code is passed", () => {
    const result = applyRechatOverrides(BASE_CONFIG, {
      signUrl: SIGN_URL,
      code: "LIVE-CODE-123",
    });
    const bilibili = bilibiliOf(result);
    expect(bilibili.identity_code).toBe("LIVE-CODE-123");
    expect(bilibili.enabled).toBe(true);
    expect(bilibili.sign_url).toBe(SIGN_URL);
    expect(bilibili.app_id).toBe(DEFAULT_APP_ID);
    expect((parse(result) as any).middleware.history_size).toBe(200);
  });

  it("replaces existing signing overrides and keeps values stable on repetition", () => {
    const withOld = BASE_CONFIG.replace(
      'identity_code = "EXISTING-CODE"',
      'identity_code = "EXISTING-CODE"\napp_id = "old-app"\nsign_url = "https://old.example/sign"',
    );
    const once = applyRechatOverrides(withOld, {
      signUrl: SIGN_URL,
      appId: "999",
      code: "NEW",
    });
    const twice = applyRechatOverrides(once, {
      signUrl: SIGN_URL,
      appId: "999",
      code: "NEW",
    });
    expect(bilibiliOf(once)).toMatchObject({
      app_id: "999",
      sign_url: SIGN_URL,
      identity_code: "NEW",
      enabled: true,
    });
    expect(twice).toBe(once);
    expect(once.match(/app_id\s*=/g)).toHaveLength(1);
    expect(once.match(/sign_url\s*=/g)).toHaveLength(1);
  });

  it("creates the Bilibili table when it is missing", () => {
    const withoutSource = `[app]\nlanguage = "en"\n\n[server]\nport = 8420\n`;
    const result = applyRechatOverrides(withoutSource, { signUrl: SIGN_URL });
    const bilibili = bilibiliOf(result);
    expect(bilibili).toEqual({ app_id: DEFAULT_APP_ID, sign_url: SIGN_URL });
    expect(result).not.toContain("identity_code");
    expect(result).not.toContain("enabled");
  });

  it("quotes codes and URLs safely for TOML", () => {
    const signUrl = 'http://127.0.0.1:1/__sign/a"b/sign?x=\\y';
    const result = applyRechatOverrides(BASE_CONFIG, {
      signUrl,
      code: 'CODE-"QUOTED"',
    });
    const bilibili = bilibiliOf(result);
    expect(bilibili.sign_url).toBe(signUrl);
    expect(bilibili.identity_code).toBe('CODE-"QUOTED"');
  });

  it("works with the shipped bili-rechat configuration", () => {
    const shipped = fs.readFileSync(
      path.resolve("tests/fixtures/rechat-config.toml"),
      "utf8",
    );
    const result = applyRechatOverrides(shipped, { signUrl: SIGN_URL });
    const bilibili = bilibiliOf(result);
    expect(bilibili.app_id).toBe(DEFAULT_APP_ID);
    expect(bilibili.sign_url).toBe(SIGN_URL);
    expect(bilibili.identity_code).toBe("");
    expect(bilibili.enabled).toBe(false);
    expect(parseRechatConfig(result)).toBeTypeOf("object");
  });

  it("reads server runtime settings", () => {
    expect(readRechatRuntimeConfig(BASE_CONFIG)).toEqual({
      preferredPort: 8420,
      https: false,
    });
    expect(
      readRechatRuntimeConfig(
        BASE_CONFIG.replace("port = 8420", "port = 9001").replace(
          "https = false",
          "https = true",
        ),
      ),
    ).toEqual({ preferredPort: 9001, https: true });
    expect(
      readRechatRuntimeConfig("[server]\nport = -1\nhttps = false\n"),
    ).toEqual({ preferredPort: 8420, https: false });
  });

  it("recognizes a usable generated config and rejects garbage", () => {
    expect(hasUsableBilibiliConfig(BASE_CONFIG)).toBe(true);
    expect(hasUsableBilibiliConfig("not toml = [")).toBe(false);
    expect(
      hasUsableBilibiliConfig("[server]\nport = 8420\n[sources]\n"),
    ).toBe(false);
  });
});
