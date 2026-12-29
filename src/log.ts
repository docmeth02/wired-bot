export interface Logger {
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

const SENSITIVE_KEY = /password|secret|token|apikey|api_key|authorization|cookie|prompt|response|messagebody|contentbody/i;

function sanitize(meta: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!meta) return undefined;
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(meta)) {
    if (SENSITIVE_KEY.test(key)) {
      result[key] = "[redacted]";
    } else if (value instanceof Error) {
      result[key] = { name: value.name, message: value.message };
    } else {
      result[key] = value;
    }
  }
  return result;
}

export function createLogger(scope: string, debugEnabled: boolean, sink: (line: string) => void = (line) => console.error(line)): Logger {
  const emit = (level: string, message: string, meta?: Record<string, unknown>): void => {
    if (level === "DEBUG" && !debugEnabled) return;
    const safe = sanitize(meta);
    const suffix = safe && Object.keys(safe).length > 0 ? ` ${JSON.stringify(safe)}` : "";
    sink(`[${new Date().toISOString()}] [${level}] [${scope}] ${message}${suffix}`);
  };
  return {
    debug: (message, meta) => emit("DEBUG", message, meta),
    info: (message, meta) => emit("INFO", message, meta),
    warn: (message, meta) => emit("WARN", message, meta),
    error: (message, meta) => emit("ERROR", message, meta),
  };
}

export const silentLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};
