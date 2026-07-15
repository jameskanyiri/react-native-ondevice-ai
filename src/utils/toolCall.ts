import { parseToolCall, type ToolCall } from 'react-native-executorch';

/**
 * Gemma emits tool calls in its own native format (not the JSON array that
 * react-native-executorch's `parseToolCall` expects), wrapped in special tokens:
 *
 *   <|tool_call>call:get_weather{location:<|"|>Nairobi<|"|>}<tool_call|>
 *
 * Value encoding (from the model's chat template `format_argument` macro):
 *   - string   -> <|"|>value<|"|>
 *   - boolean  -> true | false
 *   - number   -> bare (e.g. 24)
 *   - object   -> { <|"|>key<|"|>:value, ... }   (nested keys are escaped)
 *   - array    -> [ value, value, ... ]
 * Top-level argument keys are bare (e.g. `location:`), nested keys are escaped.
 *
 * This module parses that format into the same `ToolCall` shape the library uses.
 */

const CALL_OPEN = '<|tool_call>';
const CALL_CLOSE = '<tool_call|>';
const STR = '<|"|>';

/** Recursive-descent parser for a single native argument object `{...}`. */
class ArgParser {
  private i = 0;
  constructor(private readonly s: string) {}

  parseValue(): unknown {
    this.skipWs();
    if (this.s.startsWith(STR, this.i)) return this.parseString();
    const ch = this.s[this.i];
    if (ch === '{') return this.parseObject();
    if (ch === '[') return this.parseArray();
    return this.parseScalar();
  }

  private skipWs() {
    while (this.i < this.s.length && /\s/.test(this.s[this.i])) this.i++;
  }

  private parseString(): string {
    this.i += STR.length; // consume opening <|"|>
    const close = this.s.indexOf(STR, this.i);
    const value = close === -1 ? this.s.slice(this.i) : this.s.slice(this.i, close);
    this.i = close === -1 ? this.s.length : close + STR.length;
    return value;
  }

  private parseObject(): Record<string, unknown> {
    const obj: Record<string, unknown> = {};
    this.i++; // consume {
    this.skipWs();
    if (this.s[this.i] === '}') {
      this.i++;
      return obj;
    }
    while (this.i < this.s.length) {
      this.skipWs();
      const key = this.s.startsWith(STR, this.i) ? this.parseString() : this.readBareKey();
      this.skipWs();
      if (this.s[this.i] === ':') this.i++;
      obj[key.trim()] = this.parseValue();
      this.skipWs();
      if (this.s[this.i] === ',') {
        this.i++;
        continue;
      }
      if (this.s[this.i] === '}') this.i++;
      break;
    }
    return obj;
  }

  private parseArray(): unknown[] {
    const arr: unknown[] = [];
    this.i++; // consume [
    this.skipWs();
    if (this.s[this.i] === ']') {
      this.i++;
      return arr;
    }
    while (this.i < this.s.length) {
      arr.push(this.parseValue());
      this.skipWs();
      if (this.s[this.i] === ',') {
        this.i++;
        continue;
      }
      if (this.s[this.i] === ']') this.i++;
      break;
    }
    return arr;
  }

  private readBareKey(): string {
    const start = this.i;
    while (this.i < this.s.length && !':,}'.includes(this.s[this.i])) this.i++;
    return this.s.slice(start, this.i);
  }

  private parseScalar(): unknown {
    const start = this.i;
    while (this.i < this.s.length && !',}]'.includes(this.s[this.i])) this.i++;
    const raw = this.s.slice(start, this.i).trim();
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    if (raw === 'null') return null;
    if (raw !== '' && !Number.isNaN(Number(raw))) return Number(raw);
    return raw;
  }
}

/** Parse every `<|tool_call>call:NAME{...}<tool_call|>` block in the text. */
export function parseGemmaToolCalls(text: string): ToolCall[] {
  const calls: ToolCall[] = [];
  let from = 0;

  while (true) {
    const start = text.indexOf(CALL_OPEN, from);
    if (start === -1) break;

    const bodyStart = start + CALL_OPEN.length;
    const end = text.indexOf(CALL_CLOSE, bodyStart);
    const body = (end === -1 ? text.slice(bodyStart) : text.slice(bodyStart, end)).trim();
    from = end === -1 ? text.length : end + CALL_CLOSE.length;

    // body looks like: call:get_weather{...}
    const prefixed = body.startsWith('call:') ? body.slice('call:'.length) : body;
    const brace = prefixed.indexOf('{');
    if (brace === -1) {
      if (end === -1) break;
      continue;
    }
    const toolName = prefixed.slice(0, brace).trim();
    if (!toolName) {
      if (end === -1) break;
      continue;
    }
    const parsed = new ArgParser(prefixed.slice(brace)).parseValue();
    const argumentsObject =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};

    calls.push({ toolName, arguments: argumentsObject });
    if (end === -1) break;
  }

  return calls;
}

/**
 * Parse tool calls from a model response, supporting both Gemma's native format
 * and the JSON `[{ name, arguments }]` format handled by the library.
 */
export function parseToolCalls(text: string): ToolCall[] {
  const native = parseGemmaToolCalls(text);
  if (native.length > 0) return native;
  return parseToolCall(text);
}

/** Remove any leftover native special-token markup before showing text to the user. */
export function stripToolMarkup(text: string): string {
  return text
    .replace(/<\|tool_call>[\s\S]*?<tool_call\|>/g, '')
    .replace(/<\|tool_response>[\s\S]*?(<tool_response\|>|$)/g, '')
    .replace(/<\|[^>]*>|<[^>]*\|>/g, '')
    .replace(/<\|"\|>/g, '')
    .trim();
}
