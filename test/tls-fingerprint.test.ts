import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadFingerprintClientConfig } from "../src/tls-fingerprint.ts";

describe("TLS fingerprint probe config", () => {
  test("loads server target without requiring icon, LLM, password, or an existing pin", () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "wired-fingerprint-"));
    try {
      const config = loadFingerprintClientConfig(
        {
          WIRED_SERVER_URL: "host.docker.internal:2000",
          WIRED_TLS_FINGERPRINT: "not-a-fingerprint",
          WIRED_TLS_FINGERPRINT_FILE: "/does/not/exist",
          WIRED_PASSWORD_FILE: "/does/not/exist",
          BOT_ICON_PATH: "/does/not/exist.png",
          BOT_LLM_BASE_URL: "",
        },
        cwd,
      );
      expect(config.host).toBe("host.docker.internal");
      expect(config.port).toBe(2000);
      expect(config.tls.fingerprintSha256).toBeUndefined();
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
