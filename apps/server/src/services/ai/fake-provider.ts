/**
 * A fake AI provider for tests: serves scripted Anthropic Messages and OpenAI chat-completions
 * streams on a local port and records every request. Never calls a real provider.
 */
export type FakeRequest = { path: string; headers: Headers; body: any; signal: AbortSignal };
export type FakeScript = (request: FakeRequest, turn: number) => Response | Promise<Response>;

const sse = (events: { event?: string; data: unknown }[], init: { status?: number; chunk?: number } = {}) => {
  const text = events
    .map((e) => (e.event ? `event: ${e.event}\n` : "") + `data: ${typeof e.data === "string" ? e.data : JSON.stringify(e.data)}\n\n`)
    .join("");
  const bytes = new TextEncoder().encode(text);
  const chunk = init.chunk ?? bytes.length;
  return new Response(
    new ReadableStream({
      start(controller) {
        for (let i = 0; i < bytes.length; i += chunk) controller.enqueue(bytes.slice(i, i + chunk));
        controller.close();
      },
    }),
    { status: init.status ?? 200, headers: { "content-type": "text/event-stream" } },
  );
};

/** Anthropic stream: optional thinking, text, then tool_use blocks. */
export function anthropicTurn(
  parts: {
    thinking?: boolean;
    text?: string;
    tools?: { id: string; name: string; input: unknown; prePopulated?: boolean; emptyPartialDelta?: boolean }[];
    stop?: string;
    omitStop?: boolean;
    usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
  },
  chunk?: number,
) {
  const events: { event: string; data: unknown }[] = [
    {
      event: "message_start",
      data: {
        type: "message_start",
        message: {
          id: "msg_1",
          role: "assistant",
          content: [],
          usage: {
            input_tokens: parts.usage?.input_tokens ?? 10,
            cache_read_input_tokens: parts.usage?.cache_read_input_tokens ?? 0,
            cache_creation_input_tokens: parts.usage?.cache_creation_input_tokens ?? 0,
            output_tokens: 0,
          },
        },
      },
    },
  ];
  let index = 0;
  if (parts.thinking) {
    events.push({ event: "content_block_start", data: { type: "content_block_start", index, content_block: { type: "thinking", thinking: "", signature: "" } } });
    events.push({ event: "content_block_delta", data: { type: "content_block_delta", index, delta: { type: "signature_delta", signature: "sig-abc" } } });
    events.push({ event: "content_block_stop", data: { type: "content_block_stop", index } });
    index++;
  }
  if (parts.text !== undefined) {
    events.push({ event: "content_block_start", data: { type: "content_block_start", index, content_block: { type: "text", text: "" } } });
    for (const piece of parts.text.match(/.{1,7}/gs) ?? []) {
      events.push({ event: "content_block_delta", data: { type: "content_block_delta", index, delta: { type: "text_delta", text: piece } } });
    }
    events.push({ event: "content_block_stop", data: { type: "content_block_stop", index } });
    index++;
  }
  for (const tool of parts.tools ?? []) {
    if (tool.prePopulated) {
      events.push({
        event: "content_block_start",
        data: { type: "content_block_start", index, content_block: { type: "tool_use", id: tool.id, name: tool.name, input: tool.input } },
      });
      if (tool.emptyPartialDelta) {
        events.push({
          event: "content_block_delta",
          data: { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: "" } },
        });
      }
      events.push({ event: "content_block_stop", data: { type: "content_block_stop", index } });
    } else {
      events.push({ event: "content_block_start", data: { type: "content_block_start", index, content_block: { type: "tool_use", id: tool.id, name: tool.name, input: {} } } });
      const json = typeof tool.input === "string" ? tool.input : JSON.stringify(tool.input);
      for (const piece of json.match(/.{1,5}/gs) ?? []) {
        events.push({ event: "content_block_delta", data: { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: piece } } });
      }
      events.push({ event: "content_block_stop", data: { type: "content_block_stop", index } });
    }
    index++;
  }
  events.push({
    event: "message_delta",
    data: {
      type: "message_delta",
      delta: { stop_reason: parts.stop ?? (parts.tools?.length ? "tool_use" : "end_turn") },
      usage: { output_tokens: parts.usage?.output_tokens ?? 5 },
    },
  });
  if (!parts.omitStop) events.push({ event: "message_stop", data: { type: "message_stop" } });
  return sse(events, { chunk });
}

/** OpenAI stream: optional reasoning/refusal/text/tool calls, optional usage chunk, ending in [DONE]. */
export function openAiTurn(
  parts: {
    text?: string;
    refusal?: string;
    reasoning?: string;
    tools?: { id?: string; name: string; args: string; omitIndex?: boolean; repeatId?: boolean; repeatName?: boolean }[];
    finish?: string;
    omitFinish?: boolean;
    omitDone?: boolean;
    usage?: { prompt_tokens?: number; completion_tokens?: number; cached_tokens?: number };
  },
  chunk?: number,
) {
  const events: { data: unknown }[] = [];
  if (parts.reasoning) {
    events.push({ data: { choices: [{ index: 0, delta: { reasoning_content: parts.reasoning } }] } });
  }
  if (parts.refusal) {
    events.push({ data: { choices: [{ index: 0, delta: { refusal: parts.refusal } }] } });
  }
  for (const piece of parts.text?.match(/.{1,7}/gs) ?? []) {
    events.push({ data: { choices: [{ index: 0, delta: { content: piece } }] } });
  }
  (parts.tools ?? []).forEach((tool, i) => {
    events.push({
      data: {
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  ...(tool.omitIndex ? {} : { index: i }),
                  ...(tool.id ? { id: tool.id } : {}),
                  type: "function",
                  function: { name: tool.name, arguments: "" },
                },
              ],
            },
          },
        ],
      },
    });
    for (const piece of tool.args.match(/.{1,4}/gs) ?? []) {
      events.push({
        data: {
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    ...(tool.omitIndex ? {} : { index: i }),
                    ...(tool.repeatId && tool.id ? { id: tool.id } : {}),
                    function: {
                      ...(tool.repeatName ? { name: tool.name } : {}),
                      arguments: piece,
                    },
                  },
                ],
              },
            },
          ],
        },
      });
    }
  });
  if (!parts.omitFinish) {
    events.push({
      data: {
        choices: [{ index: 0, delta: {}, finish_reason: parts.finish ?? (parts.tools?.length ? "tool_calls" : "stop") }],
      },
    });
  }
  if (parts.usage) {
    events.push({
      data: {
        choices: [],
        usage: {
          prompt_tokens: parts.usage.prompt_tokens ?? 10,
          completion_tokens: parts.usage.completion_tokens ?? 5,
          ...(parts.usage.cached_tokens !== undefined
            ? { prompt_tokens_details: { cached_tokens: parts.usage.cached_tokens } }
            : {}),
        },
      },
    });
  }
  if (!parts.omitDone) events.push({ data: "[DONE]" });
  return sse(events, { chunk });
}

export function startFakeProvider(script: FakeScript) {
  const requests: FakeRequest[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const entry = {
        path: new URL(request.url).pathname,
        headers: request.headers,
        signal: request.signal,
        body: await request.json().catch(() => undefined),
      };
      requests.push(entry);
      return script(entry, requests.length - 1);
    },
  });
  return { requests, url: server.url.href.replace(/\/$/, ""), stop: () => server.stop(true) };
}
