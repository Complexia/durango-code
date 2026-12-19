import React from 'react';
import type { McpAppVisualProps } from './McpAppVisual';

let loadedMcpAppVisual: React.ComponentType<McpAppVisualProps> | null = null;
let loadPromise: Promise<{ default: React.ComponentType<McpAppVisualProps> }> | null = null;

const loadMcpAppVisual = () => {
  if (!loadPromise) {
    loadPromise = import('./McpAppVisual').then((mod) => {
      loadedMcpAppVisual = mod.McpAppVisual;
      return { default: mod.McpAppVisual };
    });
  }
  return loadPromise;
};

const LazyMcpAppVisualImpl = React.lazy(loadMcpAppVisual);

/** Preloads the lazy McpAppVisual module (used by synchronous SSR unit tests). */
export const preloadMcpAppVisual = async () => {
  await loadMcpAppVisual();
};

export const LazyMcpAppVisual: React.FC<McpAppVisualProps> = React.memo((props) => {
  if (loadedMcpAppVisual) {
    const Component = loadedMcpAppVisual;
    return <Component {...props} />;
  }
  return (
    <React.Suspense fallback={<div className="mcp-app-card" aria-busy="true" />}>
      <LazyMcpAppVisualImpl {...props} />
    </React.Suspense>
  );
});
