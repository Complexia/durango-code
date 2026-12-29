import React, { useEffect, useState } from 'react';
import { Folder } from 'lucide-react';

const PROJECT_ICON_CACHE_MAX = 64;
export const projectIconCache = new Map<string, string | null>();
export const projectIconRequestCache = new Map<string, Promise<string | null>>();
const setProjectIconCache = (projectPath: string, url: string | null) => {
  if (projectIconCache.has(projectPath)) projectIconCache.delete(projectPath);
  projectIconCache.set(projectPath, url);
  while (projectIconCache.size > PROJECT_ICON_CACHE_MAX) {
    const oldest = projectIconCache.keys().next().value;
    if (oldest !== undefined) projectIconCache.delete(oldest);
    else break;
  }
};
export const ProjectIcon: React.FC<{
  projectPath: string;
  size?: number;
  className?: string;
  /** Shown when the project has no icon of its own (default: a folder). */
  fallback?: React.ReactNode;
}> = ({ projectPath, size = 14, className, fallback }) => {
  const [iconUrl, setIconUrl] = useState<string | null | undefined>(
    () => projectIconCache.get(projectPath)
  );
  const [failedUrl, setFailedUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!projectPath) {
      setIconUrl(null);
      return;
    }

    if (projectIconCache.has(projectPath)) {
      const cached = projectIconCache.get(projectPath) ?? null;
      setProjectIconCache(projectPath, cached);
      setIconUrl(cached);
      return;
    }

    let cancelled = false;
    if (!window.orion?.findProjectIcon) {
      setIconUrl(null);
      return;
    }

    let request = projectIconRequestCache.get(projectPath);
    if (!request) {
      const iconRequest = window.orion.findProjectIcon(projectPath).then((url) => {
        setProjectIconCache(projectPath, url);
        return url;
      });
      const sharedRequest = iconRequest.finally(() => {
        if (projectIconRequestCache.get(projectPath) === sharedRequest) {
          projectIconRequestCache.delete(projectPath);
        }
      });
      projectIconRequestCache.set(projectPath, sharedRequest);
      request = sharedRequest;
    }

    void request
      .then((url) => {
        if (!cancelled) setIconUrl(url);
      })
      .catch(() => {
        if (!cancelled) setIconUrl(null);
      });

    return () => {
      cancelled = true;
    };
  }, [projectPath]);

  if (iconUrl && failedUrl !== iconUrl) {
    return (
      <img
        src={iconUrl}
        alt=""
        className={`project-icon ${className ?? ''}`}
        width={size}
        height={size}
        style={{ width: size, height: size }}
        draggable={false}
        onError={() => setFailedUrl(iconUrl)}
      />
    );
  }

  if (fallback !== undefined) return <>{fallback}</>;
  return <Folder size={size} className={className} />;
};
