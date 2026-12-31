const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const { FusesPlugin } = require('@electron-forge/plugin-fuses');
const { FuseV1Options, FuseVersion } = require('@electron/fuses');
const MakerNSIS = require('@felixrieseberg/electron-forge-maker-nsis').default;
const {
  pruneElectronLocales,
  prunePackagedBuild,
  restoreSpawnHelperPermissions,
  shouldCopyNodePtyEntry,
} = require('./scripts/packaging-prune.cjs');
const { claudeRuntimeManifest } = require('./scripts/claude-runtime-manifest.cjs');

const macSigningIdentity = process.env.ORION_MAC_SIGN_IDENTITY
  || 'Developer ID Application: R&R Unicorns, LLC (KV46DBU287)';
const macEntitlements = path.join(__dirname, 'build', 'entitlements.mac.plist');
const macNonCodeResourcePattern = /\.(?:pak|bin|dat|png|jpe?g|gif|icns|ico|ttf|woff2?)$/i;
// @electron/packager wipes `<tmpdir>/electron-packager` at the start of every
// run, so concurrent packaging from another checkout (workspaces, worktrees) would
// delete this build's staged app mid-signing. Stage per checkout instead. It
// must live outside the project: packager copies the project into staging.
const packagerTmpdir = path.join(
  os.tmpdir(),
  'orion-packager',
  crypto.createHash('sha256').update(__dirname).digest('hex').slice(0, 16),
);
// Linux needs a lowercase, space-free executable for /usr/bin and the
// .desktop entry. macOS and Windows keep the "Durango Code" executable.
const linuxExecutableName = 'durango-code';
const linuxLauncherName = 'durango-code-launcher';
const isLinuxBuild = process.platform === 'linux';
const isMacBuild = process.platform === 'darwin';
// SnapShot's capture helper (native/snapshot-helper), compiled by the
// prePackage hook below; src/main/snapshot.js runs it from Resources.
const snapshotHelperBinary = path.join(__dirname, 'native', 'snapshot-helper', 'build', 'durango-snapshot');

module.exports = {
  packagerConfig: {
    // Unpack native/external runtime modules outside app.asar: node-pty ships
    // both a .node addon and a spawn-helper binary, and the bundled
    // durango-code CLI runs in a separate Electron-as-Node process.
    asar: { unpack: '**/node_modules/{node-pty,durango-code,transcribe-cpp,koffi,@koromix,@transcribe-cpp}/**' },
    icon: path.join(__dirname, 'assets', 'icon'),
    tmpdir: packagerTmpdir,
    ...(isLinuxBuild ? { executableName: linuxExecutableName } : {}),
    extraResource: [
      path.join(__dirname, '.vite', 'build', 'asset-library.cjs'),
      path.join(__dirname, 'build', 'generated', 'bundled-skills'),
      path.join(__dirname, 'extensions', 'chrome'),
      // Tells electron-updater to update Linux installs through the .deb.
      ...(isLinuxBuild ? [path.join(__dirname, 'build', 'linux', 'package-type')] : []),
      ...(isMacBuild ? [snapshotHelperBinary] : []),
    ],
    // Customer-facing bundle name. The bundle id, the internal app name
    // ("Orion", pinned in src/main/pin-app-identity.js), the userData path and
    // the "Orion Safe Storage" keychain item must NOT change — installed users
    // depend on them. See docs/durango-rebrand.md.
    name: 'Durango Code',
    appBundleId: 'com.complexia.orion',
    appCategoryType: 'public.app-category.developer-tools',
    extendInfo: {
      CFBundleDisplayName: 'Durango Code',
      NSAppleEventsUsageDescription:
        'Durango Code uses Apple Events so agents can control Mac apps on your behalf.',
      NSMicrophoneUsageDescription:
        'Durango Code uses your microphone for dictation and Companion when you start recording.',
      NSAudioCaptureUsageDescription:
        'Companion can transcribe meeting audio on this Mac when you start listening.',
      NSSpeechRecognitionUsageDescription:
        'Companion uses on-device speech recognition to follow your conversation.',
    },
    // Drop unused Chromium locales from the extracted Electron distribution
    // before ASAR packaging and code signing (~40-45 MB unpacked savings).
    afterExtract: [
      ({ buildPath, platform }) => {
        pruneElectronLocales(buildPath, platform);
      },
    ],
    osxSign: {
      identity: macSigningIdentity,
      hardenedRuntime: true,
      entitlements: macEntitlements,
      ignore: (filePath) => macNonCodeResourcePattern.test(filePath),
    },
  },
  // node-pty's Windows prebuilds are Node-API (any Electron ABI) and ship the
  // ConPTY/winpty binaries; compiling it instead needs MSVC Spectre libraries.
  // Linux has no prebuild and is compiled.
  rebuildConfig: process.platform === 'win32' ? { ignoreModules: ['node-pty'] } : {},
  hooks: {
    // src/main/dev-launcher-watch.js quits the dev app when this process or the
    // `electron-forge` command that started it is stopped.
    preStart: async () => {
      process.env.ORION_DEV_LAUNCHER_PIDS = `${process.pid},${process.ppid}`;
    },
    // The app's own skills plus those from the pinned CLI package.
    generateAssets: async () => {
      const { buildBundledSkills } = await import('./scripts/bundled-skills.mjs');
      buildBundledSkills();
    },
    // A universal (arm64 + x86_64) SnapShot helper for every macOS package;
    // osxSign then signs it with the app's identity and hardened runtime.
    prePackage: async (_forgeConfig, platform) => {
      if (platform !== 'darwin' || !isMacBuild) return;
      const { buildSnapshotHelper } = await import('./scripts/build-snapshot-helper.mjs');
      buildSnapshotHelper();
    },
    postPackage: async (_forgeConfig, { outputPaths, platform }) => {
      if (platform !== 'linux') return;
      const { installLinuxCliLauncher } = await import('./scripts/linux-cli-launcher.mjs');
      for (const outputPath of outputPaths) installLinuxCliLauncher(outputPath);
    },
    // The Vite plugin packages only the `.vite` bundle (everything else is
    // ignored), so runtime externals must be copied into the app manually.
    // node-pty stays external (native module) — copy only the target
    // platform/arch prebuilds (omitting debug `.pdb` symbols) and restore the
    // exec bit on its spawn-helper, which npm strips from prebuilds. Its gyp
    // file resolves node-addon-api while Forge rebuilds the copied module on
    // macOS/Linux, so packageAfterCopy stages it and packageAfterPrune strips
    // it (along with node-pty's build-only files) once rebuild finishes.
    packageAfterCopy: async (_forgeConfig, buildPath, _electronVersion, platform, arch) => {
      const fs = require('node:fs');
      // Keep the speech worker and its native libraries together outside the
      // archive. The model itself is downloaded only on explicit selection.
      const speechPlatform = {
        'darwin-arm64': 'darwin-arm64-metal', 'darwin-x64': 'darwin-x64-cpu',
        'linux-arm64': 'linux-arm64-cpu-vulkan', 'linux-x64': 'linux-x64-cpu-vulkan',
        'win32-x64': 'win32-x64-cpu-vulkan',
      }[platform + '-' + arch];
      if (speechPlatform) {
        const packages = ['transcribe-cpp', 'koffi', '@koromix/koffi-' + platform + '-' + arch, '@transcribe-cpp/' + speechPlatform];
        for (const pkg of packages) {
          fs.cpSync(path.join(__dirname, 'node_modules', pkg), path.join(buildPath, 'node_modules', pkg),
            { recursive: true, dereference: true });
        }
        fs.copyFileSync(path.join(__dirname, 'src', 'dictation-worker.cjs'),
          path.join(buildPath, 'node_modules', 'transcribe-cpp', 'dictation-worker.cjs'));
      }
      // Vite bundles the Agent SDK's JavaScript. Its Claude Code executable
      // (over 300 MB) stays out: the app downloads it only for people without
      // a recent one of their own (src/main/claude-runtime.js).
      fs.writeFileSync(
        path.join(buildPath, 'claude-runtime.json'),
        `${JSON.stringify(claudeRuntimeManifest(__dirname, platform, arch), null, 2)}\n`,
      );
      if (process.platform !== 'win32') {
        const nodeAddonApiSrc = path.join(__dirname, 'node_modules', 'node-addon-api');
        const nodeAddonApiDest = path.join(buildPath, 'node_modules', 'node-addon-api');
        fs.cpSync(nodeAddonApiSrc, nodeAddonApiDest, { recursive: true, dereference: true });
      }
      const src = path.join(__dirname, 'node_modules', 'node-pty');
      const dest = path.join(buildPath, 'node_modules', 'node-pty');
      fs.cpSync(src, dest, {
        recursive: true,
        dereference: true,
        filter: (entryPath) => shouldCopyNodePtyEntry(src, entryPath, platform, arch),
      });
      restoreSpawnHelperPermissions(dest, platform);

      // libheif (WebAssembly HEIC decoder for attachments on Windows/Linux,
      // see src/main/heic.js) is LGPL, so it ships as its own replaceable
      // module rather than inside the main bundle. macOS decodes HEIC natively
      // via /usr/bin/sips, so libheif is omitted on darwin.
      if (platform !== 'darwin') {
        const libheifSource = path.join(__dirname, 'node_modules', 'libheif-js');
        const libheifTarget = path.join(buildPath, 'node_modules', 'libheif-js');
        for (const file of [
          'package.json',
          'LICENSE',
          'libheif-wasm/libheif.js',
          'libheif-wasm/libheif.wasm',
          'libheif-wasm/LICENSE',
        ]) {
          fs.mkdirSync(path.dirname(path.join(libheifTarget, file)), { recursive: true });
          fs.copyFileSync(path.join(libheifSource, file), path.join(libheifTarget, file));
        }
      }

      // The durango-code CLI (dependency-free JavaScript) ships with the app:
      // agents and the app's workspace features run it through the shim in
      // src/main/bundled-cli.js, so installs don't need a global CLI.
      fs.cpSync(
        path.join(__dirname, 'node_modules', 'durango-code'),
        path.join(buildPath, 'node_modules', 'durango-code'),
        { recursive: true, dereference: true },
      );
    },
    // Runs after @electron/rebuild finishes and before @electron/packager packs
    // app.asar: removes node-addon-api headers and node-pty build-only files.
    packageAfterPrune: async (_forgeConfig, buildPath, _electronVersion, platform, arch) => {
      prunePackagedBuild(buildPath, platform, arch);
    },
  },
  makers: [
    // An NSIS installer, because electron-updater (the app's updater on
    // every platform) only installs NSIS updates on Windows. Instantiated
    // directly because the package is dual CJS/ESM with a nested `.default`
    // that Forge v8's ESM `importSearch` does not unwrap.
    new MakerNSIS(
      {
        getAppBuilderConfig: async () => ({
          appId: 'com.complexia.orion',
          productName: 'Durango Code',
          artifactName: 'Durango-Code-Setup-${version}-${arch}.${ext}',
          // electron-builder publishes to GitHub Releases on its own when it
          // runs in CI for a tag; scripts/deploy.mjs uploads to R2 instead.
          publish: null,
          win: { icon: path.join(__dirname, 'assets', 'icon.ico') },
          nsis: {
            // Per-user install under %LOCALAPPDATA%: no UAC prompt, and
            // updates install silently.
            oneClick: true,
            perMachine: false,
            shortcutName: 'Durango Code',
            uninstallDisplayName: 'Durango Code',
          },
        }),
      },
      ['win32'],
    ),
    {
      name: '@electron-forge/maker-dmg',
      platforms: ['darwin'],
      config: {
        background: path.join(__dirname, 'assets', 'dmg-background.png'),
        contents: (opts) => [
          {
            x: 337,
            y: 166,
            type: 'link',
            path: '/Applications',
          },
          {
            x: 142,
            y: 166,
            type: 'file',
            path: opts.appPath,
          },
        ],
        icon: path.join(__dirname, 'assets', 'icon.icns'),
        iconSize: 80,
        title: 'Durango Code Installer',
        format: 'ULFO',
        additionalDMGOptions: {
          window: {
            size: {
              width: 480,
              height: 313,
            },
          },
        },
      },
    },
    {
      name: '@electron-forge/maker-zip',
      platforms: ['darwin'],
    },
    {
      name: '@electron-forge/maker-deb',
      platforms: ['linux'],
      config: {
        options: {
          name: linuxExecutableName,
          bin: linuxLauncherName,
          productName: 'Durango Code',
          genericName: 'Agentic IDE',
          homepage: 'https://durango.sh/code',
          icon: path.join(__dirname, 'assets', 'icon.png'),
          categories: ['Development'],
          // Starts the app by full path: a CLI installed on its own is also
          // called durango-code and may come first on PATH.
          desktopTemplate: path.join(__dirname, 'build', 'linux', 'desktop.ejs'),
          // Desktop sign-in returns through orion://auth/callback.
          mimeType: ['x-scheme-handler/orion'],
        },
      },
    },
  ],
  plugins: [
    {
      name: '@electron-forge/plugin-vite',
      config: {
        // `build` can specify multiple entry builds, which can be Main process, Preload scripts, Worker process, etc.
        // If you are familiar with Vite configuration, it will look really familiar.
        build: [
          {
            entry: 'src/main-boot.js',
            config: 'vite.main.config.mjs',
            target: 'main',
          },
          {
            // `entry` is just an alias for `build.lib.entry` in the corresponding file of `config`.
            entry: 'src/main.js',
            config: 'vite.main.config.mjs',
            target: 'main',
          },
          {
            entry: 'extensions/asset-library/asset-library.mjs',
            config: 'vite.main.config.mjs',
            target: 'main',
          },
          {
            entry: 'src/preload.ts',
            config: 'vite.preload.config.mjs',
            target: 'preload',
          },
          {
            entry: 'src/companion-preload.ts',
            config: 'vite.preload.config.mjs',
            target: 'preload',
          },
        ],
        renderer: [
          {
            name: 'main_window',
            config: 'vite.renderer.config.mjs',
          },
        ],
      },
    },
    // Fuses are used to enable/disable various Electron functionality
    // at package time, before code signing the application
    new FusesPlugin({
      version: FuseVersion.V1,
      // Durango Code's per-run MCP bridge launches the packaged executable with
      // ELECTRON_RUN_AS_NODE=1 to run its bundled, dependency-free stdio shim.
      [FuseV1Options.RunAsNode]: true,
      [FuseV1Options.EnableCookieEncryption]: true,
      [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
      [FuseV1Options.EnableNodeCliInspectArguments]: false,
      [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
      [FuseV1Options.OnlyLoadAppFromAsar]: true,
    }),
  ],
};
