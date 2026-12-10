/**
 * How a built-in server describes its tools.
 *
 * Every server needs the same two things, and they belong in one place because
 * they are the contract the model reads:
 *
 *  - the zod→JSON Schema rendering. A tool's `inputSchema` is a zod object at
 *    runtime and a JSON Schema everywhere else (settings UI, `mcp describe`,
 *    the extension-provider bridge).
 *  - the tool's **return shape**, one line of prose.
 *
 * `returns` exists because a shell caller has to know what it is about to
 * receive, and nothing said. The failure it repairs: the model called
 * `mcp call page_read`, received a JSON object, and spent six steps trying to
 * unwrap an envelope that was never there — its first call had used `--json`,
 * which *does* wrap, and no surface anywhere explained the difference. A tool
 * whose shape is declared is a tool the model can pipe.
 *
 * Keep the line short and concrete: the keys the caller must extract, and how
 * the result is bounded. Field-by-field prose belongs in the tool description.
 */

import { z } from 'zod';
import type { AnyTool, McpToolDefinition, ToolOutputs } from './types';

/**
 * Render a tool's zod schema as JSON Schema.
 *
 * A schema that cannot be rendered degrades to an empty object schema rather
 * than throwing: `mcp tools` and the settings UI must survive one bad tool.
 */
function toJsonSchema(schema: unknown): Record<string, unknown> {
  if (!schema || typeof schema !== 'object') return { type: 'object', properties: {} };
  try {
    const json = z.toJSONSchema(schema as z.ZodType, { io: 'input' }) as Record<string, unknown>;
    delete json.$schema;
    return json;
  } catch {
    return { type: 'object', properties: {} };
  }
}

/** A tool's own output declaration, if it made one. */
function declaredOutputs(definition: AnyTool): ToolOutputs | undefined {
  const metadata = (definition as { metadata?: unknown }).metadata;
  if (!metadata || typeof metadata !== 'object') return undefined;
  const outputs = (metadata as { outputs?: unknown }).outputs;
  if (!outputs || typeof outputs !== 'object') return undefined;
  return outputs as ToolOutputs;
}

/** Declarations for a server's tools, with the return shapes it declares. */
export function describeTools(
  tools: Record<string, AnyTool>,
  returns: Readonly<Record<string, string>>,
): McpToolDefinition[] {
  return Object.entries(tools).map(([name, definition]) => {
    const declared = returns[name];
    const outputs = declaredOutputs(definition);
    return {
      name,
      description: (definition as { description?: string }).description ?? '',
      // Before the schema: `mcp describe` prints this object in order, and the
      // answer to "what will I get back" should not sit below 40 lines of schema.
      ...(declared ? { returns: declared } : {}),
      // Not a second table: the tool's own metadata is the one declaration.
      ...(outputs ? { outputs } : {}),
      inputSchema: toJsonSchema((definition as { inputSchema?: unknown }).inputSchema),
    };
  });
}
