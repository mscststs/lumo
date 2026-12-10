/**
 * Type recovery for tool-call arguments, at the execution boundary.
 *
 * A tool's `inputSchema` reaches the model as JSON Schema and is enforced by
 * nobody on the way back:
 *
 *  - the host declares brokered tools with `jsonSchema(...)` and no `validate`
 *    (see `BrokeredMcpServer`), so the AI SDK passes the model's object through
 *    unchanged;
 *  - the worker receives those arguments over the bridge and calls
 *    `tool.execute(params)` directly (see `invokeTool`), so the zod schema a
 *    built-in tool *declares* is never parsed either.
 *
 * That is why `tabId: z.number().optional()` was documentation only. A model
 * that writes `"tabId": "1666641139"` sent a string into
 * `chrome.scripting.executeScript`, which rejected it with
 * `Invalid type: expected integer, found string` — an error the model cannot
 * act on and the user reads as "the tool broke".
 *
 * The repair is deliberately narrow. Only values whose intended type is already
 * unambiguous from the schema are converted, and only when the conversion is
 * lossless and mechanically decidable:
 *
 * - `integer` / `number` fields accept a plain decimal string;
 * - `boolean` fields accept the literal `"true"` / `"false"`.
 *
 * Nothing else is guessed. `Boolean("false")` is `true`, `Number("")` is `0`,
 * and `Number("1 tab")` is `NaN`: each would silently change what the model
 * asked for, which is worse than letting the tool reject the value. An
 * unconvertible value is left untouched so the tool's own boundary can report
 * it (`getTargetTabId` in `page-interact` names the field and the received
 * value). This mirrors `lib/ai/tool-call-repair.ts`: repair transport-shaped
 * faults, surface reasoning-shaped ones.
 */

import { asSchema } from 'ai';

/** The JSON Schema subset this module reads. */
type JsonSchema = Record<string, unknown>;

/** The one field normalization needs — every AI SDK tool has it. */
interface SchemaCarrier {
  inputSchema?: unknown;
}

interface CoercedArgument {
  /** Dotted path of the converted value, e.g. `tabId` or `tabIds[0]`. */
  path: string;
  from: unknown;
  to: unknown;
}

interface NormalizedArguments {
  value: unknown;
  coerced: CoercedArgument[];
}

/** The schema's `type`, as a list, because JSON Schema allows a union. */
function schemaTypes(schema: JsonSchema): string[] {
  const declared = schema.type;
  if (typeof declared === 'string') return [declared];
  if (Array.isArray(declared)) {
    return declared.filter((type): type is string => typeof type === 'string');
  }
  return [];
}

/** A nested schema object, if the property declares one. */
function isSchema(value: unknown): value is JsonSchema {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * A decimal string that means exactly one finite number, or `undefined`.
 *
 * Rejects empty strings, hex/octal spellings, `Infinity`, `NaN` and anything
 * with trailing text: those are not type accidents, they are different values.
 */
function numericValue(text: string, integer: boolean): number | undefined {
  const trimmed = text.trim();
  if (!/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) return undefined;
  const value = Number(trimmed);
  if (!Number.isFinite(value)) return undefined;
  if (integer && !Number.isInteger(value)) return undefined;
  return value;
}

/** `"true"` / `"false"`, in the spellings a model actually emits. */
function booleanValue(text: string): boolean | undefined {
  const trimmed = text.trim().toLowerCase();
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  return undefined;
}

/** A string that the schema says is a number or a boolean. */
function coerceScalar(
  text: string,
  schema: JsonSchema,
  path: string,
  coerced: CoercedArgument[],
): string | number | boolean {
  const types = schemaTypes(schema);
  if (types.includes('integer') || types.includes('number')) {
    const numeric = numericValue(text, types.includes('integer'));
    if (numeric !== undefined) {
      coerced.push({ path, from: text, to: numeric });
      return numeric;
    }
    return text;
  }
  if (types.includes('boolean')) {
    const boolean = booleanValue(text);
    if (boolean !== undefined) {
      coerced.push({ path, from: text, to: boolean });
      return boolean;
    }
  }
  return text;
}

function walkArray(
  items: unknown[],
  schema: JsonSchema,
  path: string,
  coerced: CoercedArgument[],
): unknown {
  if (!schemaTypes(schema).includes('array') || !isSchema(schema.items)) return items;
  const itemSchema = schema.items;
  return items.map((item, index) => walk(item, itemSchema, `${path}[${index}]`, coerced));
}

function walkObject(
  value: Record<string, unknown>,
  schema: JsonSchema,
  path: string,
  coerced: CoercedArgument[],
): unknown {
  const properties = isSchema(schema.properties) ? schema.properties : undefined;
  if (!properties) return value;
  let changed = false;
  const next: Record<string, unknown> = { ...value };
  for (const [key, propertySchema] of Object.entries(properties)) {
    if (!(key in next) || !isSchema(propertySchema)) continue;
    const before = next[key];
    const after = walk(before, propertySchema, path ? `${path}.${key}` : key, coerced);
    if (after !== before) {
      next[key] = after;
      changed = true;
    }
  }
  return changed ? next : value;
}

function walk(
  value: unknown,
  schema: JsonSchema,
  path: string,
  coerced: CoercedArgument[],
): unknown {
  if (typeof value === 'string') return coerceScalar(value, schema, path, coerced);
  if (Array.isArray(value)) return walkArray(value, schema, path, coerced);
  if (value != null && typeof value === 'object') {
    return walkObject(value as Record<string, unknown>, schema, path, coerced);
  }
  return value;
}

/**
 * Convert the arguments a tool call carries against its own declared schema.
 *
 * Exported for tests and for callers that already hold a plain JSON Schema.
 */
export function normalizeArguments(value: unknown, schema: JsonSchema): NormalizedArguments {
  const coerced: CoercedArgument[] = [];
  const normalized = walk(value, schema, '', coerced);
  return { value: normalized, coerced };
}

/**
 * Read a tool's input schema as plain JSON Schema.
 *
 * The AI SDK's schema wrapper is the only common shape between built-in tools
 * (zod) and page/external declarations (plain JSON Schema), and it renders both.
 * A schema that cannot be rendered disables normalization for that tool rather
 * than failing the call: this layer is a convenience, never a gate.
 */
export function toolInputJsonSchema(tool: SchemaCarrier): JsonSchema | undefined {
  const inputSchema = tool.inputSchema;
  if (inputSchema == null) return undefined;
  try {
    // `asSchema` returns a lazy wrapper whose `jsonSchema` getter resolves
    // synchronously for both zod and `jsonSchema(...)` declarations.
    const rendered = asSchema(inputSchema as Parameters<typeof asSchema>[0]).jsonSchema as unknown;
    if (rendered == null || typeof rendered !== 'object') return undefined;
    if (typeof (rendered as PromiseLike<unknown>).then === 'function') return undefined;
    return rendered as JsonSchema;
  } catch {
    return undefined;
  }
}

/**
 * Normalize a tool call's arguments, logging whatever was converted.
 *
 * One line per call, and only when something changed: the log exists to show
 * *that the model's formatting degraded*, not to narrate every invocation.
 */
export function normalizeToolCallArguments(tool: SchemaCarrier, params: unknown): unknown {
  const schema = toolInputJsonSchema(tool);
  if (!schema) return params;
  const { value, coerced } = normalizeArguments(params, schema);
  if (coerced.length > 0) {
    const changes = coerced
      .map(({ path, from, to }) => `${path} ${JSON.stringify(from)} → ${JSON.stringify(to)}`)
      .join(', ');
    console.debug(`[Lumo MCP] coerced tool arguments: ${changes}`);
  }
  return value;
}
