const TRAILING_JUNK = /^(?:\s|[}\]]|<\/?(?:invoke|parameter|function_calls?|tool_call|tool_use)(?:\s[^>]*)?>)*$/i;

export type RepairedToolArgs = {
  input: unknown;
  repaired: boolean;
  invalid?: string;
};

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Finds the end index (exclusive) of the first complete JSON object in `text`,
 * respecting double-quoted string literals and escape sequences.
 */
function findFirstJsonObjectEnd(text: string): number {
  const start = text.indexOf("{");
  if (start < 0) return -1;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === "\"") inString = false;
      continue;
    }
    if (ch === "\"") inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

/**
 * Parses model-generated tool arguments, repairing common trailing-garbage glitches
 * (extra closing braces or stray `</invoke>` / `</tool_call>` XML wrappers) before
 * rejecting the call as invalid.
 */
export function repairToolCallArgs(raw: string): RepairedToolArgs {
  const trimmed = raw.trim();
  if (!trimmed) return { input: {}, repaired: false };
  try {
    const parsed = JSON.parse(trimmed);
    if (isObjectRecord(parsed)) return { input: parsed, repaired: false };
    return { input: {}, repaired: false, invalid: "Tool arguments were not a JSON object" };
  } catch {
    // Attempt prefix extraction only when the remaining tail is harmless closing junk.
  }

  const start = trimmed.indexOf("{");
  if (start >= 0 && trimmed.slice(0, start).trim() === "") {
    const end = findFirstJsonObjectEnd(trimmed);
    if (end > start) {
      const prefix = trimmed.slice(start, end);
      const tail = trimmed.slice(end);
      if (tail && TRAILING_JUNK.test(tail)) {
        try {
          const parsed = JSON.parse(prefix);
          if (isObjectRecord(parsed)) return { input: parsed, repaired: true };
        } catch {
          // Fall through to invalid.
        }
      }
    }
  }
  return { input: {}, repaired: false, invalid: "Tool arguments were not a valid JSON object" };
}

const ALL_TAG_NAMES = ["invoke", "parameter", "tool_call", "function_calls", "function_call", "tool_use"] as const;
const PIPE_MARKER_PREFIX = "|tool_call";
const MAX_PENDING_TAG_CHARS = 256;
const MAX_LEAKED_BLOCK_CHARS = 16_384;

const LEAKED_BLOCK =
  /<(invoke|tool_call|function_calls|function_call|tool_use)(?:\s[^>]*)?>[\s\S]*?<\/\1\s*>/gi;
const LEAKED_TAG =
  /<\/?(?:invoke|parameter|tool_call|function_calls|function_call|tool_use)(?:\s[^>]*)?>|<\|\/?tool_call[^>\n]*>/gi;

/** Removes stray tool-call XML artifacts occasionally leaked into assistant text by compatible models. */
export function stripLeakedToolXml(text: string): string {
  return text.replace(LEAKED_BLOCK, "").replace(LEAKED_TAG, "");
}

/**
 * Returns true if `tail` (starting with `<`, containing no `>`) is still a valid
 * character-by-character prefix of a leaked tool-call XML tag or `<|tool_call...>` marker.
 * Ordinary HTML/prose like `<p>`, `<i>`, `<foo>`, `<table`, or `x < 5` returns false immediately.
 */
function isPotentialLeakedTagPrefix(tail: string): boolean {
  if (tail.length > MAX_PENDING_TAG_CHARS || tail.includes(">") || tail.includes("\n")) return false;
  const afterLt = tail.slice(1).toLowerCase();
  if (afterLt === "" || afterLt === "/" || afterLt === "|") return true;

  if (afterLt.startsWith("|")) {
    return (
      PIPE_MARKER_PREFIX.startsWith(afterLt) ||
      afterLt.startsWith(PIPE_MARKER_PREFIX) ||
      "|/tool_call".startsWith(afterLt) ||
      afterLt.startsWith("|/tool_call")
    );
  }

  const isClosing = afterLt.startsWith("/");
  const namePart = isClosing ? afterLt.slice(1) : afterLt;
  if (namePart === "") return true;

  for (const tag of ALL_TAG_NAMES) {
    if (tag.startsWith(namePart)) return true;
    if (namePart.startsWith(tag)) {
      const next = namePart[tag.length];
      if (next !== undefined && /\s/.test(next)) return true;
    }
  }
  return false;
}

/** Finds the earliest `<` after the last `>` whose trailing slice could still complete a leaked tag. */
function findPotentialTagStart(text: string): number {
  const startFrom = text.lastIndexOf(">") + 1;
  let pos = text.indexOf("<", startFrom);
  while (pos >= 0) {
    if (isPotentialLeakedTagPrefix(text.slice(pos))) return pos;
    pos = text.indexOf("<", pos + 1);
  }
  return -1;
}

/**
 * Stateful streaming scrubber that strips complete leaked `<invoke>...</invoke>` /
 * `<tool_call>...</tool_call>` blocks and stray tool XML tags without stalling ordinary prose
 * or discarding unclosed text on flush.
 */
export function createToolXmlScrubber() {
  let pending = "";
  let inLeakedBlock: string | null = null;
  let leakedBuffer = "";

  const openPattern = /<(invoke|tool_call|function_calls|function_call|tool_use)(?:\s[^>]*)?>/i;
  const strayTagPattern =
    /<\/?(?:invoke|parameter|tool_call|function_calls|function_call|tool_use)(?:\s[^>]*)?>|<\|\/?tool_call[^>\n]*>/i;

  function drain(flush: boolean): string {
    let out = "";
    while (pending || (flush && inLeakedBlock)) {
      if (inLeakedBlock) {
        if (pending) {
          leakedBuffer += pending;
          pending = "";
        }
        const closePattern = new RegExp(`</${inLeakedBlock}\\s*>`, "i");
        const closeMatch = closePattern.exec(leakedBuffer);
        if (closeMatch) {
          // Confirmed complete leaked tool-call XML block: drop it and resume draining any tail.
          pending = leakedBuffer.slice(closeMatch.index + closeMatch[0].length);
          leakedBuffer = "";
          inLeakedBlock = null;
          continue;
        }
        if (flush || leakedBuffer.length > MAX_LEAKED_BLOCK_CHARS) {
          // Opening tag was never closed (or exceeded block cap): flush held buffer so prose is never lost.
          out += leakedBuffer;
          leakedBuffer = "";
          inLeakedBlock = null;
          continue;
        }
        break;
      }

      const openMatch = openPattern.exec(pending);
      const tagMatch = strayTagPattern.exec(pending);

      const earliestOpen = openMatch ? openMatch.index : Infinity;
      const earliestTag = tagMatch ? tagMatch.index : Infinity;

      if (earliestOpen <= earliestTag && openMatch) {
        out += pending.slice(0, openMatch.index);
        inLeakedBlock = openMatch[1]!.toLowerCase();
        leakedBuffer = openMatch[0];
        pending = pending.slice(openMatch.index + openMatch[0].length);
        continue;
      }
      if (tagMatch) {
        out += pending.slice(0, tagMatch.index);
        pending = pending.slice(tagMatch.index + tagMatch[0].length);
        continue;
      }

      if (!flush) {
        const holdAt = findPotentialTagStart(pending);
        if (holdAt >= 0) {
          out += pending.slice(0, holdAt);
          pending = pending.slice(holdAt);
          break;
        }
      }

      out += pending;
      pending = "";
    }
    return out;
  }

  return {
    push(delta: string): string {
      if (!delta) return "";
      pending += delta;
      return drain(false);
    },
    flush(): string {
      return drain(true);
    },
  };
}
