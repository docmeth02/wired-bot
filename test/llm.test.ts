import { describe, expect, test } from "bun:test";
import { LlmClient, LlmError, type ToolDefinition } from "../src/llm.ts";
import { silentLogger } from "../src/log.ts";
import { makeConfig } from "./helpers.ts";

const encoder = new TextEncoder();

function sse(events: string[]): Response {
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const event of events) {
          controller.enqueue(encoder.encode(`data: ${event}\n\n`));
        }
        controller.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
}

function jsonResponse(content: string): Response {
  return new Response(
    JSON.stringify({ choices: [{ message: { role: "assistant", content } }] }),
    { headers: { "content-type": "application/json" } },
  );
}

const toolDef: ToolDefinition = {
  type: "function",
  function: {
    name: "entries",
    description: "read entries",
    parameters: { type: "object", properties: {} },
  },
};

async function withServer(
  handler: (request: Request) => Response | Promise<Response>,
  run: (baseUrl: string, requests: Array<{ url: string; headers: Headers; body: Record<string, unknown> }>) => Promise<void>,
): Promise<void> {
  const requests: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      requests.push({
        url: new URL(request.url).pathname,
        headers: request.headers,
        body: (await request.json()) as Record<string, unknown>,
      });
      return handler(request);
    },
  });
  try {
    await run(`http://127.0.0.1:${server.port}/v1`, requests);
  } finally {
    server.stop(true);
  }
}

describe("LlmClient", () => {
  test("streams SSE content, drops reasoning_content, and sends bearer auth when configured", async () => {
    await withServer(
      () =>
        sse([
          JSON.stringify({ choices: [{ delta: { reasoning_content: "private reasoning" } }] }),
          JSON.stringify({ choices: [{ delta: { content: "Hel" } }] }),
          JSON.stringify({ choices: [{ delta: { content: "lo" } }] }),
          "[DONE]",
        ]),
      async (baseUrl, requests) => {
        const config = makeConfig({
          BOT_LLM_BASE_URL: baseUrl,
          BOT_LLM_API_KEY: "secret-key",
          BOT_LLM_MODEL: "test-model",
        });
        const client = new LlmClient(config, silentLogger);
        const seen: string[] = [];
        const result = await client.complete("default", {
          messages: [{ role: "user", content: "hi" }],
          promptCacheKey: "cache-test-key",
          reasoningEffort: "low",
          onText: (text) => seen.push(text),
        });
        expect(result).toBe("Hello");
        expect(seen).toEqual(["Hel", "Hello"]);
        expect(seen.join("")).not.toContain("private reasoning");
        expect(requests).toHaveLength(1);
        expect(requests[0].url).toBe("/v1/chat/completions");
        expect(requests[0].headers.get("authorization")).toBe("Bearer secret-key");
        expect(requests[0].headers.get("x-prompt-cache-key")).toBe("cache-test-key");
        expect(requests[0].body).toMatchObject({
          model: "test-model",
          stream: true,
          prompt_cache_key: "cache-test-key",
          reasoning_effort: "low",
          stream_options: { include_usage: true },
        });
      },
    );
  });

  test("parses application/json responses and omits Authorization without an API key", async () => {
    await withServer(
      () => jsonResponse("JSON answer"),
      async (baseUrl, requests) => {
        const config = makeConfig({ BOT_LLM_BASE_URL: baseUrl });
        const client = new LlmClient(config, silentLogger);
        const result = await client.complete("default", {
          messages: [{ role: "user", content: "hi" }],
          maxOutputTokens: 123,
        });
        expect(result).toBe("JSON answer");
        expect(requests[0].headers.get("authorization")).toBeNull();
        expect(requests[0].body.max_tokens).toBe(123);
      },
    );
  });

  test("executes read-only tool calls and continues to a final answer", async () => {
    let calls = 0;
    const bodies: Array<Record<string, unknown>> = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        calls++;
        const body = (await request.json()) as Record<string, unknown>;
        bodies.push(body);
        if (calls === 1) {
          return sse([
            JSON.stringify({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_1",
                        type: "function",
                        function: { name: "entries", arguments: '{"limit":' },
                      },
                    ],
                  },
                },
              ],
            }),
            JSON.stringify({
              choices: [
                {
                  delta: {
                    tool_calls: [{ index: 0, function: { arguments: "2}" } }],
                  },
                },
              ],
            }),
            "[DONE]",
          ]);
        }
        return sse([
          JSON.stringify({ choices: [{ delta: { content: "final answer" } }] }),
          "[DONE]",
        ]);
      },
    });
    try {
      const config = makeConfig({ BOT_LLM_BASE_URL: `http://127.0.0.1:${server.port}/v1` });
      const client = new LlmClient(config, silentLogger);
      const toolCalls: Array<{ name: string; args: string }> = [];
      const result = await client.complete("default", {
        messages: [{ role: "user", content: "use tools" }],
        tools: [toolDef],
        executeTool: async (name, args) => {
          toolCalls.push({ name, args });
          return '{"entries":[]}';
        },
      });
      expect(result).toBe("final answer");
      expect(toolCalls).toEqual([{ name: "entries", args: '{"limit":2}' }]);
      expect(bodies).toHaveLength(2);
      expect(bodies[0].tools).toBeDefined();
      const secondMessages = bodies[1].messages as Array<Record<string, unknown>>;
      expect(secondMessages.some((message) => message.role === "assistant" && Array.isArray(message.tool_calls))).toBe(true);
      expect(secondMessages.some((message) => message.role === "tool" && message.tool_call_id === "call_1")).toBe(true);
    } finally {
      server.stop(true);
    }
  });

  test("falls back to no tools when endpoint rejects tools and remembers it", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const body = (await request.json()) as Record<string, unknown>;
        bodies.push(body);
        if (body.tools !== undefined) {
          return new Response("tools not supported", { status: 400 });
        }
        return sse([JSON.stringify({ choices: [{ delta: { content: "no tools answer" } }] }), "[DONE]"]);
      },
    });
    try {
      const config = makeConfig({ BOT_LLM_BASE_URL: `http://127.0.0.1:${server.port}/v1` });
      const client = new LlmClient(config, silentLogger);
      const first = await client.complete("default", {
        messages: [{ role: "user", content: "hi" }],
        tools: [toolDef],
        executeTool: async () => "{}",
      });
      expect(first).toBe("no tools answer");
      expect(bodies).toHaveLength(4);
      expect(bodies[0].tools).toBeDefined();
      expect(bodies[3].tools).toBeUndefined();
      expect(bodies[3].stream).toBe(true);

      const second = await client.complete("default", {
        messages: [{ role: "user", content: "again" }],
        tools: [toolDef],
        executeTool: async () => "{}",
      });
      expect(second).toBe("no tools answer");
      expect(bodies).toHaveLength(5);
      expect(bodies[4].tools).toBeUndefined();
    } finally {
      server.stop(true);
    }
  });

  test("falls back to non-streaming when streaming is rejected", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const body = (await request.json()) as Record<string, unknown>;
        bodies.push(body);
        if (body.stream === true) return new Response("stream unsupported", { status: 400 });
        return jsonResponse("non-stream answer");
      },
    });
    try {
      const config = makeConfig({ BOT_LLM_BASE_URL: `http://127.0.0.1:${server.port}/v1` });
      const client = new LlmClient(config, silentLogger);
      const result = await client.complete("default", { messages: [{ role: "user", content: "hi" }] });
      expect(result).toBe("non-stream answer");
      expect(bodies).toHaveLength(3);
      expect(bodies[0].stream).toBe(true);
      expect(bodies[1].stream).toBe(true);
      expect(bodies[1].stream_options).toBeUndefined();
      expect(bodies[2].stream).toBe(false);
    } finally {
      server.stop(true);
    }
  });

  test("throws on unknown preset instead of silently using the default", async () => {
    const config = makeConfig();
    const client = new LlmClient(config, silentLogger);
    await expect(client.complete("missing", { messages: [{ role: "user", content: "hi" }] })).rejects.toMatchObject({
      kind: "config",
    });
  });

  test("raises LlmError with status on HTTP failure", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response("upstream exploded", { status: 500 }),
    });
    try {
      const config = makeConfig({ BOT_LLM_BASE_URL: `http://127.0.0.1:${server.port}/v1` });
      const client = new LlmClient(config, silentLogger);
      await expect(client.complete("default", { messages: [{ role: "user", content: "hi" }] })).rejects.toMatchObject({
        kind: "http",
        status: 500,
      });
      try {
        await client.complete("default", { messages: [{ role: "user", content: "hi" }] });
        throw new Error("expected failure");
      } catch (error) {
        expect(error).toBeInstanceOf(LlmError);
        expect((error as LlmError).status).toBe(500);
      }
    } finally {
      server.stop(true);
    }
  });
});

describe("reasoning effort in requests", () => {
  test("disabled on Muse falls back to lowest supported effort", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        bodies.push((await request.json()) as Record<string, unknown>);
        return sse([JSON.stringify({ choices: [{ delta: { content: "ok" } }] }), "[DONE]"]);
      },
    });
    try {
      const config = makeConfig({
        BOT_LLM_BASE_URL: `http://127.0.0.1:${server.port}/v1`,
        BOT_LLM_MODEL: "muse-glimmer",
      });
      const client = new LlmClient(config, silentLogger);
      const result = await client.complete("default", {
        messages: [{ role: "user", content: "hi" }],
        reasoningEffort: "disabled",
      });
      expect(result).toBe("ok");
      expect(bodies[0].reasoning_effort).toBe("low");
      expect(bodies[0].chat_template_kwargs).toBeUndefined();
    } finally {
      server.stop(true);
    }
  });

  test("disabled on other models sends common disable fields", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        bodies.push((await request.json()) as Record<string, unknown>);
        return sse([JSON.stringify({ choices: [{ delta: { content: "ok" } }] }), "[DONE]"]);
      },
    });
    try {
      const config = makeConfig({
        BOT_LLM_BASE_URL: `http://127.0.0.1:${server.port}/v1`,
        BOT_LLM_MODEL: "other-model",
      });
      const client = new LlmClient(config, silentLogger);
      const result = await client.complete("default", {
        messages: [{ role: "user", content: "hi" }],
        reasoningEffort: "disabled",
      });
      expect(result).toBe("ok");
      expect(bodies[0]).toMatchObject({
        reasoning_effort: "none",
        chat_template_kwargs: { enable_thinking: false, thinking: false },
        enable_thinking: false,
        thinking: { type: "disabled" },
        reasoning: { enabled: false },
      });
    } finally {
      server.stop(true);
    }
  });
});

describe("LLM transport edge cases", () => {
  test("parses SSE CRLF split across chunk boundaries", async () => {
    let calls = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => {
        calls++;
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"Hi"}}]}\r'));
            controller.enqueue(encoder.encode("\n\r\n"));
            controller.enqueue(encoder.encode("data: [DONE]\r\n\r\n"));
            controller.close();
          },
        });
        return new Response(stream, { headers: { "content-type": "text/event-stream" } });
      },
    });
    try {
      const config = makeConfig({ BOT_LLM_BASE_URL: `http://127.0.0.1:${server.port}/v1` });
      const client = new LlmClient(config, silentLogger);
      const result = await client.complete("default", { messages: [{ role: "user", content: "hi" }] });
      expect(result).toBe("Hi");
      expect(calls).toBe(1);
    } finally {
      server.stop(true);
    }
  });

  test("preserves the last HTTP error after fallback attempts", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response("Unrecognized request argument: bad_param", { status: 400 }),
    });
    try {
      const config = makeConfig({ BOT_LLM_BASE_URL: `http://127.0.0.1:${server.port}/v1` });
      const client = new LlmClient(config, silentLogger);
      await expect(
        client.complete("default", { messages: [{ role: "user", content: "hi" }] }),
      ).rejects.toMatchObject({
        kind: "http",
        status: 400,
        message: expect.stringContaining("Unrecognized request argument: bad_param"),
      });
    } finally {
      server.stop(true);
    }
  });

  test("drops reasoning disable fields on rejection without disabling tools", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const body = (await request.json()) as Record<string, unknown>;
        bodies.push(body);
        if (body.chat_template_kwargs !== undefined) {
          return new Response("unsupported chat_template_kwargs", { status: 400 });
        }
        return sse([JSON.stringify({ choices: [{ delta: { content: "ok" } }] }), "[DONE]"]);
      },
    });
    try {
      const config = makeConfig({
        BOT_LLM_BASE_URL: `http://127.0.0.1:${server.port}/v1`,
        BOT_LLM_MODEL: "other-model",
      });
      const client = new LlmClient(config, silentLogger);
      const result = await client.complete("default", {
        messages: [{ role: "user", content: "hi" }],
        reasoningEffort: "disabled",
      });
      expect(result).toBe("ok");
      expect(bodies.at(-1)?.chat_template_kwargs).toBeUndefined();
      expect(bodies.some((body) => body.chat_template_kwargs !== undefined)).toBe(true);
    } finally {
      server.stop(true);
    }
  });
});
