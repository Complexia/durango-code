import React from 'react';
import { AppWindow, ScanText } from 'lucide-react';
import { toast } from 'sonner';
import { useOrionStore, type SnapShotAttachmentInfo } from '../store';

// Opens a SnapShot's accessibility outline in the Code tab.
export const openSnapShotOutline = async (filePath: string) => {
  try {
    const result = await window.orion.openLinkedFile({ href: filePath, baseDirs: [] });
    if (!result.ok || !result.path || result.content === undefined) {
      toast.error(result.error ?? 'Could not open the SnapShot text.');
      return;
    }
    const store = useOrionStore.getState();
    store.openFile(result.path, result.content, { preview: result.preview });
    store.setSettingsOpen(false);
    store.setActiveTab('code');
  } catch {
    toast.error('Could not open the SnapShot text.');
  }
};

// The line above a SnapShot file's name in the composer: which app it came
// from, and for the outline that it carries the app's text.
export const SnapShotAttachmentBadge: React.FC<{ snapshot: SnapShotAttachmentInfo }> = ({ snapshot }) => (
  <span
    className="flex min-w-0 items-center gap-1 text-[10.5px] font-medium uppercase tracking-wide text-[var(--text-secondary)]"
    title={
      snapshot.kind === 'accessibility'
        ? `App text captured from ${snapshot.appName}${snapshot.truncated ? ' (partial)' : ''}. Click to open.`
        : `SnapShot of ${snapshot.appName}${snapshot.windowTitle ? ` - ${snapshot.windowTitle}` : ''}`
    }
  >
    {snapshot.kind === 'accessibility' ? <ScanText size={11} /> : <AppWindow size={11} />}
    <span className="truncate">
      {snapshot.kind === 'accessibility' ? 'App text' : 'SnapShot'}
    </span>
  </span>
);
