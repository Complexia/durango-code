import React, { useEffect } from 'react';
import { create } from 'zustand';

type InstallState = { slug: string | null; open: (slugOrUrl: string) => void; close: () => void };

export const useInstallDialog = create<InstallState>((set) => ({
  slug: null,
  open: (slugOrUrl) => set({ slug: slugOrUrl.trim() || null }),
  close: () => set({ slug: null }),
}));

export const openCommunityInstall = (slugOrUrl: string) => useInstallDialog.getState().open(slugOrUrl);

const LazyCommunityInstallDialog = React.lazy(() =>
  import('./CommunityThemes').then((m) => ({ default: m.CommunityInstallDialogContent }))
);

/**
 * Lightweight host mounted in App.tsx so orion://theme/install deep links work
 * without bundling CommunityThemes.tsx into the initial renderer chunk.
 */
export const CommunityInstallDialogHost: React.FC = () => {
  const slug = useInstallDialog((state) => state.slug);

  useEffect(() => {
    const api = window.orion?.themes;
    if (!api?.onInstallRequest) return undefined;
    void api.takeInstallRequest?.().then((result) => {
      if (result.ok && result.value) openCommunityInstall(result.value);
    });
    return api.onInstallRequest((next) => {
      void api.takeInstallRequest?.();
      openCommunityInstall(next);
    });
  }, []);

  if (!slug) return null;
  return (
    <React.Suspense fallback={null}>
      <LazyCommunityInstallDialog />
    </React.Suspense>
  );
};
