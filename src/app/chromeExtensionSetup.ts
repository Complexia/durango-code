import { resolveChromeWebStoreUrl } from '../shared/chrome-extension-config.js';

export type ChromeSetupStepState = 'done' | 'warning' | 'missing' | 'waiting' | 'checking';

export type ChromeSetupStep = {
  id: 'native-host' | 'extension' | 'connected';
  label: string;
  state: ChromeSetupStepState;
  summary: string;
};

export type ChromeSetupViewModel = {
  chipLabel: string;
  chipClass: 'authenticated' | 'unauthenticated' | '';
  webStoreUrl: string;
  steps: ChromeSetupStep[];
  guidance: string | null;
};

const formatBrowsers = (browsers: string[] | undefined): string => {
  if (!Array.isArray(browsers) || browsers.length === 0) return '';
  return browsers.join(', ');
};

export const deriveChromeExtensionSetupModel = (
  status: OrionChromeExtensionStatus | null
): ChromeSetupViewModel => {
  const webStoreUrl =
    status && typeof status.webStoreUrl === 'string'
      ? status.webStoreUrl.trim()
      : resolveChromeWebStoreUrl();

  if (!status) {
    return {
      chipLabel: 'Checking…',
      chipClass: '',
      webStoreUrl,
      steps: [
        { id: 'native-host', label: 'Native host', state: 'checking', summary: 'Checking native messaging host…' },
        { id: 'extension', label: 'Extension installed', state: 'checking', summary: 'Checking browser profiles…' },
        { id: 'connected', label: 'Connected', state: 'checking', summary: 'Checking bridge connection…' },
      ],
      guidance: null,
    };
  }

  const connected = Boolean(status.connected);
  const nativeHostInstalled = Boolean(status.nativeHostInstalled);
  const extensionInstalled = connected || Boolean(status.extensionInstalled);
  const extensionDisabled = !connected && extensionInstalled && status.extensionEnabled === false;
  const browsersLabel = formatBrowsers(status.extensionBrowsers);
  const tabCount = status.tabCount ?? 0;
  const tabWord = tabCount === 1 ? 'tab' : 'tabs';

  let chipLabel: string;
  let chipClass: 'authenticated' | 'unauthenticated' | '';
  if (connected) {
    chipLabel = status.extensionOutdated
      ? `Connected · update available`
      : `Connected · ${tabCount} ${tabWord}`;
    chipClass = 'authenticated';
  } else if (!nativeHostInstalled && !extensionInstalled) {
    chipLabel = 'Not set up · Host & extension missing';
    chipClass = 'unauthenticated';
  } else if (!nativeHostInstalled && extensionInstalled) {
    chipLabel = 'Not set up · Native host missing';
    chipClass = 'unauthenticated';
  } else if (extensionDisabled) {
    chipLabel = 'Extension disabled in browser';
    chipClass = 'unauthenticated';
  } else if (!extensionInstalled) {
    chipLabel = 'Not set up · Extension missing';
    chipClass = 'unauthenticated';
  } else {
    chipLabel = 'Waiting for browser connection';
    chipClass = '';
  }

  const nativeHostStep: ChromeSetupStep = nativeHostInstalled
    ? {
        id: 'native-host',
        label: 'Native host',
        state: 'done',
        summary: 'Installed and refreshed automatically on launch (Chrome, Brave, Edge, Arc, Chromium).',
      }
    : {
        id: 'native-host',
        label: 'Native host',
        state: 'missing',
        summary: status.nativeHostError
          ? `Automatic setup failed (${status.nativeHostError}) — click Install Native Host to retry.`
          : 'Not installed yet — click Install Native Host below.',
      };

  const versionTag = status.extensionVersion ? ` (v${status.extensionVersion})` : '';
  const extensionStep: ChromeSetupStep = extensionDisabled
    ? {
        id: 'extension',
        label: 'Extension installed',
        state: 'warning',
        summary: `Installed${browsersLabel ? ` in ${browsersLabel}` : ''}, but disabled — turn on "Durango Code Browser Bridge" in chrome://extensions.`,
      }
    : extensionInstalled
      ? {
          id: 'extension',
          label: 'Extension installed',
          state: status.extensionOutdated ? 'warning' : 'done',
          summary: status.extensionOutdated
            ? `Installed${versionTag} — reload or update to v${status.expectedExtensionVersion} in chrome://extensions.`
            : browsersLabel
              ? `Installed in ${browsersLabel}${versionTag}.`
              : `Installed${versionTag}.`,
        }
      : {
          id: 'extension',
          label: 'Extension installed',
          state: 'missing',
          summary: webStoreUrl
            ? 'Not installed yet — click Add from Chrome Web Store below.'
            : 'Not installed yet — open chrome://extensions with Developer mode on, click Open Extension Folder, and load it via Load unpacked.',
        };

  const connectedStep: ChromeSetupStep = connected
    ? {
        id: 'connected',
        label: 'Connected',
        state: 'done',
        summary: `Connected to browser (${tabCount} open ${tabWord}).`,
      }
    : {
        id: 'connected',
        label: 'Connected',
        state: 'waiting',
        summary:
          nativeHostInstalled && extensionInstalled && !extensionDisabled
            ? 'Open your browser, click Reconnect in the extension popup, or reload it in chrome://extensions.'
            : extensionDisabled
              ? 'Enable the extension in your browser to connect.'
              : !nativeHostInstalled && extensionInstalled
                ? 'Install or repair the native host above — the extension will connect automatically.'
                : 'Connects automatically once the steps above are complete.',
      };

  let guidance: string | null = null;
  if (connected && status.extensionOutdated && status.expectedExtensionVersion) {
    guidance = `Update available: extension is on v${status.extensionVersion}; reload it in chrome://extensions to update to v${status.expectedExtensionVersion}.`;
  } else if (!connected) {
    if (!nativeHostInstalled && !extensionInstalled) {
      guidance = webStoreUrl
        ? 'Missing both steps: click Install Native Host, then Add from Chrome Web Store.'
        : 'Missing both steps: click Install Native Host, then open chrome://extensions with Developer mode on, click Open Extension Folder, and load the folder with Load unpacked.';
    } else if (!nativeHostInstalled && extensionInstalled) {
      guidance = 'Extension detected, but the Native Messaging host is missing. Click Install Native Host to connect.';
    } else if (extensionDisabled) {
      guidance = 'The Durango Chrome Extension is disabled. Open chrome://extensions and toggle "Durango Code Browser Bridge" on.';
    } else if (!extensionInstalled) {
      guidance = webStoreUrl
        ? 'Native host is ready. Click Add from Chrome Web Store to finish setup in one click.'
        : 'Native host is ready. Open chrome://extensions with Developer mode on, click Open Extension Folder, and drag the revealed folder onto the page (or click Load unpacked).';
    } else {
      guidance = 'Both native host and extension are installed. Open your browser or click Reconnect in the Durango extension popup.';
    }
  }

  return {
    chipLabel,
    chipClass,
    webStoreUrl,
    steps: [nativeHostStep, extensionStep, connectedStep],
    guidance,
  };
};
