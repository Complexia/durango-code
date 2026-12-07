export declare const NATIVE_HOST_NAME: string;
export declare const DURANGO_CHROME_UNPACKED_EXTENSION_ID: string;
export declare const DURANGO_CHROME_WEB_STORE_EXTENSION_ID: string;
export declare const DURANGO_CHROME_WEB_STORE_URL: string;
export declare const DURANGO_CHROME_EXTENSION_ID: string;

export declare function normalizeChromeExtensionId(value: unknown): string;

export declare function resolveChromeWebStoreExtensionId(options?: {
  env?: Record<string, string | undefined> | null;
  webStoreExtensionId?: string | null;
}): string;

export declare function resolveChromeWebStoreUrl(options?: {
  env?: Record<string, string | undefined> | null;
  webStoreExtensionId?: string | null;
  webStoreUrl?: string | null;
}): string;

export declare function getAllowedChromeExtensionIds(options?: {
  env?: Record<string, string | undefined> | null;
  webStoreExtensionId?: string | null;
  extraExtensionIds?: string[];
}): string[];
