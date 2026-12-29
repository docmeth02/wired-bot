import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { isIP } from "node:net";
import path from "node:path";
import { connect as tlsConnect } from "node:tls";
import { loadClientConfig, type WiredClientConfig } from "@wired/client";

export interface TlsFingerprintProbe {
  host: string;
  port: number;
  serverName?: string;
  timeoutMs: number;
}

/**
 * Perform a TLS handshake only to read the peer certificate SHA-256 fingerprint.
 * The certificate is intentionally not trusted here; this never sends client credentials
 * or application data and must not be used as a replacement for normal TLS verification.
 */
export function probeTlsFingerprint(target: TlsFingerprintProbe): Promise<string> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const socket = tlsConnect({
      host: target.host,
      port: target.port,
      rejectUnauthorized: false,
      minVersion: "TLSv1.2",
      ...(target.serverName
        ? { servername: target.serverName }
        : isIP(target.host) === 0
          ? { servername: target.host }
          : {}),
    });
    socket.on("error", () => {});
    const finish = (error?: Error, fingerprint?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(fingerprint ?? "");
    };
    socket.once("secureConnect", () => {
      const cert = socket.getPeerCertificate(true);
      if (!cert || !cert.raw) {
        finish(new Error("Server did not present a TLS certificate"));
        return;
      }
      finish(undefined, createHash("sha256").update(cert.raw).digest("hex"));
    });
    socket.once("error", (error) => finish(error));
    socket.once("close", () => finish(new Error("Connection closed during TLS handshake")));
    timer = setTimeout(
      () => finish(new Error(`TLS fingerprint probe timed out after ${target.timeoutMs} ms`)),
      target.timeoutMs,
    );
  });
}

export function fingerprintProbeFromConfig(config: WiredClientConfig, timeoutCapMs = 5000): TlsFingerprintProbe {
  return {
    host: config.host,
    port: config.port,
    timeoutMs: Math.min(config.connectTimeoutMs, timeoutCapMs),
    ...(config.tls.serverName ? { serverName: config.tls.serverName } : {}),
  };
}

/**
 * Load only the fields needed to probe TLS, independent of bot/LLM/icon settings.
 * A missing icon, LLM config, or invalid fingerprint must not prevent retrieving the server fingerprint.
 */
export function loadFingerprintClientConfig(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): WiredClientConfig {
  const probeEnv: NodeJS.ProcessEnv = {
    ...env,
    WIRED_TLS_FINGERPRINT: "",
    WIRED_TLS_FINGERPRINT_FILE: "",
    WIRED_TLS_CA: "",
    WIRED_PASSWORD: "",
    WIRED_PASSWORD_FILE: "",
  };
  return loadClientConfig(probeEnv, {
    loadDotEnv: true,
    defaultEnvFiles: [path.resolve(cwd, ".env")],
    envFileFallbackDir: cwd,
  });
}

export function isLoopbackHost(host: string): boolean {
  return ["localhost", "127.0.0.1", "::1", "[::1]"].includes(host.toLowerCase());
}

export function isRunningInContainer(): boolean {
  return existsSync("/.dockerenv") || existsSync("/run/.containerenv");
}

export interface TlsFingerprintProbeResult {
  fingerprint: string;
  host: string;
  usedDockerHostFallback: boolean;
}

/**
 * Probe the configured server. Inside a container, localhost points at the container itself;
 * retry via host.docker.internal (mapped by Compose/Docker Desktop) when loopback probe fails.
 */
export async function probeTlsFingerprintWithDockerFallback(
  config: WiredClientConfig,
  timeoutCapMs = 5000,
): Promise<TlsFingerprintProbeResult> {
  try {
    const fingerprint = await probeTlsFingerprint(fingerprintProbeFromConfig(config, timeoutCapMs));
    return { fingerprint, host: config.host, usedDockerHostFallback: false };
  } catch (error) {
    if (!isRunningInContainer() || !isLoopbackHost(config.host)) throw error;
    const fallbackHost = "host.docker.internal";
    const fingerprint = await probeTlsFingerprint(
      fingerprintProbeFromConfig({ ...config, host: fallbackHost }, timeoutCapMs),
    );
    return { fingerprint, host: fallbackHost, usedDockerHostFallback: true };
  }
}
