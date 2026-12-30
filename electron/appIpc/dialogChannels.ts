import { DIALOG_MESSAGE_CHANNEL, DIALOG_OPEN_CHANNEL, DIALOG_SAVE_CHANNEL } from '../channels.js';
import { APP_TITLE } from '../protocol.js';
import { withTrustedSender, type IpcMainLike } from '../router.js';

import { asRecord, type TrustGuard } from './inputs.js';

import type { NativeHost } from '../native.js';
import type {
    FileFilter,
    MessageBoxOptions,
    OpenDialogOptions,
    OpenDialogReturnValue,
    SaveDialogOptions,
    SaveDialogReturnValue,
} from 'electron';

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
