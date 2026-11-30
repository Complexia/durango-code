import type { McpAppCsp } from './store';

export declare const MCP_APP_FRAME_PROTOCOL: 'durango-mcp-app';
export declare const MCP_APP_FRAME_HOST: 'view';
export declare const MCP_APP_INTERNAL_SOURCE: 'durango-mcp-app-bootstrap';
export declare const MCP_APP_MAX_ERROR_CHARS: number;
export declare const MCP_APP_MAX_CSP_DOMAINS: number;

export declare const sanitizeMcpAppThemeVars: (vars: unknown) => Record<string, string>;

export declare const sanitizeCspDomain: (
  entry: unknown,
  options?: { allowWebSocket?: boolean }
) => string | null;

export declare const sanitizeMcpAppCsp: (raw: unknown) => McpAppCsp | undefined;

export declare const hasExternalMcpAppCsp: (csp: unknown) => boolean;

export declare const buildMcpAppCsp: (csp?: McpAppCsp | null) => string;

export declare const normalizeMcpAppHtml: (
  html: unknown,
  options?: { allowExternalLinks?: boolean; allowBase?: boolean }
) => string;

export declare const buildMcpAppStyleVariables: (
  themeVars?: Record<string, string>,
  appearance?: 'dark' | 'light'
) => Record<string, string>;

export declare const buildMcpAppDocumentHtml: (
  html: unknown,
  options?: {
    themeVars?: Record<string, string>;
    appearance?: 'dark' | 'light';
    csp?: McpAppCsp | null;
    channelToken?: string;
    includeMetaCsp?: boolean;
  }
) => string;
