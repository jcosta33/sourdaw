/**
 * The channels that are not addon commands (REQ-004, REQ-007).
 *
 * Three native dialogs, two path helpers, the machine's total memory, the frameless window's own controls,
 * and the one command whose backend is a separate process rather than the
 * addon in this one. They share the command router's origin guard, because a
 * save dialog opened by something that is not the app is the same failure as a
 * command invoked by it.
 *
 * `scan_plugins` is registered here rather than in the router, and that is the
 * whole point of it being here: the channel is identical, so the surface the
 * renderer sees is unchanged, while the work happens in a `utilityProcess` that
 * can be killed by a hostile plugin without taking the audio device with it.
 * Wiring it in the router instead would load plugin entry points in the process
 * that owns the session.
 */

import {
    DIALOG_MESSAGE_CHANNEL,
    DIALOG_OPEN_CHANNEL,
    DIALOG_SAVE_CHANNEL,
    PATHS_JOIN_CHANNEL,
    PATHS_SAMPLES_BASE_CHANNEL,
    PLUGIN_FOLDER_ADD_CHANNEL,
    SYSTEM_GPU_MEMORY_BUDGET_CHANNEL,
    SYSTEM_TOTAL_MEMORY_CHANNEL,
    WINDOW_CLOSE_CHANNEL,
    WINDOW_IS_FULL_SCREEN_CHANNEL,
    WINDOW_IS_HIDDEN_CHANNEL,
    WINDOW_IS_MAXIMIZED_CHANNEL,
    WINDOW_MINIMIZE_CHANNEL,
    WINDOW_TOGGLE_MAXIMIZE_CHANNEL,
    WINDOW_ZOOM_FACTOR_CHANNEL,
    NATIVE_MENU_PROJECT_STATE_CHANNEL,
    NATIVE_MENU_SAVE_RESULT_CHANNEL,
    RENDERER_SESSION_QUIESCED_CHANNEL,
    RENDERER_SESSION_QUIESCE_STARTED_CHANNEL,
    type PluginFolderAddResult,
    type GpuMemoryBudget,
    type RendererSessionQuiesceResult,
} from './channels.js';
import { commandChannel, SCAN_PLUGINS } from './commands.js';
import { APP_TITLE } from './protocol.js';
import { asPositionalArguments, withTrustedSender, withTrustedSenderEvent, type IpcMainLike } from './router.js';
import { getWindowButtonPosition } from './windowChrome.js';
import { windowIsHidden, type WindowVisibilityTarget } from './windowVisibility.js';

import type { NativeHost } from './native.js';
import type { ScanSupervisor } from './scan.js';
import type {
    FileFilter,
    MessageBoxOptions,
    OpenDialogOptions,
    OpenDialogReturnValue,
    Point,
    SaveDialogOptions,
    SaveDialogReturnValue,
} from 'electron';

export type TrustGuard = (url: string | undefined) => boolean;

const isStringList = (value: unknown): value is readonly string[] =>
    Array.isArray(value) && value.every((entry: unknown) => typeof entry === 'string');

export type RegisterScanCommandInput = {
    readonly ipcMain: IpcMainLike;
    readonly isTrustedFrameUrl: TrustGuard;
    readonly supervisor: ScanSupervisor;
    readonly acceptsCommand?: (command: string) => boolean;
};

export const registerScanCommand = ({
    ipcMain,
    isTrustedFrameUrl,
    supervisor,
    acceptsCommand,
}: RegisterScanCommandInput): void => {
    ipcMain.handle(
        commandChannel(SCAN_PLUGINS),
        withTrustedSender(SCAN_PLUGINS, isTrustedFrameUrl, async (args) => {
            if (acceptsCommand !== undefined && !acceptsCommand(SCAN_PLUGINS)) {
                throw new Error(`${SCAN_PLUGINS} rejected: the application is shutting down`);
            }
            const [paths, retryQuarantined] = asPositionalArguments(args);
            if (!isStringList(paths)) {
                throw new TypeError(`${SCAN_PLUGINS} expects a list of paths`);
            }
            if (retryQuarantined !== undefined && typeof retryQuarantined !== 'boolean') {
                throw new TypeError(`${SCAN_PLUGINS} expects retry_quarantined to be a boolean`);
            }
            // Omitted rather than sent as `false`/`undefined`: keeps the ordinary
            // scan call's request shape identical to before this flag existed.
            return supervisor.scan(retryQuarantined === true ? { paths, retryQuarantined: true } : { paths });
        })
    );
};

/**
 * The dialog surface, narrowed to the three calls the shell makes.
 *
 * Not `Electron.Dialog`: taking the whole namespace would let a future edit
 * reach a dialog the renderer is not meant to be able to raise, and the option
 * and result types are Electron's own so the real `dialog` satisfies this
 * without an assertion at the call site.
 */
export type NativeDialogs = {
    readonly showOpenDialog: (options: OpenDialogOptions) => Promise<OpenDialogReturnValue>;
    readonly showSaveDialog: (options: SaveDialogOptions) => Promise<SaveDialogReturnValue>;
    readonly showMessageBox: (options: MessageBoxOptions) => Promise<unknown>;
};

export type RegisterDialogChannelsInput = {
    readonly ipcMain: IpcMainLike;
    readonly isTrustedFrameUrl: TrustGuard;
    readonly dialogs: NativeDialogs;
    /**
     * Resolved lazily: the host is built after these channels are registered,
     * and a shell whose addon failed to load never builds one at all.
     */
    readonly native: () => NativeHost | undefined;
};

/**
 * Grant the native file commands access to a path the user just picked
 * (jcosta33/sourdaw#3313).
 *
 * This is the whole of how a path outside Sourdaw's own storage becomes
 * reachable. A directory pick is granted recursively and writably, because
 * that is what choosing an export folder or a sample library means; a save
 * target is granted writable and alone, so answering one save dialog does not
 * open the folder it sits in; an opened file is granted read-only, because
 * being shown a file is not permission to overwrite it.
 *
 * A shell with no addon grants nothing and says nothing: there are no native
 * file commands to reach in that shell either, so the pick is no less usable
 * for it. A grant that fails while the addon *is* present is raised to the
 * caller — returning a path whose first write would be refused is the silent
 * failure this replaces.
 */
const grantPickedPaths = async (
    native: () => NativeHost | undefined,
    paths: readonly string[],
    { mode, recursive }: { readonly mode: 'read' | 'readwrite'; readonly recursive: boolean }
): Promise<void> => {
    const host = native();
    if (host === undefined) {
        return;
    }
    for (const path of paths) {
        await host.grantPath(path, mode, recursive);
    }
};

const asRecord = (value: unknown): Record<string, unknown> =>
    typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};

const optionalString = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);

/**
 * Read the dialog filters out of an options payload.
 *
 * A filter the renderer sent malformed is dropped rather than passed through:
 * an Electron dialog given a filter with no extensions shows the user a picker
 * that matches nothing, which reads as a broken app rather than a bad argument.
 */
const optionalFilters = (value: unknown): FileFilter[] | undefined => {
    if (!Array.isArray(value)) {
        return undefined;
    }
    const filters = value.flatMap((entry): FileFilter[] => {
        const filter = asRecord(entry);
        const name = optionalString(filter.name);
        let extensions: string[];
        if (Array.isArray(filter.extensions)) {
            extensions = filter.extensions.filter((extension): extension is string => typeof extension === 'string');
        } else {
            extensions = [];
        }
        return name !== undefined && extensions.length > 0 ? [{ name, extensions }] : [];
    });
    return filters.length > 0 ? filters : undefined;
};

/** The extension swap the mixdown writer performs, mirrored exactly. */
const SAVE_EXTENSION_PATTERN = /\.[a-z0-9]+$/i;

/**
 * The most formats one save may be granted for.
 *
 * Each grant rewrites and fsyncs the grant file, and the registry drops the
 * whole document once it holds more grants than a person could have picked, so
 * an unbounded filter list is a way to erase every grant the user ever made.
 * No real export offers anything near this many container formats.
 */
const MAX_SAVE_EXTENSIONS = 16;

const distinctSaveExtensions = (filters: readonly FileFilter[] | undefined): string[] => [
    ...new Set(filters?.flatMap((filter) => filter.extensions).filter((extension) => /^[a-z0-9]+$/i.test(extension))),
];

/**
 * Every path this save could be written to, given the formats the dialog
 * offered (jcosta33/sourdaw#3313).
 *
 * A save dialog answers with one filename, but an export that renders several
 * formats at once writes one file per offered extension by swapping the
 * extension of that pick. Granting the pick alone therefore lets the first
 * format through and refuses the rest, which reads as a mixdown that half
 * exported. The siblings are granted individually rather than by widening the
 * pick to its folder: the user chose a name, not a directory.
 *
 * A pick carrying no extension is left as it is, because that is what the
 * writer's own swap does with it.
 */
const saveTargets = (pickedPath: string, extensions: readonly string[]): string[] => [
    ...new Set([
        pickedPath,
        ...extensions.map((extension) => pickedPath.replace(SAVE_EXTENSION_PATTERN, `.${extension}`)),
    ]),
];

const messageKind = (value: unknown): 'info' | 'warning' | 'error' =>
    value === 'warning' || value === 'error' ? value : 'info';

/**
 * The three native dialogs, answering in the shape the call sites already
 * handle.
 *
 * The renderer's dialog call sites are the same files in both shells and they
 * read a cancelled dialog as `null`, never as `{ canceled: true }`. Returning
 * Electron's own shape would make every one of them treat a cancellation as a
 * successful pick of an object — which, for the save dialog, means writing a
 * render to a path that is not a path.
 */
export const registerDialogChannels = ({
    ipcMain,
    isTrustedFrameUrl,
    dialogs,
    native,
}: RegisterDialogChannelsInput): void => {
    ipcMain.handle(
        DIALOG_OPEN_CHANNEL,
        withTrustedSender('dialog.open', isTrustedFrameUrl, async (options) => {
            const request = asRecord(options);
            const multiple = request.multiple === true;
            const directory = request.directory === true;
            const properties: NonNullable<OpenDialogOptions['properties']> = [directory ? 'openDirectory' : 'openFile'];
            if (multiple) {
                properties.push('multiSelections');
            }
            const result = await dialogs.showOpenDialog({
                title: optionalString(request.title),
                defaultPath: optionalString(request.defaultPath),
                filters: optionalFilters(request.filters),
                properties,
            });
            if (result.canceled || result.filePaths.length === 0) {
                return null;
            }
            // Granted before the paths are answered, never after: the renderer
            // may call a file command the moment it has them.
            await grantPickedPaths(native, result.filePaths, {
                mode: directory ? 'readwrite' : 'read',
                recursive: directory,
            });
            return multiple ? result.filePaths : result.filePaths[0];
        })
    );

    ipcMain.handle(
        DIALOG_SAVE_CHANNEL,
        withTrustedSender('dialog.save', isTrustedFrameUrl, async (options) => {
            const request = asRecord(options);
            const filters = optionalFilters(request.filters);
            const extensions = distinctSaveExtensions(filters);
            if (extensions.length > MAX_SAVE_EXTENSIONS) {
                throw new TypeError(`dialog.save expects at most ${MAX_SAVE_EXTENSIONS} distinct filter extensions`);
            }
            const result = await dialogs.showSaveDialog({
                title: optionalString(request.title),
                defaultPath: optionalString(request.defaultPath),
                filters,
            });
            if (result.canceled || result.filePath === '') {
                return null;
            }
            await grantPickedPaths(native, saveTargets(result.filePath, extensions), {
                mode: 'readwrite',
                recursive: false,
            });
            return result.filePath;
        })
    );

    ipcMain.handle(
        DIALOG_MESSAGE_CHANNEL,
        withTrustedSender('dialog.message', isTrustedFrameUrl, async (options) => {
            const request = asRecord(options);
            await dialogs.showMessageBox({
                type: messageKind(request.kind),
                title: optionalString(request.title) ?? APP_TITLE,
                message: optionalString(request.message) ?? '',
            });
            return undefined;
        })
    );
};

/**
 * Ask the main-process native host to grant a picked plugin folder.
 *
 * A refusal is an answer, not an error: the native policy's message is the
 * reason the user reads, so it is returned rather than thrown into the IPC
 * layer, where Electron would wrap it in text the user should not see.
 */
const grantPickedPluginFolder = async (
    native: () => NativeHost | undefined,
    pickedPath: string
): Promise<PluginFolderAddResult> => {
    const host = native();
    if (host === undefined) {
        return { status: 'refused', reason: 'Plugin folders cannot be added because the native host is not loaded.' };
    }
    try {
        return { status: 'granted', path: await host.grantPluginFolder(pickedPath) };
    } catch (error) {
        return { status: 'refused', reason: error instanceof Error ? error.message : String(error) };
    }
};

/**
 * The plugin-folder picker (jcosta33/sourdaw#6574).
 *
 * The handler ignores whatever the renderer sends. The only path it grants is
 * the one its own native dialog returned, so a forged IPC message can at most
 * open a picker the user then has to answer. A channel that accepted a path,
 * or a renderer that sent a `dialog.open` answer back to a grant command,
 * would let any message mint a scan root.
 */
export const registerPluginFolderChannels = ({
    ipcMain,
    isTrustedFrameUrl,
    dialogs,
    native,
}: RegisterDialogChannelsInput): void => {
    ipcMain.handle(
        PLUGIN_FOLDER_ADD_CHANNEL,
        withTrustedSender('pluginFolders.add', isTrustedFrameUrl, async (): Promise<PluginFolderAddResult> => {
            const result = await dialogs.showOpenDialog({
                title: 'Add Plugin Folder',
                properties: ['openDirectory', 'createDirectory'],
            });
            const pickedPath = result.filePaths[0];
            if (result.canceled || pickedPath === undefined) {
                return { status: 'cancelled' };
            }
            return grantPickedPluginFolder(native, pickedPath);
        })
    );
};

export type RegisterSystemChannelsInput = {
    readonly ipcMain: IpcMainLike;
    readonly isTrustedFrameUrl: TrustGuard;
    /** `os.totalmem`. Injected so the specs do not depend on the host machine. */
    readonly totalMemoryBytes: () => number;
    /** The native addon's GPU memory read, answering unknown when no addon is loaded. */
    readonly gpuMemoryBudget: () => GpuMemoryBudget;
};

export const registerSystemChannels = ({
    ipcMain,
    isTrustedFrameUrl,
    totalMemoryBytes,
    gpuMemoryBudget,
}: RegisterSystemChannelsInput): void => {
    ipcMain.handle(
        SYSTEM_TOTAL_MEMORY_CHANNEL,
        withTrustedSender('system.totalMemoryBytes', isTrustedFrameUrl, () => totalMemoryBytes())
    );
    ipcMain.handle(
        SYSTEM_GPU_MEMORY_BUDGET_CHANNEL,
        withTrustedSender('system.gpuMemoryBudgetBytes', isTrustedFrameUrl, () => gpuMemoryBudget())
    );
};

export type RegisterPathChannelsInput = {
    readonly ipcMain: IpcMainLike;
    readonly isTrustedFrameUrl: TrustGuard;
    /** Where bundled sample content is reachable from the renderer. */
    readonly samplesBaseUrl: string;
    /** `node:path`'s `join`. Injected so the specs do not depend on the host OS. */
    readonly join: (...segments: string[]) => string;
};

export const registerPathChannels = ({
    ipcMain,
    isTrustedFrameUrl,
    samplesBaseUrl,
    join,
}: RegisterPathChannelsInput): void => {
    ipcMain.handle(
        PATHS_SAMPLES_BASE_CHANNEL,
        withTrustedSender('paths.samplesBase', isTrustedFrameUrl, () => samplesBaseUrl)
    );

    ipcMain.handle(
        PATHS_JOIN_CHANNEL,
        withTrustedSender('paths.join', isTrustedFrameUrl, (segments) => {
            if (!isStringList(segments)) {
                throw new TypeError('paths.join expects string segments');
            }
            return join(...segments);
        })
    );
};

/**
 * The slice of a `BrowserWindow` the window chrome drives, narrowed the same
 * way as `NativeDialogs`: the renderer may minimize, toggle the maximized
 * state, read that state and the full-screen state, place the native window
 * buttons for its zoom, and close its own window — nothing else.
 */
export type WindowControlTarget = WindowVisibilityTarget & {
    readonly minimize: () => void;
    readonly maximize: () => void;
    readonly unmaximize: () => void;
    readonly isMaximized: () => boolean;
    readonly isFullScreen: () => boolean;
    /** macOS only. */
    readonly setWindowButtonPosition?: (position: Point) => void;
    readonly close: () => void;
};

export type RegisterWindowControlChannelsInput = {
    readonly ipcMain: IpcMainLike;
    readonly isTrustedFrameUrl: TrustGuard;
    /**
     * Resolve the window a sender belongs to, or null when it has none — a
     * renderer that crashed between sending and being handled. Resolved per
     * call rather than captured, so crash-recovery window recreation never
     * leaves these channels pointing at a destroyed window.
     */
    readonly windowForSender: (sender: unknown) => WindowControlTarget | null;
};

/** The interface sizes the page can ask for; a factor outside them is refused. */
const MIN_ZOOM_FACTOR = 0.5;
const MAX_ZOOM_FACTOR = 2;

const isZoomFactor = (value: unknown): value is number =>
    typeof value === 'number' && Number.isFinite(value) && value >= MIN_ZOOM_FACTOR && value <= MAX_ZOOM_FACTOR;

/**
 * The window-control channels backing the frameless Linux chrome, the window's
 * hidden and full-screen states, and the place of the native window buttons.
 *
 * Each one resolves the calling window from the sender, so the controls in one
 * window can never drive another, and a sender with no window is a no-op
 * (reported as not-maximized, not full screen, and hidden) rather than a throw
 * into a dying renderer.
 */
export const registerWindowControlChannels = ({
    ipcMain,
    isTrustedFrameUrl,
    windowForSender,
}: RegisterWindowControlChannelsInput): void => {
    ipcMain.handle(
        WINDOW_MINIMIZE_CHANNEL,
        withTrustedSenderEvent('window.minimize', isTrustedFrameUrl, (event) => {
            windowForSender(event.sender)?.minimize();
        })
    );

    ipcMain.handle(
        WINDOW_TOGGLE_MAXIMIZE_CHANNEL,
        withTrustedSenderEvent('window.toggleMaximize', isTrustedFrameUrl, (event) => {
            const window = windowForSender(event.sender);
            if (window === null) {
                return false;
            }
            if (window.isMaximized()) {
                window.unmaximize();
            } else {
                window.maximize();
            }
            return window.isMaximized();
        })
    );

    ipcMain.handle(
        WINDOW_CLOSE_CHANNEL,
        withTrustedSenderEvent('window.close', isTrustedFrameUrl, (event) => {
            windowForSender(event.sender)?.close();
        })
    );

    ipcMain.handle(
        WINDOW_IS_MAXIMIZED_CHANNEL,
        withTrustedSenderEvent(
            'window.isMaximized',
            isTrustedFrameUrl,
            (event) => windowForSender(event.sender)?.isMaximized() ?? false
        )
    );

    ipcMain.handle(
        WINDOW_IS_HIDDEN_CHANNEL,
        withTrustedSenderEvent('window.isHidden', isTrustedFrameUrl, (event) => {
            const window = windowForSender(event.sender);
            return window === null || windowIsHidden(window);
        })
    );

    ipcMain.handle(
        WINDOW_IS_FULL_SCREEN_CHANNEL,
        withTrustedSenderEvent(
            'window.isFullScreen',
            isTrustedFrameUrl,
            (event) => windowForSender(event.sender)?.isFullScreen() ?? false
        )
    );

    ipcMain.handle(
        WINDOW_ZOOM_FACTOR_CHANNEL,
        withTrustedSenderEvent('window.setZoomFactor', isTrustedFrameUrl, (event, factor) => {
            if (!isZoomFactor(factor)) {
                throw new TypeError(
                    `window.setZoomFactor expects ${String(MIN_ZOOM_FACTOR)} to ${String(MAX_ZOOM_FACTOR)}`
                );
            }
            windowForSender(event.sender)?.setWindowButtonPosition?.(getWindowButtonPosition(factor));
        })
    );
};

export type NativeMenuProjectState = {
    readonly title: string;
    readonly dirty: boolean;
    readonly durabilityPending: boolean;
    readonly projectKey: string;
    readonly revision: string;
    /** A recovering renderer may publish its provisional shell state before Project hydration completes. */
    readonly rendererReady?: boolean;
    readonly recentProjects: readonly { readonly key: string; readonly name: string }[];
};

export type NativeMenuSaveResult = {
    readonly requestId: number;
    readonly saved: boolean;
    readonly dirty: boolean;
    readonly projectKey: string;
    readonly revision: string;
};

export type RegisterNativeMenuChannelsInput = {
    readonly ipcMain: IpcMainLike;
    readonly isTrustedFrameUrl: TrustGuard;
    readonly onProjectState: (state: NativeMenuProjectState, sender: unknown) => void;
    readonly onSaveResult: (result: NativeMenuSaveResult) => void;
    readonly onSessionQuiesced: (result: RendererSessionQuiesceResult, sender: unknown) => void;
    readonly onSessionQuiesceStarted: (requestId: number, sender: unknown) => boolean;
};

const nativeMenuProjectState = (value: unknown): NativeMenuProjectState => {
    const state = asRecord(value);
    if (
        typeof state.title !== 'string' ||
        typeof state.dirty !== 'boolean' ||
        typeof state.durabilityPending !== 'boolean' ||
        typeof state.projectKey !== 'string' ||
        typeof state.revision !== 'string' ||
        !Array.isArray(state.recentProjects)
    ) {
        throw new TypeError('native menu project state is invalid');
    }
    const recentProjects = state.recentProjects.map((entry) => {
        const project = asRecord(entry);
        if (typeof project.key !== 'string' || typeof project.name !== 'string') {
            throw new TypeError('native menu recent project is invalid');
        }
        return { key: project.key, name: project.name };
    });
    const rendererReady = state.rendererReady;
    if (rendererReady !== undefined && typeof rendererReady !== 'boolean') {
        throw new TypeError('native menu renderer readiness is invalid');
    }
    return {
        title: state.title,
        dirty: state.dirty,
        durabilityPending: state.durabilityPending,
        projectKey: state.projectKey,
        revision: state.revision,
        rendererReady,
        recentProjects,
    };
};

const nativeMenuSaveResult = (value: unknown): NativeMenuSaveResult => {
    const result = asRecord(value);
    if (
        typeof result.requestId !== 'number' ||
        !Number.isSafeInteger(result.requestId) ||
        result.requestId < 1 ||
        typeof result.saved !== 'boolean' ||
        typeof result.dirty !== 'boolean' ||
        typeof result.projectKey !== 'string' ||
        typeof result.revision !== 'string'
    ) {
        throw new TypeError('native menu save result is invalid');
    }
    return {
        requestId: result.requestId,
        saved: result.saved,
        dirty: result.dirty,
        projectKey: result.projectKey,
        revision: result.revision,
    };
};

const rendererSessionQuiesced = (value: unknown): RendererSessionQuiesceResult => {
    const result = asRecord(value);
    const keys = Object.keys(result);
    const outcome = result.outcome;
    if (
        keys.length !== 2 ||
        !keys.includes('requestId') ||
        !keys.includes('outcome') ||
        typeof result.requestId !== 'number' ||
        !Number.isSafeInteger(result.requestId) ||
        result.requestId < 1 ||
        (outcome !== 'success' && outcome !== 'rejected' && outcome !== 'terminal')
    ) {
        throw new TypeError('renderer session quiesce result is invalid');
    }
    return { requestId: result.requestId, outcome };
};

const rendererSessionRequestId = (value: unknown): number => {
    const result = asRecord(value);
    if (typeof result.requestId !== 'number' || !Number.isSafeInteger(result.requestId) || result.requestId < 1) {
        throw new TypeError('renderer session quiesce start is invalid');
    }
    return result.requestId;
};

/** The entire renderer-facing native menu surface: validated projections and text editing only. */
export const registerNativeMenuChannels = ({
    ipcMain,
    isTrustedFrameUrl,
    onProjectState,
    onSaveResult,
    onSessionQuiesced,
    onSessionQuiesceStarted,
}: RegisterNativeMenuChannelsInput): void => {
    ipcMain.handle(
        NATIVE_MENU_PROJECT_STATE_CHANNEL,
        withTrustedSenderEvent('nativeMenu.projectState', isTrustedFrameUrl, (event, value) =>
            onProjectState(nativeMenuProjectState(value), event.sender)
        )
    );
    ipcMain.handle(
        RENDERER_SESSION_QUIESCE_STARTED_CHANNEL,
        withTrustedSenderEvent('rendererSession.quiesceStarted', isTrustedFrameUrl, (event, value) =>
            onSessionQuiesceStarted(rendererSessionRequestId(value), event.sender)
        )
    );
    ipcMain.handle(
        RENDERER_SESSION_QUIESCED_CHANNEL,
        withTrustedSenderEvent('rendererSession.quiesced', isTrustedFrameUrl, (event, value) =>
            onSessionQuiesced(rendererSessionQuiesced(value), event.sender)
        )
    );
    ipcMain.handle(
        NATIVE_MENU_SAVE_RESULT_CHANNEL,
        withTrustedSender('nativeMenu.saveResult', isTrustedFrameUrl, (value) =>
            onSaveResult(nativeMenuSaveResult(value))
        )
    );
};
