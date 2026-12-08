const STRIPPED_SCHEMA_KEYS = new Set(['$schema', 'additionalProperties', '$id', 'examples']);

/**
 * Recursively sanitize JSON Schema objects for strict upstreams (e.g. Gemini),
 * removing unsupported draft keywords and empty defaults cleanly.
 */
export function sanitizeJsonSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) {
    return schema.map(sanitizeJsonSchema);
  }
  if (!schema || typeof schema !== 'object') {
    return schema;
  }

  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema as Record<string, unknown>)) {
    if (STRIPPED_SCHEMA_KEYS.has(key)) continue;
    if (
      key === 'default' &&
      (value === '' ||
        value === null ||
        (Array.isArray(value) && value.length === 0) ||
        (typeof value === 'object' && Object.keys(value as Record<string, unknown>).length === 0))
    ) {
      continue;
    }
    out[key] = sanitizeJsonSchema(value);
  }
  return out;
}

export function sanitizeToolDefinitions(tools: unknown[]): unknown[] {
  return tools.map((tool) => {
    if (!tool || typeof tool !== 'object') return tool;
    const t = tool as Record<string, unknown>;
    if (t.type === 'function' && t.function && typeof t.function === 'object') {
      const fn = t.function as Record<string, unknown>;
      return {
        ...t,
        function: {
          ...fn,
          parameters:
            fn.parameters !== undefined ? sanitizeJsonSchema(fn.parameters) : undefined,
        },
      };
    }
    return sanitizeJsonSchema(t);
  });
}
