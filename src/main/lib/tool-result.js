/**
 * Shared MCP tool result envelope builders for the Electron main process.
 * Pure Node ESM — zero external dependencies.
 */

/** Standard MCP text result envelope. */
export const textResult = (text, { isError = false, structuredContent } = {}) => ({
  content: [{ type: 'text', text: String(text ?? '') }],
  ...(structuredContent !== undefined ? { structuredContent } : {}),
  ...(isError ? { isError: true } : {}),
});

/** Standard MCP JSON text result envelope. */
export const jsonResult = (value, { isError = false, indent = 2, structuredContent } = {}) =>
  textResult(JSON.stringify(value, null, indent), { isError, structuredContent });

/** Standard MCP error result envelope from an Error or string. */
export const errorResult = (error, prefix = '') => {
  const message = error instanceof Error ? error.message : String(error ?? 'Unknown error');
  return textResult(prefix ? `${prefix}${message}` : message, { isError: true });
};

/** Standard MCP image result envelope, optionally preceded by caption text. */
export const imageResult = (data, mimeType = 'image/png', text = null) => ({
  content: [
    ...(text ? [{ type: 'text', text: String(text) }] : []),
    { type: 'image', data: String(data), mimeType },
  ],
});
