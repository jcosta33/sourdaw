/**
 * Every non-command IPC channel, named once (REQ-004, REQ-006).
 *
 * Preload and main both address these, and a channel name that exists in one
 * file as a literal and in the other as a slightly different literal is a
 * message that is silently never delivered. So they live here, and nothing
 * writes a channel string inline.
 *
 * The `sourdaw:` prefix is not decoration: `ipcRenderer` can reach any channel
 * name, including ones Electron itself uses, so a namespace makes an accidental
 * collision impossible to introduce by picking a plausible word.
 */

import type { NativeMenuIntent } from './applicationMenu.js';
import type { CrashDumpSummary, CrashDumpsInfo } from './crashDumps.js';
import type { DetachedPanelId } from './detachedPanelBounds.js';
import type { DiagnosticLogEntry } from './diagnosticLog.js';
import type {
    SafeStartLaunchState,
    SafeStartMarker,
    SafeStartPluginEntry,
    SafeStartProjectOpenInput,
} from './safeStartMarker.js';

export type {
    CrashDumpSummary,
    CrashDumpsInfo,
    DetachedPanelId,
    DiagnosticLogEntry,
    SafeStartLaunchState,
    SafeStartMarker,
    SafeStartPluginEntry,
    SafeStartProjectOpenInput,
};

/** Main → renderer: one pushed event, as `(name, payload)`. */
export const EVENT_CHANNEL = 'sourdaw:event';

/** Main → renderer: one event of one in-flight command stream, as `(streamId, payload)`. */
export const STREAM_CHANNEL = 'sourdaw:stream';

/** Renderer → main, invoke: the three native dialogs. */
export const DIALOG_OPEN_CHANNEL = 'sourdaw:dialog:open';
export const DIALOG_SAVE_CHANNEL = 'sourdaw:dialog:save';
export const DIALOG_MESSAGE_CHANNEL = 'sourdaw:dialog:message';

/**
 * Renderer → main, invoke: pick a folder and grant it as a plugin scan root.
 *
 * Takes no arguments. The folder is whatever the native picker in main
 * returns, so no renderer message can name the path that gets granted.
 */
export const PLUGIN_FOLDER_ADD_CHANNEL = 'sourdaw:plugin-folders:add';

/** Renderer → main, invoke: cancel an active native plugin scan. */
export const PLUGIN_SCAN_CANCEL_CHANNEL = 'sourdaw:plugin-scan:cancel';

/** Renderer → main, invoke: the two path helpers. */
export const PATHS_SAMPLES_BASE_CHANNEL = 'sourdaw:paths:samples-base';
export const PATHS_JOIN_CHANNEL = 'sourdaw:paths:join';

/** Renderer → main, invoke: the machine's total physical memory, in bytes. */
export const SYSTEM_TOTAL_MEMORY_CHANNEL = 'sourdaw:system:total-memory';

/** Renderer → main, invoke: how much GPU memory a model's weights may occupy, when the OS reports it. */
export const SYSTEM_GPU_MEMORY_BUDGET_CHANNEL = 'sourdaw:system:gpu-memory-budget';

/** The GPU memory budget in bytes: a positive safe integer, or unknown where the OS does not report one. */
export type GpuMemoryBudget = { readonly state: 'known'; readonly bytes: number } | { readonly state: 'unknown' };

/** Preload-only capability channels for local microphone dictation. */
export const VOICE_DICTATION_ARM_CHANNEL = 'sourdaw:voice-dictation:arm';
export const VOICE_DICTATION_DISARM_CHANNEL = 'sourdaw:voice-dictation:disarm';
/** Main → preload only: correlated final transcript/error, never a generic named event. */
export const VOICE_DICTATION_TERMINAL_CHANNEL = 'sourdaw:voice-dictation:terminal';
export const VOICE_DICTATION_START_CHANNEL = 'sourdaw:voice-dictation:start';
export const VOICE_DICTATION_STOP_CHANNEL = 'sourdaw:voice-dictation:stop';
export const VOICE_DICTATION_CANCEL_CHANNEL = 'sourdaw:voice-dictation:cancel';

/** Renderer → main, invoke: the frameless window's own controls (Linux chrome). */
export const WINDOW_MINIMIZE_CHANNEL = 'sourdaw:window:minimize';
export const WINDOW_TOGGLE_MAXIMIZE_CHANNEL = 'sourdaw:window:toggle-maximize';
export const WINDOW_CLOSE_CHANNEL = 'sourdaw:window:close';
export const WINDOW_IS_MAXIMIZED_CHANNEL = 'sourdaw:window:is-maximized';
/** Main → renderer: the window entered or left the maximized state, as a boolean. */
export const WINDOW_MAXIMIZED_CHANGED_CHANNEL = 'sourdaw:window:maximized-changed';
/** Renderer → main, invoke: whether the calling window is in native full screen. */
export const WINDOW_IS_FULL_SCREEN_CHANNEL = 'sourdaw:window:is-full-screen';
/** Main → renderer: the window entered or left native full screen, as a boolean. */
export const WINDOW_FULL_SCREEN_CHANGED_CHANNEL = 'sourdaw:window:full-screen-changed';
/** Renderer → main, invoke: the page's zoom factor, which the native window buttons are placed against. */
export const WINDOW_ZOOM_FACTOR_CHANNEL = 'sourdaw:window:zoom-factor';
/** Renderer → main, invoke: whether the calling window is hidden or minimised. */
export const WINDOW_IS_HIDDEN_CHANNEL = 'sourdaw:window:is-hidden';
/** Main → renderer: the window entered or left the hidden or minimised state, as a boolean. */
export const WINDOW_HIDDEN_CHANGED_CHANNEL = 'sourdaw:window:hidden-changed';

/** Main → renderer native-menu intent, always one validated product action. */
export const NATIVE_MENU_ACTION_CHANNEL = 'sourdaw:native-menu:action';
/** Renderer → main disposable title/dirty projection for the owning BrowserWindow. */
export const NATIVE_MENU_PROJECT_STATE_CHANNEL = 'sourdaw:native-menu:project-state';
/** Renderer → main correlated result of a close-prompt save request. */
export const NATIVE_MENU_SAVE_RESULT_CHANNEL = 'sourdaw:native-menu:save-result';
/** Main → renderer request to quiesce the disposable project session before its window closes. */
export const RENDERER_SESSION_QUIESCE_CHANNEL = 'sourdaw:renderer-session:quiesce';
/** Renderer → main correlated acknowledgement of project-session quiescence. */
export const RENDERER_SESSION_QUIESCED_CHANNEL = 'sourdaw:renderer-session:quiesced';
/** Renderer → main commitment immediately before destructive graph retirement. */
export const RENDERER_SESSION_QUIESCE_STARTED_CHANNEL = 'sourdaw:renderer-session:quiesce-started';
/** Main → renderer cancellation of a started drain that lost close authority. */
export const RENDERER_SESSION_QUIESCE_CANCEL_CHANNEL = 'sourdaw:renderer-session:quiesce-cancel';

/** Renderer → main, invoke: safe-start crash marker and launch state. */
export const SAFE_START_GET_LAUNCH_STATE_CHANNEL = 'sourdaw:safe-start:get-launch-state';
export const SAFE_START_DISMISS_CHANNEL = 'sourdaw:safe-start:dismiss';
export const SAFE_START_BEGIN_PROJECT_OPEN_CHANNEL = 'sourdaw:safe-start:begin-project-open';
export const SAFE_START_END_PROJECT_OPEN_CHANNEL = 'sourdaw:safe-start:end-project-open';
export const SAFE_START_BEGIN_PLUGIN_LOAD_CHANNEL = 'sourdaw:safe-start:begin-plugin-load';
export const SAFE_START_END_PLUGIN_LOAD_CHANNEL = 'sourdaw:safe-start:end-plugin-load';

/** Renderer → main, invoke: diagnostic report snapshot collection and UTF-8 text save. */
export const DIAGNOSTIC_REPORT_COLLECT_CHANNEL = 'sourdaw:diagnostic-report:collect';
export const DIAGNOSTIC_REPORT_SAVE_CHANNEL = 'sourdaw:diagnostic-report:save';

/** Renderer → main, invoke: privacy-respecting release update check and external release-page open. */
export const APP_UPDATE_CHECK_CHANNEL = 'sourdaw:app-update:check';
export const APP_UPDATE_OPEN_RELEASE_CHANNEL = 'sourdaw:app-update:open-release';

/** Renderer → main, invoke: focus, close, or retitle a detached panel child window. */
export const DETACHED_PANEL_FOCUS_CHANNEL = 'sourdaw:detached-panel:focus';
export const DETACHED_PANEL_CLOSE_CHANNEL = 'sourdaw:detached-panel:close';
export const DETACHED_PANEL_SET_TITLE_CHANNEL = 'sourdaw:detached-panel:set-title';

export type AppUpdateCheckOptions = {
    readonly manual?: boolean;
};

export type AppUpdateNotice = {
    readonly currentVersion: string;
    readonly latestVersion: string;
    readonly releaseUrl: string;
    readonly summaryLines: readonly string[];
    readonly projectFormatNotice?: string;
    readonly publishedAt?: string;
};

export type AppUpdateCheckResult =
    | ({ readonly status: 'update-available' } & AppUpdateNotice)
    | { readonly status: 'up-to-date'; readonly currentVersion: string }
    | { readonly status: 'throttled' }
    | { readonly status: 'unavailable' };

export type DiagnosticReportCrashContext = {
    readonly crashedPreviously: boolean;
    readonly startedAt?: string;
    readonly projectOpen?: boolean;
    readonly loadingPlugins: readonly SafeStartPluginEntry[];
};

export type DiagnosticReportShellSnapshot = {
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
        readonly gpuMemoryBudget: GpuMemoryBudget;
    };
    readonly crashContext: DiagnosticReportCrashContext;
    readonly crashDumps: CrashDumpsInfo;
    readonly recentMainErrors: readonly DiagnosticLogEntry[];
};

export type DiagnosticReportSaveResult =
    { readonly status: 'cancelled' } | { readonly status: 'saved'; readonly fileName: string };

/** Exact terminal state of one correlated renderer-session retirement request. */
export type RendererSessionQuiesceOutcome = 'success' | 'rejected' | 'terminal';

export type RendererSessionQuiesceResult = {
    readonly requestId: number;
    readonly outcome: RendererSessionQuiesceOutcome;
};

/** What asking main to pick and grant a plugin folder came to. */
export type PluginFolderAddResult =
    | { readonly status: 'cancelled' }
    | { readonly status: 'granted'; readonly path: string }
    | { readonly status: 'refused'; readonly reason: string };

/** A filter in an open or save dialog. */
export type DialogFilter = {
    readonly name: string;
    readonly extensions: readonly string[];
};

/**
 * Open-dialog options.
 *
 * Field for field what the Tauri dialog plugin's `open` accepted, because the
 * call sites in `src/` predate the shell change and a renamed option is a
 * silently ignored one.
 */
export type OpenDialogOptions = {
    readonly multiple?: boolean;
    readonly directory?: boolean;
    readonly filters?: readonly DialogFilter[];
    readonly defaultPath?: string;
    readonly title?: string;
};

/** Save-dialog options, matching the same plugin surface. */
export type SaveDialogOptions = {
    readonly defaultPath?: string;
    readonly filters?: readonly DialogFilter[];
    readonly title?: string;
};

/** Message-box options. */
export type MessageDialogOptions = {
    readonly title?: string;
    readonly message: string;
    readonly kind?: 'info' | 'warning' | 'error';
};

/**
 * The bridge `contextBridge` publishes at `window.sourdaw`.
 *
 * ## Argument shape
 *
 * `args` is **positional**, in the order the addon method declares its
 * parameters — not a named object as Tauri's `invoke` took. That is the shape
 * that lets the main-process router stay opaque: it forwards the array to the
 * addon and never reads inside it, so no part of the shell has to know, or keep
 * in sync, what any command's parameters are called. Naming stays where the
 * hand-written mirror types already live, in each module's `repositories/`
 * bridge.
 *
 * ## Byte payloads
 *
 * Bytes always travel as the **last** argument, which is true of every
 * byte-taking command in the surface. `invoke` refuses to carry them so that a
 * caller cannot accidentally take the JSON path with a buffer in hand.
 *
 * Which of the other two to use is decided by the *result*, not the arguments:
 *
 * - `invokeBinary` — bytes go out. Its result is whatever the command answers
 *   with, forwarded unread, so a command that takes bytes and answers with
 *   bytes is served by this one path.
 * - `invokeBinaryResponse` — bytes come back, guaranteed as a `Uint8Array`
 *   rather than the JSON number array a wire-shape change would produce.
 *
 * The overlap is deliberate: a command that takes bytes and answers with
 * something the caller reads is served by one call, and a bridge where that
 * shape had to be assembled from two, or where one of them silently dropped the
 * answer, would surface as a missing result rather than as an error.
 */
export type SourdawBridge = {
    /**
     * The platform the shell runs on (`process.platform`), published
     * synchronously so the renderer can gate platform chrome — the frameless
     * Linux window controls — without an async round trip.
     */
    readonly platform: string;
    /** Renderer display controls that must stay inside Electron's viewport model. */
    display: {
        readonly setZoomFactor: (factor: number) => void;
    };
    /** Invoke a command whose arguments and result are JSON. */
    invoke: (command: string, args?: readonly unknown[]) => Promise<unknown>;
    /**
     * Invoke a command whose final argument is a byte payload.
     *
     * Resolves with the command's own result, unread. Use
     * `invokeBinaryResponse` when that result is itself bytes and the caller
     * needs it typed.
     */
    invokeBinary: (command: string, meta: readonly unknown[], bytes: Uint8Array) => Promise<unknown>;
    /** Invoke a command that answers with bytes. Its arguments may include bytes. */
    invokeBinaryResponse: (command: string, args?: readonly unknown[]) => Promise<Uint8Array>;
    /** Subscribe to a pushed event. Returns the unsubscribe function. */
    listen: (event: string, callback: (payload: unknown) => void) => () => void;
    /**
     * Invoke a command that streams correlated events back while it runs.
     *
     * The stream is bounded in main; an overflow rejects this promise rather
     * than dropping events, because a hole in a response body is corruption,
     * not degradation.
     */
    stream: (command: string, args: readonly unknown[], onEvent: (payload: unknown) => void) => Promise<unknown>;
    dialog: {
        readonly open: (options?: OpenDialogOptions) => Promise<string | string[] | null>;
        readonly save: (options?: SaveDialogOptions) => Promise<string | null>;
        readonly message: (options: MessageDialogOptions) => Promise<void>;
    };
    /**
     * Plugin scan folders the user grants. Deliberately outside generic
     * `invoke`: the grant is minted in main from the picker's own answer.
     */
    pluginFolders: {
        readonly add: () => Promise<PluginFolderAddResult>;
    };
    pluginScan?: {
        readonly cancel: () => Promise<boolean>;
    };
    paths: {
        /** Base URL the bundled sample content is reachable at from the renderer. */
        readonly samplesBase: () => Promise<string>;
        /** OS-correct filesystem path join, for paths handed back to native commands. */
        readonly join: (...segments: readonly string[]) => Promise<string>;
    };
    system: {
        /** Total physical memory of this machine, in bytes. Not free memory: it does not change while the app runs. */
        readonly totalMemoryBytes: () => Promise<number>;
        /**
         * What a model's weights may occupy on the GPU: the Metal working-set cap on macOS, the largest
         * discrete adapter's dedicated memory on Windows, unknown elsewhere. It is not the system total.
         */
        readonly gpuMemoryBudgetBytes: () => Promise<GpuMemoryBudget>;
    };
    /** Deliberately outside generic `invoke`: start requires a preload-held activation. */
    voiceDictation: {
        readonly start: (sessionId: string) => Promise<string>;
        readonly stop: (sessionId: string) => Promise<void>;
        readonly cancel: (sessionId: string) => Promise<void>;
        readonly listenTerminal: (sessionId: string, callback: (event: string, payload: unknown) => void) => () => void;
    };
    /**
     * The window chrome's controls: the frameless Linux buttons and the window's
     * own states. Each call resolves the calling window in main, so a recreated
     * window is never driven through a stale reference.
     */
    windowControls: {
        readonly minimize: () => Promise<void>;
        /** Maximizes or restores; resolves with the resulting maximized state. */
        readonly toggleMaximize: () => Promise<boolean>;
        readonly close: () => Promise<void>;
        readonly isMaximized: () => Promise<boolean>;
        /** Subscribe to maximize/restore transitions. Returns the unsubscribe function. */
        readonly listenMaximized: (callback: (maximized: boolean) => void) => () => void;
        readonly isFullScreen: () => Promise<boolean>;
        /** Subscribe to native full-screen transitions. Returns the unsubscribe function. */
        readonly listenFullScreen: (callback: (fullScreen: boolean) => void) => () => void;
        readonly isHidden: () => Promise<boolean>;
        /** Subscribe to hide/show and minimise/restore transitions. Returns the unsubscribe function. */
        readonly listenHidden: (callback: (hidden: boolean) => void) => () => void;
    };
    nativeMenu: {
        readonly listen: (callback: (intent: NativeMenuIntent) => void) => () => void;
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
        readonly sessionQuiesced: (result: RendererSessionQuiesceResult) => Promise<void>;
        readonly sessionQuiesceStarted: (requestId: number) => Promise<boolean>;
    };
    safeStart: {
        readonly getLaunchState: () => Promise<SafeStartLaunchState>;
        readonly dismiss: () => Promise<void>;
        readonly beginProjectOpen: (input?: SafeStartProjectOpenInput) => Promise<void>;
        readonly endProjectOpen: () => Promise<void>;
        readonly beginPluginLoad: (input: SafeStartPluginEntry) => Promise<void>;
        readonly endPluginLoad: (instanceId: string) => Promise<void>;
    };
    diagnosticReport: {
        readonly collect: () => Promise<DiagnosticReportShellSnapshot>;
        readonly save: (content: string, defaultFileName?: string) => Promise<DiagnosticReportSaveResult>;
    };
    appUpdate: {
        readonly check: (options?: AppUpdateCheckOptions) => Promise<AppUpdateCheckResult>;
        readonly openReleasePage: (url: string) => Promise<boolean>;
    };
    detachedPanels: {
        readonly focus: (panelId: DetachedPanelId) => Promise<boolean>;
        readonly close: (panelId: DetachedPanelId) => Promise<boolean>;
        readonly setTitle: (panelId: DetachedPanelId, title: string) => Promise<boolean>;
    };
};
