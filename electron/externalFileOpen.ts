import { realpath as fsRealpath, stat as fsStat } from 'node:fs/promises';
import { extname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { NativeMenuIntent } from './applicationMenu.js';
import type { NativeHost } from './native.js';

export const EXTERNAL_PROJECT_EXTENSIONS = ['sourdaw'] as const;
export const EXTERNAL_MIDI_EXTENSIONS = ['mid', 'midi'] as const;
export const EXTERNAL_AUDIO_EXTENSIONS = [
    'wav',
    'wave',
    'mp3',
    'ogg',
    'flac',
    'aiff',
    'aif',
    'aac',
    'm4a',
    'webm',
    'opus',
] as const;

export type ExternalOpenFileKind = 'project' | 'audio' | 'midi';

const projectExtensions = new Set<string>(EXTERNAL_PROJECT_EXTENSIONS);
const midiExtensions = new Set<string>(EXTERNAL_MIDI_EXTENSIONS);
const audioExtensions = new Set<string>(EXTERNAL_AUDIO_EXTENSIONS);

const hasInvalidPathCharacters = (rawPath: string): boolean =>
    rawPath.trim().length === 0 || rawPath.includes('\0') || rawPath.includes('\uFFFD');

export const classifyExternalOpenPath = (rawPath: string): ExternalOpenFileKind | null => {
    if (hasInvalidPathCharacters(rawPath)) {
        return null;
    }
    const extension = extname(rawPath).slice(1).toLowerCase();
    if (projectExtensions.has(extension)) {
        return 'project';
    }
    if (midiExtensions.has(extension)) {
        return 'midi';
    }
    if (audioExtensions.has(extension)) {
        return 'audio';
    }
    return null;
};

export const extractExternalFilePathsFromArgv = ({
    argv,
    isDefaultApp,
    workingDirectory,
    resolvePath = resolve,
}: {
    readonly argv: readonly string[];
    readonly isDefaultApp: boolean;
    readonly workingDirectory: string;
    readonly resolvePath?: (base: string, target: string) => string;
}): string[] => {
    const startIndex = isDefaultApp ? 2 : 1;
    const candidates = argv.slice(startIndex);
    const paths: string[] = [];
    let afterDoubleDash = false;

    for (const arg of candidates) {
        if (!afterDoubleDash) {
            if (arg === '--') {
                afterDoubleDash = true;
                continue;
            }
            if (arg.startsWith('-')) {
                continue;
            }
        }

        let candidatePath = arg;
        if (arg.startsWith('file://')) {
            try {
                const parsed = new URL(arg);
                if (parsed.hostname !== '' && parsed.hostname.toLowerCase() !== 'localhost') {
                    continue;
                }
                candidatePath = fileURLToPath(parsed);
            } catch {
                continue;
            }
        }

        if (hasInvalidPathCharacters(candidatePath) || classifyExternalOpenPath(candidatePath) === null) {
            continue;
        }

        paths.push(resolvePath(workingDirectory, candidatePath));
    }

    return paths;
};

export type ExternalFileFsOps = {
    readonly realpath: (filePath: string) => Promise<string>;
    readonly stat: (filePath: string) => Promise<{ readonly isFile: () => boolean }>;
};

const defaultFsOps: ExternalFileFsOps = {
    realpath: (filePath) => fsRealpath(filePath),
    stat: (filePath) => fsStat(filePath),
};

export const validateExternalFilePath = async (
    rawPath: string,
    fsOps: ExternalFileFsOps = defaultFsOps
): Promise<{ readonly kind: ExternalOpenFileKind; readonly path: string } | null> => {
    if (hasInvalidPathCharacters(rawPath) || !isAbsolute(rawPath)) {
        return null;
    }

    const incomingKind = classifyExternalOpenPath(rawPath);
    if (incomingKind === null) {
        return null;
    }

    let canonicalPath: string;
    try {
        canonicalPath = await fsOps.realpath(rawPath);
    } catch {
        return null;
    }

    // Re-check extension after symlink resolution so a `.sourdaw` symlink
    // cannot point to an arbitrary file or cross into a different file kind.
    const canonicalKind = classifyExternalOpenPath(canonicalPath);
    if (canonicalKind === null || canonicalKind !== incomingKind) {
        return null;
    }

    let stats: { readonly isFile: () => boolean };
    try {
        stats = await fsOps.stat(canonicalPath);
    } catch {
        return null;
    }

    if (!stats.isFile()) {
        return null;
    }

    return { kind: canonicalKind, path: canonicalPath };
};

const intentActionForKind = (
    kind: ExternalOpenFileKind
): 'project:open-file' | 'project:open-audio-file' | 'project:open-midi-file' => {
    switch (kind) {
        case 'project':
            return 'project:open-file';
        case 'audio':
            return 'project:open-audio-file';
        case 'midi':
            return 'project:open-midi-file';
    }
};

export type CreateExternalFileOpenCoordinatorInput = {
    readonly getNativeHost: () => Pick<NativeHost, 'grantPath'> | undefined;
    readonly dispatch: (intent: NativeMenuIntent) => void;
    readonly focusMainWindow?: () => void;
    readonly isDefaultApp: boolean;
    readonly validatePath?: typeof validateExternalFilePath;
    readonly logWarn?: (message: string) => void;
};

/**
 * Validates, grants read-only access for, and dispatches OS-opened files in
 * arrival order, buffering requests that land before shell readiness.
 */
export const createExternalFileOpenCoordinator = ({
    getNativeHost,
    dispatch,
    focusMainWindow,
    isDefaultApp,
    validatePath = validateExternalFilePath,
    logWarn = (message) => console.warn(message),
}: CreateExternalFileOpenCoordinatorInput) => {
    let ready = false;
    const queuedPaths: string[] = [];
    let processing = Promise.resolve();

    const admitPath = async (rawPath: string): Promise<void> => {
        try {
            const validated = await validatePath(rawPath);
            if (validated === null) {
                logWarn(`[external-file-open] Ignored invalid or unsupported path: ${rawPath}`);
                return;
            }

            const host = getNativeHost();
            if (host === undefined) {
                logWarn(`[external-file-open] Native host unavailable; refused ungranted path: ${validated.path}`);
                return;
            }
            try {
                await host.grantPath(validated.path, 'read', false);
            } catch (error) {
                logWarn(`[external-file-open] Refused path grant for ${validated.path}: ${String(error)}`);
                return;
            }

            focusMainWindow?.();
            dispatch({ action: intentActionForKind(validated.kind), filePath: validated.path });
        } catch (error) {
            logWarn(`[external-file-open] Failed to open external path ${rawPath}: ${String(error)}`);
        }
    };

    const enqueueSerialized = (rawPath: string): void => {
        processing = processing.then(() => admitPath(rawPath));
    };

    const enqueuePath = (rawPath: string): void => {
        if (!ready) {
            queuedPaths.push(rawPath);
            return;
        }
        enqueueSerialized(rawPath);
    };

    const enqueueArgv = (argv: readonly string[], workingDirectory: string): void => {
        for (const filePath of extractExternalFilePathsFromArgv({ argv, isDefaultApp, workingDirectory })) {
            enqueuePath(filePath);
        }
    };

    const markReady = (): void => {
        if (ready) {
            return;
        }
        ready = true;
        const buffered = queuedPaths.splice(0, queuedPaths.length);
        for (const filePath of buffered) {
            enqueueSerialized(filePath);
        }
    };

    const whenIdle = (): Promise<void> => processing;

    return {
        enqueuePath,
        enqueueArgv,
        markReady,
        whenIdle,
    };
};
