import type { BrowserUseMode, ProviderBrowserMode, ProviderId, ProviderRuntimeOptions } from '../store';

export type ResolvedBrowserMode = 'builtin' | 'durango-chrome' | 'chrome' | 'external' | 'dual' | 'off';

export const CLAUDE_BROWSER_MODES: readonly ProviderBrowserMode[];
export const CODEX_BROWSER_USE_MODES: readonly BrowserUseMode[];

export function claudeBrowserSetting(
  providerOptions: ProviderRuntimeOptions | undefined,
  options?: { chromeConnected?: boolean }
): ProviderBrowserMode;

export function codexBrowserUseMode(
  providerOptions: ProviderRuntimeOptions | undefined,
  options?: { chromeConnected?: boolean }
): BrowserUseMode;

export function universalProviderBrowserSetting(
  providerOptions: ProviderRuntimeOptions | undefined,
  options?: { chromeConnected?: boolean }
): ProviderBrowserMode;

export function browserModeFor(
  providerId: ProviderId | string,
  providerOptions: ProviderRuntimeOptions | undefined,
  accessMode: string,
  options?: { chromeConnected?: boolean }
): ResolvedBrowserMode;

export function hasBuiltinBrowser(mode: string | null | undefined): boolean;

export function isChromeExtensionAllowed(context?: {
  browserMode?: string | null;
  accessMode?: string | null;
}): boolean;
