declare module 'virtual:durango-lucide-names' {
  export const iconNames: readonly string[];
}

declare module 'virtual:durango-lucide-data' {
  export type LucideSvgNode = readonly [tag: string, attrs: Readonly<Record<string, string | number>>];
  export type LucideCatalog = {
    icons: Readonly<Record<string, readonly LucideSvgNode[]>>;
    aliases: Readonly<Record<string, string>>;
  };
  export const lucideCatalog: LucideCatalog;
}
