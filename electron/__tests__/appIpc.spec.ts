/**
 * The channels that are not addon commands (REQ-004, REQ-007).
 *
 * The dialogs are where a shell difference becomes data loss rather than an
 * error: Electron answers a cancelled dialog with an object, and every renderer
 * call site here reads a cancellation as `null`. Handing the object through
 * would make "cancel" mean "save to this object", so the translation is pinned
 * for each of the three.
 */
import { describe, expect, it, vi } from 'vitest';

import {
    registerDialogChannels,
    registerPathChannels,
    registerPluginFolderChannels,
    registerSystemChannels,
    registerScanCommand,
    registerNativeMenuChannels,
    registerWindowControlChannels,
    type NativeDialogs,
    type WindowControlTarget,
} from '../appIpc.js';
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
} from '../channels.js';
import { commandChannel, SCAN_PLUGINS } from '../commands.js';

import type { GpuMemoryBudget } from '../channels.js';
import type { NativeHost } from '../native.js';
import type { IpcMainLike, SenderFrameCarrier } from '../router.js';
import type { ScanSupervisor } from '../scan.js';
import type { MessageBoxOptions, OpenDialogOptions, SaveDialogOptions } from 'electron';

// Keep the production protocol module and title while isolating Electron's
// optional native runtime at the test boundary.
vi.mock('electron', () => ({
    app: { isPackaged: false, getAppPath: () => '/app' },
    net: { fetch: vi.fn() },
    protocol: { handle: vi.fn(), registerSchemesAsPrivileged: vi.fn() },
}));

const APP_FRAME: SenderFrameCarrier = { senderFrame: { url: 'app://sourdaw/index.html' } };
const FOREIGN_FRAME: SenderFrameCarrier = { senderFrame: { url: 'https://evil.example/' } };
const isTrustedFrameUrl = (url: string | undefined): boolean => url === APP_FRAME.senderFrame?.url;

type Handler = (event: SenderFrameCarrier, ...args: readonly unknown[]) => unknown;

const collectingIpc = (): { ipcMain: IpcMainLike; handlers: Map<string, Handler> } => {
    const handlers = new Map<string, Handler>();
    return { ipcMain: { handle: (channel, listener) => handlers.set(channel, listener) }, handlers };
};

const cancelledDialogs = (): NativeDialogs => ({
    showOpenDialog: async (_options: OpenDialogOptions) => ({ canceled: true, filePaths: [] }),
    showSaveDialog: async (_options: SaveDialogOptions) => ({ canceled: true, filePath: '' }),
    showMessageBox: async (_options: MessageBoxOptions) => ({ response: 0 }),
});

/** No addon loaded, which is the shell that has no native file commands either. */
const noNativeHost = (): NativeHost | undefined => undefined;

/**
 * A host that records the grants a dialog mints, standing in for the addon.
 *
 * `grantPath` is the only member the dialogs reach, so the rest of `NativeHost`
 * is deliberately absent rather than stubbed: a dialog that started calling
 * anything else should fail here, not find a fake waiting for it.
 */
const grantRecorder = (
    grantPath: NativeHost['grantPath'] = async () => undefined
): { readonly native: () => NativeHost; readonly grantPath: NativeHost['grantPath'] } => {
    const spy = vi.fn(grantPath);
    return { native: () => ({ grantPath: spy }) as unknown as NativeHost, grantPath: spy };
};

const dialogHandlers = (
    answers: Partial<NativeDialogs> = {},
    native: () => NativeHost | undefined = noNativeHost
): Map<string, Handler> => {
    const { ipcMain, handlers } = collectingIpc();
    registerDialogChannels({ ipcMain, isTrustedFrameUrl, dialogs: { ...cancelledDialogs(), ...answers }, native });
    return handlers;
};

describe('the scan command', () => {
    const scanHandler = (supervisor: ScanSupervisor): Handler | undefined => {
        const { ipcMain, handlers } = collectingIpc();
        registerScanCommand({ ipcMain, isTrustedFrameUrl, supervisor });
        return handlers.get(commandChannel(SCAN_PLUGINS));
    };

    const supervisorSpy = (scan: ScanSupervisor['scan']): ScanSupervisor => ({
        scan,
        cancel: () => false,
        isRunning: () => false,
        dispose: () => undefined,
    });

    it('answers on the same channel the router would have used', () => {
        // The renderer must not learn that this one command lives elsewhere: a
        // different channel here is a `scan_plugins` call with no handler.
        expect(scanHandler(supervisorSpy(async () => []))).toBeDefined();
        expect(commandChannel(SCAN_PLUGINS)).toBe('sourdaw:invoke:scan_plugins');
    });

    it('forwards the roots to the supervisor and returns its result', async () => {
        const scan = vi.fn(async (_request: { readonly paths: readonly string[] }) => [{ id: 'com.example.synth' }]);

        await expect(scanHandler(supervisorSpy(scan))?.(APP_FRAME, [['/CLAP']])).resolves.toEqual([
            { id: 'com.example.synth' },
        ]);
        expect(scan).toHaveBeenCalledWith({ paths: ['/CLAP'] });
    });

    it('forwards an explicit retry flag to the supervisor', async () => {
        const scan = vi.fn(async () => []);

        await scanHandler(supervisorSpy(scan))?.(APP_FRAME, [['/CLAP'], true]);

        expect(scan).toHaveBeenCalledWith({ paths: ['/CLAP'], retryQuarantined: true });
    });

    it('omits the retry flag rather than forwarding it as false, matching the default call shape', async () => {
        const scan = vi.fn(async () => []);

        await scanHandler(supervisorSpy(scan))?.(APP_FRAME, [['/CLAP'], false]);

        expect(scan).toHaveBeenCalledWith({ paths: ['/CLAP'] });
    });

    it('refuses a foreign sender, a malformed root list, and a non-boolean retry flag before forking anything', async () => {
        const scan = vi.fn(async () => []);
        const handler = scanHandler(supervisorSpy(scan));

        // The origin guard throws synchronously, outside the async body;
        // `ipcMain.handle` turns that into a rejection for the renderer.
        expect(() => handler?.(FOREIGN_FRAME, [[]])).toThrow(/not the application/u);
        await expect(handler?.(APP_FRAME, [{ roots: [] }])).rejects.toThrow(/list of paths/u);
        await expect(handler?.(APP_FRAME, [['/a', 7]])).rejects.toThrow(/list of paths/u);
        await expect(handler?.(APP_FRAME, '/a')).rejects.toThrow(/positional array/u);
        await expect(handler?.(APP_FRAME, [['/a'], 'yes'])).rejects.toThrow(/retry_quarantined/u);
        expect(scan).not.toHaveBeenCalled();
    });
});

describe('native menu channels', () => {
    it('accepts only trusted projected state and correlated close replies', async () => {
        const { ipcMain, handlers } = collectingIpc();
        const onProjectState = vi.fn();
        const onSaveResult = vi.fn();
        registerNativeMenuChannels({
            ipcMain,
            isTrustedFrameUrl,
            onProjectState,
            onSaveResult,
            onSessionQuiesced: vi.fn(),
            onSessionQuiesceStarted: vi.fn(() => true),
        });
        const frame = { ...APP_FRAME, sender: 'sender' };

        await handlers.get(NATIVE_MENU_PROJECT_STATE_CHANNEL)?.(frame, {
            title: 'Song',
            dirty: true,
            durabilityPending: false,
            recording: true,
            projectKey: 'project',
            revision: 'revision-1',
            recentProjects: [],
        });
        await handlers.get(NATIVE_MENU_SAVE_RESULT_CHANNEL)?.(frame, {
            requestId: 2,
            saved: true,
            dirty: false,
            projectKey: 'project',
            revision: 'revision-2',
        });

        expect(onProjectState).toHaveBeenCalledWith(
            {
                title: 'Song',
                dirty: true,
                durabilityPending: false,
                recording: true,
                projectKey: 'project',
                revision: 'revision-1',
                recentProjects: [],
            },
            'sender'
        );
        expect(onSaveResult).toHaveBeenCalledWith({
            requestId: 2,
            saved: true,
            dirty: false,
            projectKey: 'project',
            revision: 'revision-2',
        });
    });

    it('rejects projected recent projects that do not match the renderer contract', () => {
        const { ipcMain, handlers } = collectingIpc();
        registerNativeMenuChannels({
            ipcMain,
            isTrustedFrameUrl,
            onProjectState: vi.fn(),
            onSaveResult: vi.fn(),
            onSessionQuiesced: vi.fn(),
            onSessionQuiesceStarted: vi.fn(() => true),
        });
        const projectState = handlers.get(NATIVE_MENU_PROJECT_STATE_CHANNEL);

        expect(() =>
            projectState?.(APP_FRAME, {
                title: 'Song',
                dirty: false,
                durabilityPending: false,
                projectKey: 'project',
                revision: 'revision-1',
                recentProjects: 'not-an-array',
            })
        ).toThrow(/invalid/u);
        expect(() =>
            projectState?.(APP_FRAME, {
                title: 'Song',
                dirty: false,
                durabilityPending: false,
                projectKey: 'project',
                revision: 'revision-1',
                recentProjects: [{ key: 'recent' }],
            })
        ).toThrow(/recent project is invalid/u);
        expect(() => projectState?.(APP_FRAME, { title: 'Song', dirty: false, recentProjects: [] })).toThrow(
            /invalid/u
        );
        expect(() =>
            projectState?.(APP_FRAME, {
                title: 'Song',
                dirty: false,
                durabilityPending: false,
                projectId: 'canonical-id-is-not-close-authority',
                revision: 'revision-1',
                recentProjects: [],
            })
        ).toThrow(/invalid/u);
        expect(() =>
            projectState?.(APP_FRAME, {
                title: 'Song',
                dirty: false,
                durabilityPending: false,
                recording: 'yes',
                projectKey: 'project',
                revision: 'revision-1',
                recentProjects: [],
            })
        ).toThrow(/recording state is invalid/u);
    });

    it.each([
        { requestId: 1.5, projectKey: 'project', revision: 'revision-1' },
        { requestId: 1, revision: 'revision-1' },
        { requestId: 1, projectKey: 'project' },
        { requestId: 1, projectId: 'legacy-id', revision: 'revision-1' },
    ])('rejects an invalid close-save result %# before notifying the coordinator', (partial) => {
        const { ipcMain, handlers } = collectingIpc();
        const onSaveResult = vi.fn();
        registerNativeMenuChannels({
            ipcMain,
            isTrustedFrameUrl,
            onProjectState: vi.fn(),
            onSaveResult,
            onSessionQuiesced: vi.fn(),
            onSessionQuiesceStarted: vi.fn(() => true),
        });

        expect(() =>
            handlers.get(NATIVE_MENU_SAVE_RESULT_CHANNEL)?.(APP_FRAME, {
                saved: true,
                dirty: false,
                ...partial,
            })
        ).toThrow(/invalid/u);
        expect(onSaveResult).not.toHaveBeenCalled();
    });

    it('validates both quiesce acknowledgements before calling their trusted callbacks', async () => {
        const { ipcMain, handlers } = collectingIpc();
        const onSessionQuiesced = vi.fn();
        const onSessionQuiesceStarted = vi.fn(() => true);
        registerNativeMenuChannels({
            ipcMain,
            isTrustedFrameUrl,
            onProjectState: vi.fn(),
            onSaveResult: vi.fn(),
            onSessionQuiesced,
            onSessionQuiesceStarted,
        });
        const frame = { ...APP_FRAME, sender: 'renderer' };

        expect(handlers.get(RENDERER_SESSION_QUIESCE_STARTED_CHANNEL)?.(frame, { requestId: 4 })).toBe(true);
        const quiesced = handlers.get(RENDERER_SESSION_QUIESCED_CHANNEL);
        await quiesced?.(frame, { requestId: 4, outcome: 'success' });
        await quiesced?.(frame, { requestId: 5, outcome: 'rejected' });
        await quiesced?.(frame, { requestId: 6, outcome: 'terminal' });
        expect(onSessionQuiesceStarted).toHaveBeenCalledWith(4, 'renderer');
        expect(onSessionQuiesced).toHaveBeenNthCalledWith(1, { requestId: 4, outcome: 'success' }, 'renderer');
        expect(onSessionQuiesced).toHaveBeenNthCalledWith(2, { requestId: 5, outcome: 'rejected' }, 'renderer');
        expect(onSessionQuiesced).toHaveBeenNthCalledWith(3, { requestId: 6, outcome: 'terminal' }, 'renderer');

        for (const requestId of [0, 1.5, undefined]) {
            expect(() => handlers.get(RENDERER_SESSION_QUIESCE_STARTED_CHANNEL)?.(frame, { requestId })).toThrow(
                /invalid/u
            );
            expect(() =>
                handlers.get(RENDERER_SESSION_QUIESCED_CHANNEL)?.(frame, { requestId, outcome: 'success' })
            ).toThrow(/invalid/u);
        }
        expect(() =>
            handlers.get(RENDERER_SESSION_QUIESCED_CHANNEL)?.(frame, { requestId: 5, outcome: 'yes' })
        ).toThrow(/invalid/u);
        expect(() =>
            handlers.get(RENDERER_SESSION_QUIESCED_CHANNEL)?.(frame, {
                requestId: 5,
                outcome: 'terminal',
                quiesced: true,
            })
        ).toThrow(/invalid/u);
        expect(() => handlers.get(RENDERER_SESSION_QUIESCE_STARTED_CHANNEL)?.(FOREIGN_FRAME, { requestId: 4 })).toThrow(
            /not the application/u
        );
        expect(onSessionQuiesced).toHaveBeenCalledTimes(3);
    });
});

describe('the open dialog', () => {
    it('returns a cancellation as null, never as an Electron result object', async () => {
        await expect(dialogHandlers().get(DIALOG_OPEN_CHANNEL)?.(APP_FRAME, {})).resolves.toBeNull();
    });

    it('returns one path by default and the whole list when multiple was asked for', async () => {
        const handler = dialogHandlers({
            showOpenDialog: async (_options: OpenDialogOptions) => ({
                canceled: false,
                filePaths: ['/a', '/b'],
            }),
        }).get(DIALOG_OPEN_CHANNEL);

        await expect(handler?.(APP_FRAME, {})).resolves.toBe('/a');
        await expect(handler?.(APP_FRAME, { multiple: true })).resolves.toEqual(['/a', '/b']);
    });

    it('reads an empty pick as a cancellation', async () => {
        // Electron can report `canceled: false` with no paths; `filePaths[0]`
        // would then be `undefined` presented to the caller as a chosen file.
        const handler = dialogHandlers({
            showOpenDialog: async (_options: OpenDialogOptions) => ({ canceled: false, filePaths: [] }),
        }).get(DIALOG_OPEN_CHANNEL);

        await expect(handler?.(APP_FRAME, {})).resolves.toBeNull();
    });

    it('asks for a directory only when the caller asked for one', async () => {
        const showOpenDialog = vi.fn(async (_options: OpenDialogOptions) => ({
            canceled: true,
            filePaths: [],
        }));
        const handler = dialogHandlers({ showOpenDialog }).get(DIALOG_OPEN_CHANNEL);

        await handler?.(APP_FRAME, {});
        await handler?.(APP_FRAME, { directory: true, multiple: true });

        expect(showOpenDialog.mock.calls.map(([options]) => options.properties)).toEqual([
            ['openFile'],
            ['openDirectory', 'multiSelections'],
        ]);
    });

    it('passes the filters through and drops the ones that would match nothing', async () => {
        // A filter with no extensions produces a picker that matches no file,
        // which the user reads as a broken app rather than a bad argument.
        const showOpenDialog = vi.fn(async (_options: OpenDialogOptions) => ({
            canceled: true,
            filePaths: [],
        }));
        const handler = dialogHandlers({ showOpenDialog }).get(DIALOG_OPEN_CHANNEL);

        await handler?.(APP_FRAME, {
            title: 'Import audio',
            defaultPath: '/tmp',
            filters: [
                { name: 'Audio', extensions: ['wav', 'aiff'] },
                { name: 'Broken', extensions: [] },
                { extensions: ['mp3'] },
                'nonsense',
            ],
        });

        expect(showOpenDialog).toHaveBeenCalledWith(
            expect.objectContaining({
                title: 'Import audio',
                defaultPath: '/tmp',
                filters: [{ name: 'Audio', extensions: ['wav', 'aiff'] }],
            })
        );
    });

    it('leaves the filters unset when the caller sent none', async () => {
        const showOpenDialog = vi.fn(async (_options: OpenDialogOptions) => ({
            canceled: true,
            filePaths: [],
        }));
        const handler = dialogHandlers({ showOpenDialog }).get(DIALOG_OPEN_CHANNEL);

        await handler?.(APP_FRAME, {});

        expect(showOpenDialog.mock.calls[0]?.[0].filters).toBeUndefined();
    });
});

describe('the save dialog', () => {
    it('returns the chosen path', async () => {
        const handler = dialogHandlers({
            showSaveDialog: async (_options: SaveDialogOptions) => ({
                canceled: false,
                filePath: '/tmp/mix.wav',
            }),
        }).get(DIALOG_SAVE_CHANNEL);

        await expect(handler?.(APP_FRAME, {})).resolves.toBe('/tmp/mix.wav');
    });

    it('returns null for a cancellation and for an empty path', async () => {
        // The consequence of getting this wrong is a render written to a path
        // that is not a path, after the user pressed Cancel.
        const empty = dialogHandlers({
            showSaveDialog: async (_options: SaveDialogOptions) => ({ canceled: false, filePath: '' }),
        }).get(DIALOG_SAVE_CHANNEL);

        await expect(dialogHandlers().get(DIALOG_SAVE_CHANNEL)?.(APP_FRAME, {})).resolves.toBeNull();
        await expect(empty?.(APP_FRAME, {})).resolves.toBeNull();
    });
});

/**
 * The grants a dialog mints (jcosta33/sourdaw#3313).
 *
 * The native file commands reach the user's own folders only through these, so
 * what each dialog grants is the access model itself: too little and a save the
 * user just asked for is refused, too much and answering one dialog reopens the
 * blanket directory access this replaced.
 */
describe('the grants a dialog mints', () => {
    const pickedDirectories = (filePaths: readonly string[]): Partial<NativeDialogs> => ({
        showOpenDialog: async (_options: OpenDialogOptions) => ({ canceled: false, filePaths: [...filePaths] }),
    });

    it('grants a picked directory recursively and writably, one grant per path', async () => {
        const { native, grantPath } = grantRecorder();
        const handler = dialogHandlers(pickedDirectories(['/samples/kit', '/samples/vox']), native).get(
            DIALOG_OPEN_CHANNEL
        );

        await handler?.(APP_FRAME, { directory: true, multiple: true });

        expect(vi.mocked(grantPath).mock.calls).toEqual([
            ['/samples/kit', 'readwrite', true],
            ['/samples/vox', 'readwrite', true],
        ]);
    });

    it('grants an opened file read-only and only that file', async () => {
        // Being shown a file is not permission to overwrite it, and the folder
        // it sits in was never picked at all.
        const { native, grantPath } = grantRecorder();
        const handler = dialogHandlers(pickedDirectories(['/music/take-1.wav']), native).get(DIALOG_OPEN_CHANNEL);

        await handler?.(APP_FRAME, {});

        expect(vi.mocked(grantPath).mock.calls).toEqual([['/music/take-1.wav', 'read', false]]);
    });

    it('grants a save target writably and alone', async () => {
        const { native, grantPath } = grantRecorder();
        const handler = dialogHandlers(
            {
                showSaveDialog: async (_options: SaveDialogOptions) => ({
                    canceled: false,
                    filePath: '/music/mix.wav',
                }),
            },
            native
        ).get(DIALOG_SAVE_CHANNEL);

        await expect(handler?.(APP_FRAME, {})).resolves.toBe('/music/mix.wav');
        expect(vi.mocked(grantPath).mock.calls).toEqual([['/music/mix.wav', 'readwrite', false]]);
    });

    const savePicking = (filePath: string): Partial<NativeDialogs> => ({
        showSaveDialog: async (_options: SaveDialogOptions) => ({ canceled: false, filePath }),
    });

    it('grants every extension the save dialog offered, not only the one the user picked', async () => {
        // A mixdown rendered as WAV and MP3 writes both by swapping the
        // extension of the one path this dialog answers with, so a grant on
        // the pick alone exports the first format and refuses the second.
        const { native, grantPath } = grantRecorder();
        const handler = dialogHandlers(savePicking('/music/Mix.wav'), native).get(DIALOG_SAVE_CHANNEL);

        await expect(handler?.(APP_FRAME, { filters: [{ name: 'Audio', extensions: ['wav', 'mp3'] }] })).resolves.toBe(
            '/music/Mix.wav'
        );
        expect(vi.mocked(grantPath).mock.calls).toEqual([
            ['/music/Mix.wav', 'readwrite', false],
            ['/music/Mix.mp3', 'readwrite', false],
        ]);
    });

    it('grants one path when the only offered extension is the one the user picked', async () => {
        // The sibling of a single-format save is the pick itself; granting it
        // twice would be a second answer to a question asked once.
        const { native, grantPath } = grantRecorder();
        const handler = dialogHandlers(savePicking('/music/Mix.wav'), native).get(DIALOG_SAVE_CHANNEL);

        await handler?.(APP_FRAME, { filters: [{ name: 'WAV', extensions: ['wav'] }] });

        expect(vi.mocked(grantPath).mock.calls).toEqual([['/music/Mix.wav', 'readwrite', false]]);
    });

    it('refuses a filter list long enough to erase the grant file, before showing a dialog', async () => {
        // Each grant rewrites the whole grant document, and the registry drops
        // a document holding more grants than a person could have picked — so
        // an unbounded filter list is a way to revoke every grant the user
        // ever made.
        const { native, grantPath } = grantRecorder();
        const showSaveDialog = vi.fn(async (_options: SaveDialogOptions) => ({
            canceled: false,
            filePath: '/music/Mix.wav',
        }));
        const handler = dialogHandlers({ showSaveDialog }, native).get(DIALOG_SAVE_CHANNEL);
        const extensions = Array.from({ length: 17 }, (_value, index) => `fmt${index}`);

        await expect(handler?.(APP_FRAME, { filters: [{ name: 'Audio', extensions }] })).rejects.toThrow(
            /at most 16 distinct filter extensions/u
        );
        expect(showSaveDialog).not.toHaveBeenCalled();
        expect(grantPath).not.toHaveBeenCalled();

        await expect(
            handler?.(APP_FRAME, { filters: [{ name: 'Audio', extensions: extensions.slice(0, 16) }] })
        ).resolves.toBe('/music/Mix.wav');
    });

    it('refuses a save pick rather than answering with a path the grant failed for', async () => {
        // The mirror of the open handler's refusal: a save path whose grant
        // never landed is a render that fails at its first write.
        const { native } = grantRecorder(async () => {
            throw new Error('the grant file is read-only');
        });
        const handler = dialogHandlers(savePicking('/music/Mix.wav'), native).get(DIALOG_SAVE_CHANNEL);

        await expect(handler?.(APP_FRAME, {})).rejects.toThrow(/read-only/u);
    });

    it('grants nothing when the user cancelled or picked nothing', async () => {
        const { native, grantPath } = grantRecorder();
        const handlers = dialogHandlers(pickedDirectories([]), native);

        await handlers.get(DIALOG_OPEN_CHANNEL)?.(APP_FRAME, { directory: true });
        await handlers.get(DIALOG_SAVE_CHANNEL)?.(APP_FRAME, {});

        expect(grantPath).not.toHaveBeenCalled();
    });

    it('refuses the pick rather than answering with a path the grant failed for', async () => {
        // Answering anyway hands the renderer a path whose first write is
        // refused, with nothing to attribute the refusal to.
        const { native } = grantRecorder(async () => {
            throw new Error('the grant file is read-only');
        });
        const handler = dialogHandlers(pickedDirectories(['/samples/kit']), native).get(DIALOG_OPEN_CHANNEL);

        await expect(handler?.(APP_FRAME, { directory: true })).rejects.toThrow(/read-only/u);
    });

    it('still answers when no addon is loaded, because that shell has no file commands either', async () => {
        const handler = dialogHandlers(pickedDirectories(['/samples/kit'])).get(DIALOG_OPEN_CHANNEL);

        await expect(handler?.(APP_FRAME, { directory: true })).resolves.toBe('/samples/kit');
    });
});

describe('the plugin folder picker', () => {
    const folderHandler = (
        showOpenDialog: NativeDialogs['showOpenDialog'],
        native: () => NativeHost | undefined
    ): Handler | undefined => {
        const { ipcMain, handlers } = collectingIpc();
        registerPluginFolderChannels({
            ipcMain,
            isTrustedFrameUrl,
            dialogs: { ...cancelledDialogs(), showOpenDialog },
            native,
        });
        return handlers.get(PLUGIN_FOLDER_ADD_CHANNEL);
    };

    const folderGrantRecorder = (
        grantPluginFolder: NativeHost['grantPluginFolder'] = async (path) => path
    ): { readonly native: () => NativeHost; readonly grantPluginFolder: NativeHost['grantPluginFolder'] } => {
        const spy = vi.fn(grantPluginFolder);
        return { native: () => ({ grantPluginFolder: spy }) as unknown as NativeHost, grantPluginFolder: spy };
    };

    const picking = (filePaths: readonly string[]) =>
        vi.fn(async (_options: OpenDialogOptions) => ({ canceled: false, filePaths: [...filePaths] }));

    it('opens a single directory picker and grants exactly the folder it returned', async () => {
        const showOpenDialog = picking(['/Users/me/Plugins']);
        const { native, grantPluginFolder } = folderGrantRecorder(async () => '/Users/me/Plugins');

        await expect(folderHandler(showOpenDialog, native)?.(APP_FRAME)).resolves.toEqual({
            status: 'granted',
            path: '/Users/me/Plugins',
        });
        expect(showOpenDialog).toHaveBeenCalledWith({
            title: 'Add Plugin Folder',
            properties: ['openDirectory', 'createDirectory'],
        });
        expect(vi.mocked(grantPluginFolder).mock.calls).toEqual([['/Users/me/Plugins']]);
    });

    it('grants the picked folder, never a path the renderer sent', async () => {
        // A forged message carrying a path must not reach the grant: the only
        // path granted is the one the native dialog answered with.
        const { native, grantPluginFolder } = folderGrantRecorder();

        await folderHandler(picking(['/Users/me/Plugins']), native)?.(APP_FRAME, '/etc', { path: '/etc' });

        expect(vi.mocked(grantPluginFolder).mock.calls).toEqual([['/Users/me/Plugins']]);
    });

    it('grants nothing when the picker is cancelled, whatever the renderer sent', async () => {
        const { native, grantPluginFolder } = folderGrantRecorder();
        const handler = folderHandler(
            async (_options: OpenDialogOptions) => ({ canceled: true, filePaths: ['/Users/me/Plugins'] }),
            native
        );

        await expect(handler?.(APP_FRAME, '/etc')).resolves.toEqual({ status: 'cancelled' });
        await expect(folderHandler(picking([]), native)?.(APP_FRAME, '/etc')).resolves.toEqual({
            status: 'cancelled',
        });
        expect(grantPluginFolder).not.toHaveBeenCalled();
    });

    it('answers a native refusal with its reason rather than throwing', async () => {
        const { native } = folderGrantRecorder(async () => {
            throw new Error('/Volumes/USB is a symlinked folder and cannot be scanned');
        });

        await expect(folderHandler(picking(['/Volumes/USB']), native)?.(APP_FRAME)).resolves.toEqual({
            status: 'refused',
            reason: '/Volumes/USB is a symlinked folder and cannot be scanned',
        });
    });

    it('refuses with a clear reason when no addon is loaded', async () => {
        await expect(folderHandler(picking(['/Users/me/Plugins']), noNativeHost)?.(APP_FRAME)).resolves.toEqual({
            status: 'refused',
            reason: 'Plugin folders cannot be added because the native host is not loaded.',
        });
    });

    it('refuses a foreign sender before raising a picker or granting anything', () => {
        const showOpenDialog = picking(['/Users/me/Plugins']);
        const { native, grantPluginFolder } = folderGrantRecorder();

        expect(() => folderHandler(showOpenDialog, native)?.(FOREIGN_FRAME)).toThrow(/not the application/u);
        expect(showOpenDialog).not.toHaveBeenCalled();
        expect(grantPluginFolder).not.toHaveBeenCalled();
    });
});

describe('the message box', () => {
    it('resolves to nothing rather than to a button index', async () => {
        await expect(
            dialogHandlers().get(DIALOG_MESSAGE_CHANNEL)?.(APP_FRAME, { message: 'Rendered' })
        ).resolves.toBeUndefined();
    });

    it('maps the kinds it knows and falls back to info', async () => {
        const showMessageBox = vi.fn(async (_options: MessageBoxOptions) => ({ response: 0 }));
        const handler = dialogHandlers({ showMessageBox }).get(DIALOG_MESSAGE_CHANNEL);

        await handler?.(APP_FRAME, { message: 'a', kind: 'error' });
        await handler?.(APP_FRAME, { message: 'b', kind: 'catastrophe' });
        await handler?.(APP_FRAME, { message: 'c', title: 'Export' });

        expect(showMessageBox.mock.calls.map(([options]) => options)).toEqual([
            { type: 'error', title: 'Sourdaw', message: 'a' },
            { type: 'info', title: 'Sourdaw', message: 'b' },
            { type: 'info', title: 'Export', message: 'c' },
        ]);
    });
});

describe('the path helpers', () => {
    const pathHandlers = (): Map<string, Handler> => {
        const { ipcMain, handlers } = collectingIpc();
        registerPathChannels({
            ipcMain,
            isTrustedFrameUrl,
            samplesBaseUrl: 'app://sourdaw/samples',
            join: (...segments) => segments.join('/'),
        });
        return handlers;
    };

    it('answers with the samples base and joins segments in main', () => {
        const handlers = pathHandlers();

        expect(handlers.get(PATHS_SAMPLES_BASE_CHANNEL)?.(APP_FRAME)).toBe('app://sourdaw/samples');
        expect(handlers.get(PATHS_JOIN_CHANNEL)?.(APP_FRAME, ['/base', 'kick.wav'])).toBe('/base/kick.wav');
    });

    it('refuses segments that are not strings', () => {
        const handlers = pathHandlers();

        expect(() => handlers.get(PATHS_JOIN_CHANNEL)?.(APP_FRAME, ['/base', 7])).toThrow(/string segments/u);
        expect(() => handlers.get(PATHS_JOIN_CHANNEL)?.(APP_FRAME, '/base')).toThrow(/string segments/u);
    });
});

describe('the system channel', () => {
    const systemHandlers = (
        totalMemoryBytes: () => number,
        gpuMemoryBudget: () => GpuMemoryBudget = () => ({ state: 'unknown' })
    ): Map<string, Handler> => {
        const { ipcMain, handlers } = collectingIpc();
        registerSystemChannels({ ipcMain, isTrustedFrameUrl, totalMemoryBytes, gpuMemoryBudget });
        return handlers;
    };

    it('answers a trusted frame with the machine total memory from the injected reading', () => {
        const handlers = systemHandlers(() => 17_179_869_184);

        expect(handlers.get(SYSTEM_TOTAL_MEMORY_CHANNEL)?.(APP_FRAME)).toBe(17_179_869_184);
    });

    it('refuses a foreign frame without reading the memory', () => {
        const totalMemoryBytes = vi.fn(() => 17_179_869_184);
        const handlers = systemHandlers(totalMemoryBytes);

        expect(() => handlers.get(SYSTEM_TOTAL_MEMORY_CHANNEL)?.(FOREIGN_FRAME)).toThrow(/not the application/u);
        expect(totalMemoryBytes).not.toHaveBeenCalled();
    });

    it('answers a trusted frame with the injected GPU memory budget', () => {
        const budget: GpuMemoryBudget = { state: 'known', bytes: 12_713_115_648 };
        const handlers = systemHandlers(
            () => 1,
            () => budget
        );

        expect(handlers.get(SYSTEM_GPU_MEMORY_BUDGET_CHANNEL)?.(APP_FRAME)).toEqual(budget);
    });

    it('refuses a foreign frame without reading the GPU memory budget', () => {
        const gpuMemoryBudget = vi.fn((): GpuMemoryBudget => ({ state: 'unknown' }));
        const handlers = systemHandlers(() => 1, gpuMemoryBudget);

        expect(() => handlers.get(SYSTEM_GPU_MEMORY_BUDGET_CHANNEL)?.(FOREIGN_FRAME)).toThrow(/not the application/u);
        expect(gpuMemoryBudget).not.toHaveBeenCalled();
    });
});

describe('the origin guard on every non-command channel', () => {
    it('refuses a foreign frame on each one', () => {
        const { ipcMain, handlers } = collectingIpc();
        registerDialogChannels({ ipcMain, isTrustedFrameUrl, dialogs: cancelledDialogs(), native: noNativeHost });
        registerPluginFolderChannels({
            ipcMain,
            isTrustedFrameUrl,
            dialogs: cancelledDialogs(),
            native: noNativeHost,
        });
        registerPathChannels({
            ipcMain,
            isTrustedFrameUrl,
            samplesBaseUrl: 'app://sourdaw/samples',
            join: (...segments) => segments.join('/'),
        });
        registerSystemChannels({
            ipcMain,
            isTrustedFrameUrl,
            totalMemoryBytes: () => 1,
            gpuMemoryBudget: () => ({ state: 'unknown' }),
        });

        expect([...handlers.keys()].sort()).toEqual(
            [
                DIALOG_MESSAGE_CHANNEL,
                DIALOG_OPEN_CHANNEL,
                DIALOG_SAVE_CHANNEL,
                PATHS_JOIN_CHANNEL,
                PATHS_SAMPLES_BASE_CHANNEL,
                PLUGIN_FOLDER_ADD_CHANNEL,
                SYSTEM_GPU_MEMORY_BUDGET_CHANNEL,
                SYSTEM_TOTAL_MEMORY_CHANNEL,
            ].sort()
        );
        for (const handler of handlers.values()) {
            expect(() => handler(FOREIGN_FRAME, {})).toThrow(/not the application/u);
        }
    });
});

describe('the window controls', () => {
    const fakeWindow = (
        initiallyMaximized = false,
        initiallyMinimized = false,
        initiallyVisible = true,
        initiallyFullScreen = false
    ): WindowControlTarget => {
        // Synchronously stateful — a simplification, not the real contract:
        // real window managers apply maximize asynchronously, so isMaximized
        // right after maximize() is not guaranteed. The authoritative state
        // sync is the maximized-changed event; this fake only needs the toggle
        // handler's read-back to be observable.
        let maximized = initiallyMaximized;
        return {
            minimize: vi.fn(),
            maximize: vi.fn(() => {
                maximized = true;
            }),
            unmaximize: vi.fn(() => {
                maximized = false;
            }),
            isMaximized: vi.fn(() => maximized),
            isMinimized: vi.fn(() => initiallyMinimized),
            isVisible: vi.fn(() => initiallyVisible),
            isFullScreen: vi.fn(() => initiallyFullScreen),
            setWindowButtonPosition: vi.fn(),
            close: vi.fn(),
        };
    };

    const windowControlHandlers = (
        windowForSender: (sender: unknown) => WindowControlTarget | null
    ): Map<string, Handler> => {
        const { ipcMain, handlers } = collectingIpc();
        registerWindowControlChannels({ ipcMain, isTrustedFrameUrl, windowForSender });
        return handlers;
    };

    it('resolves the calling window from the sender, never a captured one', async () => {
        // Crash recovery replaces the window; a captured reference would keep
        // driving the destroyed one, so the resolver runs on every call.
        const window = fakeWindow();
        const windowForSender = vi.fn((_sender: unknown) => window);
        const handlers = windowControlHandlers(windowForSender);
        const frame = { ...APP_FRAME, sender: 'web-contents' };

        await handlers.get(WINDOW_MINIMIZE_CHANNEL)?.(frame);

        expect(windowForSender).toHaveBeenCalledWith('web-contents');
        expect(window.minimize).toHaveBeenCalledTimes(1);
    });

    it('refuses a foreign frame on all seven channels before touching a window', () => {
        const windowForSender = vi.fn((_sender: unknown) => fakeWindow());
        const handlers = windowControlHandlers(windowForSender);

        expect([...handlers.keys()].sort()).toEqual(
            [
                WINDOW_CLOSE_CHANNEL,
                WINDOW_IS_FULL_SCREEN_CHANNEL,
                WINDOW_IS_HIDDEN_CHANNEL,
                WINDOW_IS_MAXIMIZED_CHANNEL,
                WINDOW_MINIMIZE_CHANNEL,
                WINDOW_TOGGLE_MAXIMIZE_CHANNEL,
                WINDOW_ZOOM_FACTOR_CHANNEL,
            ].sort()
        );
        for (const handler of handlers.values()) {
            expect(() => handler(FOREIGN_FRAME)).toThrow(/not the application/u);
        }
        expect(windowForSender).not.toHaveBeenCalled();
    });

    it('closes the calling window', async () => {
        const window = fakeWindow();
        const handlers = windowControlHandlers(() => window);

        await handlers.get(WINDOW_CLOSE_CHANNEL)?.(APP_FRAME);

        expect(window.close).toHaveBeenCalledTimes(1);
    });

    it('toggles to the opposite state and answers with the resulting one', () => {
        const restored = fakeWindow(true);
        const maximized = fakeWindow(false);
        const handlers = windowControlHandlers(() => restored);

        // The handlers are synchronous; `ipcMain.handle` lifts the return into
        // the invoke promise at the Electron boundary.
        expect(handlers.get(WINDOW_TOGGLE_MAXIMIZE_CHANNEL)?.(APP_FRAME)).toBe(false);
        expect(restored.unmaximize).toHaveBeenCalledTimes(1);
        expect(restored.maximize).not.toHaveBeenCalled();

        const other = windowControlHandlers(() => maximized);
        expect(other.get(WINDOW_TOGGLE_MAXIMIZE_CHANNEL)?.(APP_FRAME)).toBe(true);
        expect(maximized.maximize).toHaveBeenCalledTimes(1);
        expect(maximized.unmaximize).not.toHaveBeenCalled();
    });

    it('answers is-maximized with the resolved window state', () => {
        expect(windowControlHandlers(() => fakeWindow(true)).get(WINDOW_IS_MAXIMIZED_CHANNEL)?.(APP_FRAME)).toBe(true);
        expect(windowControlHandlers(() => fakeWindow(false)).get(WINDOW_IS_MAXIMIZED_CHANNEL)?.(APP_FRAME)).toBe(
            false
        );
    });

    it('answers is-hidden with the window state the display gate reads', () => {
        expect(windowControlHandlers(() => fakeWindow(false)).get(WINDOW_IS_HIDDEN_CHANNEL)?.(APP_FRAME)).toBe(false);
        expect(
            windowControlHandlers(() => fakeWindow(false, true, true)).get(WINDOW_IS_HIDDEN_CHANNEL)?.(APP_FRAME)
        ).toBe(true);
        expect(
            windowControlHandlers(() => fakeWindow(false, false, false)).get(WINDOW_IS_HIDDEN_CHANNEL)?.(APP_FRAME)
        ).toBe(true);
    });

    it('answers is-full-screen with the resolved window state', () => {
        const fullScreen = windowControlHandlers(() => fakeWindow(false, false, true, true));
        const windowed = windowControlHandlers(() => fakeWindow());

        expect(fullScreen.get(WINDOW_IS_FULL_SCREEN_CHANNEL)?.(APP_FRAME)).toBe(true);
        expect(windowed.get(WINDOW_IS_FULL_SCREEN_CHANNEL)?.(APP_FRAME)).toBe(false);
    });

    it.each([
        [0.5, 6],
        [1, 18],
        [2, 43],
    ])('places the window buttons for zoom factor %s', (factor, y) => {
        const window = fakeWindow();

        windowControlHandlers(() => window).get(WINDOW_ZOOM_FACTOR_CHANNEL)?.(APP_FRAME, factor);

        expect(window.setWindowButtonPosition).toHaveBeenCalledTimes(1);
        expect(window.setWindowButtonPosition).toHaveBeenCalledWith({ x: 20, y });
    });

    it.each([0.49, 2.01, Number.NaN, Number.POSITIVE_INFINITY, '1', undefined])(
        'refuses the zoom factor %s without moving the window buttons',
        (factor) => {
            const window = fakeWindow();
            const handler = windowControlHandlers(() => window).get(WINDOW_ZOOM_FACTOR_CHANNEL);

            expect(() => handler?.(APP_FRAME, factor)).toThrow('window.setZoomFactor expects 0.5 to 2');
            expect(window.setWindowButtonPosition).not.toHaveBeenCalled();
        }
    );

    it('accepts a zoom factor for a window whose platform cannot move its buttons', () => {
        const window: WindowControlTarget = { ...fakeWindow(), setWindowButtonPosition: undefined };
        const handler = windowControlHandlers(() => window).get(WINDOW_ZOOM_FACTOR_CHANNEL);

        expect(handler).toBeTypeOf('function');
        expect(() => handler?.(APP_FRAME, 1.25)).not.toThrow();
    });

    it('no-ops a sender whose window is gone instead of throwing into a dying renderer', () => {
        const handlers = windowControlHandlers(() => null);

        expect(handlers.get(WINDOW_IS_FULL_SCREEN_CHANNEL)?.(APP_FRAME)).toBe(false);
        expect(handlers.get(WINDOW_ZOOM_FACTOR_CHANNEL)?.(APP_FRAME, 1)).toBeUndefined();

        expect(handlers.get(WINDOW_MINIMIZE_CHANNEL)?.(APP_FRAME)).toBeUndefined();
        expect(handlers.get(WINDOW_CLOSE_CHANNEL)?.(APP_FRAME)).toBeUndefined();
        expect(handlers.get(WINDOW_TOGGLE_MAXIMIZE_CHANNEL)?.(APP_FRAME)).toBe(false);
        expect(handlers.get(WINDOW_IS_MAXIMIZED_CHANNEL)?.(APP_FRAME)).toBe(false);
        expect(handlers.get(WINDOW_IS_HIDDEN_CHANNEL)?.(APP_FRAME)).toBe(true);
    });
});
