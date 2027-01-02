/**
 * Ambient shape of the Electron preload bridge at `window.sourdaw`.
 *
 * Hand-mirrors `SourdawBridge` because the renderer build must not import the
 * Electron layer, so the type crosses as a declaration and must stay mutually
 * assignable with the preload contract in both directions.
 */

type SourdawDialogFilter = {
    readonly name: string;
    readonly extensions: readonly string[];
};

type SourdawOpenDialogOptions = {
    readonly multiple?: boolean;
    readonly directory?: boolean;
    readonly filters?: readonly SourdawDialogFilter[];
    readonly defaultPath?: string;
    readonly title?: string;
};

type SourdawSaveDialogOptions = {
    readonly defaultPath?: string;
    readonly filters?: readonly SourdawDialogFilter[];
    readonly title?: string;
};

type SourdawMessageDialogOptions = {
    readonly title?: string;
    readonly message: string;
    readonly kind?: 'info' | 'warning' | 'error';
};

type SourdawPluginFolderAddResult =
    | { readonly status: 'cancelled' }
    | { readonly status: 'granted'; readonly path: string }
    | { readonly status: 'refused'; readonly reason: string };

type SourdawSafeStartPluginEntry = {
    readonly instanceId: string;
    readonly pluginId: string;
    readonly pluginName: string;
};

type SourdawSafeStartMarker = {
    readonly version: 1;
    readonly startedAtMs: number;
    readonly projectOpen: boolean;
    readonly projectId?: string;
    readonly projectName?: string;
    readonly loadingPlugins: readonly SourdawSafeStartPluginEntry[];
};

type SourdawSafeStartLaunchState = {
    readonly crashMarker: SourdawSafeStartMarker | null;
    readonly requestedByLaunch: boolean;
};

type SourdawSafeStartProjectOpenInput = {
    readonly projectId?: string;
    readonly projectName?: string;
};

type SourdawDiagnosticLogEntry = {
    readonly timestamp: string;
    readonly level: 'warn' | 'error';
    readonly message: string;
};

type SourdawCrashDumpSummary = {
    readonly fileName: string;
    readonly sizeBytes: number;
    readonly modifiedAt: string;
};

type SourdawCrashDumpsInfo = {
    readonly enabled: boolean;
    readonly excludedByDefaultReason: string;
    readonly dumps: readonly SourdawCrashDumpSummary[];
};

type SourdawDiagnosticReportCrashContext = {
    readonly crashedPreviously: boolean;
    readonly startedAt?: string;
    readonly projectOpen?: boolean;
    readonly loadingPlugins: readonly SourdawSafeStartPluginEntry[];
};

type SourdawDiagnosticReportShellSnapshot = {
    readonly collectedAt: string;
    readonly appVersion: string;
    readonly versions: {
        readonly electron: string;
        readonly chrome: string;
        readonly node: string;
        readonly v8: string;
    };
    readonly system: {
        readonly platform: string;
        readonly release: string;
        readonly arch: string;
        readonly cpuModel: string;
        readonly cpuCores: number;
        readonly totalMemoryBytes: number;
        readonly gpuMemoryBudget: { readonly state: 'known'; readonly bytes: number } | { readonly state: 'unknown' };
    };
    readonly crashContext: SourdawDiagnosticReportCrashContext;
    readonly crashDumps: SourdawCrashDumpsInfo;
    readonly recentMainErrors: readonly SourdawDiagnosticLogEntry[];
};

type SourdawDiagnosticReportSaveResult =
    { readonly status: 'cancelled' } | { readonly status: 'saved'; readonly fileName: string };

type SourdawAppUpdateCheckOptions = {
    readonly manual?: boolean;
};

type SourdawAppUpdateNotice = {
    readonly currentVersion: string;
    readonly latestVersion: string;
    readonly releaseUrl: string;
    readonly summaryLines: readonly string[];
    readonly projectFormatNotice?: string;
    readonly publishedAt?: string;
};

type SourdawAppUpdateCheckResult =
    | ({ readonly status: 'update-available' } & SourdawAppUpdateNotice)
    | { readonly status: 'up-to-date'; readonly currentVersion: string }
    | { readonly status: 'throttled' }
    | { readonly status: 'unavailable' };

type SourdawDetachedPanelId = 'mixer' | 'editor' | 'device';

type SourdawNativeMenuAction =
    | 'project:new'
    | 'project:import-project'
    | 'project:import-audio'
    | 'project:import-midi'
    | 'project:open-file'
    | 'project:open-audio-file'
    | 'project:open-midi-file'
    | 'project:open-recent'
    | 'project:open-all'
    | 'project:save'
    | 'project:discard'
    | 'project:export-audio'
    | 'project:export-file'
    | 'edit:undo'
    | 'edit:redo'
    | 'edit:cut'
    | 'edit:copy'
    | 'edit:paste'
    | 'edit:select-all'
    | 'edit:deselect-all'
    | 'view:toggle-sidebar'
    | 'view:toggle-mixer'
    | 'view:toggle-inspector'
    | 'view:toggle-track-list'
    | 'view:toggle-virtual-keyboard'
    | 'view:toggle-automation'
    | 'view:toggle-chat'
    | 'view:preferences'
    | 'view:zoom-fit'
    | 'view:zoom-selection'
    | 'view:zoom-in'
    | 'view:zoom-out'
    | 'help:show-tour'
    | 'help:check-for-updates'
    | 'help:save-diagnostic-report';

type SourdawDesktopBridge = {
    /** The platform the shell runs on (`process.platform`), published synchronously. */
    readonly platform: string;
    /** Renderer display controls backed by Electron's viewport-aware webFrame APIs. */
    display: {
        readonly setZoomFactor: (factor: number) => void;
    };
    /** Invoke a command whose arguments and result are JSON. Arguments are positional. */
    invoke: (command: string, args?: readonly unknown[]) => Promise<unknown>;
    /** Invoke a command whose final argument is a byte payload. Resolves with the command's own result. */
    invokeBinary: (command: string, meta: readonly unknown[], bytes: Uint8Array) => Promise<unknown>;
    /** Invoke a command that answers with bytes. */
    invokeBinaryResponse: (command: string, args?: readonly unknown[]) => Promise<Uint8Array>;
    /** Subscribe to a pushed event. Returns the unsubscribe function, synchronously. */
    listen: (event: string, callback: (payload: unknown) => void) => () => void;
    /** Invoke a command that streams correlated events back while it runs. */
    stream: (command: string, args: readonly unknown[], onEvent: (payload: unknown) => void) => Promise<unknown>;
    dialog: {
        readonly open: (options?: SourdawOpenDialogOptions) => Promise<string | string[] | null>;
        readonly save: (options?: SourdawSaveDialogOptions) => Promise<string | null>;
        readonly message: (options: SourdawMessageDialogOptions) => Promise<void>;
    };
    /** Pick and grant a plugin scan folder in main; no path crosses from the renderer. */
    pluginFolders: {
        readonly add: () => Promise<SourdawPluginFolderAddResult>;
    };
    pluginScan?: {
        readonly cancel: () => Promise<boolean>;
    };
    paths: {
        readonly samplesBase: () => Promise<string>;
        readonly join: (...segments: readonly string[]) => Promise<string>;
    };
    system: {
        readonly totalMemoryBytes: () => Promise<number>;
        readonly gpuMemoryBudgetBytes: () => Promise<
            { readonly state: 'known'; readonly bytes: number } | { readonly state: 'unknown' }
        >;
    };
    voiceDictation: {
        readonly start: (sessionId: string) => Promise<string>;
        readonly stop: (sessionId: string) => Promise<void>;
        readonly cancel: (sessionId: string) => Promise<void>;
        readonly listenTerminal: (sessionId: string, callback: (event: string, payload: unknown) => void) => () => void;
    };
    /** The window chrome's controls: the frameless Linux buttons and the window's own states. */
    windowControls: {
        readonly minimize: () => Promise<void>;
        /** Maximizes or restores; resolves with the resulting maximized state. */
        readonly toggleMaximize: () => Promise<boolean>;
        readonly close: () => Promise<void>;
        readonly isMaximized: () => Promise<boolean>;
        readonly listenMaximized: (callback: (maximized: boolean) => void) => () => void;
        readonly isFullScreen: () => Promise<boolean>;
        /** Subscribe to native full-screen transitions. Returns the unsubscribe function. */
        readonly listenFullScreen: (callback: (fullScreen: boolean) => void) => () => void;
        readonly isHidden: () => Promise<boolean>;
        /** Subscribe to hide/show and minimise/restore transitions. Returns the unsubscribe function. */
        readonly listenHidden: (callback: (hidden: boolean) => void) => () => void;
    };
    nativeMenu: {
        readonly listen: (
            callback: (intent: {
                readonly action: SourdawNativeMenuAction;
                readonly requestId?: number;
                readonly recentKey?: string;
                readonly projectKey?: string;
                readonly revision?: string;
                readonly filePath?: string;
            }) => void
        ) => () => void;
        readonly projectState: (state: {
            readonly title: string;
            readonly dirty: boolean;
            readonly durabilityPending: boolean;
            readonly recording?: boolean;
            readonly projectKey: string;
            readonly revision: string;
            readonly rendererReady?: boolean;
            readonly recentProjects: readonly { readonly key: string; readonly name: string }[];
        }) => Promise<void>;
        readonly saveResult: (result: {
            readonly requestId: number;
            readonly saved: boolean;
            readonly dirty: boolean;
            readonly projectKey: string;
            readonly revision: string;
        }) => Promise<void>;
        readonly listenSessionQuiesce: (callback: (requestId: number) => void) => () => void;
        readonly listenSessionQuiesceCancel: (callback: (requestId: number) => void) => () => void;
        readonly sessionQuiesced: (result: {
            readonly requestId: number;
            readonly outcome: 'success' | 'rejected' | 'terminal';
        }) => Promise<void>;
        readonly sessionQuiesceStarted: (requestId: number) => Promise<boolean>;
    };
    safeStart: {
        readonly getLaunchState: () => Promise<SourdawSafeStartLaunchState>;
        readonly dismiss: () => Promise<void>;
        readonly beginProjectOpen: (input?: SourdawSafeStartProjectOpenInput) => Promise<void>;
        readonly endProjectOpen: () => Promise<void>;
        readonly beginPluginLoad: (input: SourdawSafeStartPluginEntry) => Promise<void>;
        readonly endPluginLoad: (instanceId: string) => Promise<void>;
    };
    diagnosticReport: {
        readonly collect: () => Promise<SourdawDiagnosticReportShellSnapshot>;
        readonly save: (content: string, defaultFileName?: string) => Promise<SourdawDiagnosticReportSaveResult>;
    };
    appUpdate: {
        readonly check: (options?: SourdawAppUpdateCheckOptions) => Promise<SourdawAppUpdateCheckResult>;
        readonly openReleasePage: (url: string) => Promise<boolean>;
    };
    detachedPanels: {
        readonly focus: (panelId: SourdawDetachedPanelId) => Promise<boolean>;
        readonly close: (panelId: SourdawDetachedPanelId) => Promise<boolean>;
        readonly setTitle: (panelId: SourdawDetachedPanelId, title: string) => Promise<boolean>;
    };
};
