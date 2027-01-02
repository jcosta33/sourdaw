import { logger } from '#/infra/logger/appLogger';
import { importAudioFile, importMidiFile } from '#/modules/Arrangement/useCases';
import { projectStore } from '#/modules/Project/stores';
import { captureProjectTransitionAuthority, newProject } from '#/modules/Project/useCases';
import { isAudioFile } from '#/utils/audioFileExtensions';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { readExternalFile } from '../repositories/readExternalFile';

const MEDIA_ERROR_MESSAGES = {
    audio: {
        unsupported: 'Unsupported audio file format',
        readFailed: 'Failed to read audio file',
        importFailed: 'Failed to import audio file',
    },
    midi: {
        unsupported: 'Unsupported MIDI file format',
        readFailed: 'Failed to read MIDI file',
        importFailed: 'Failed to import MIDI file',
    },
} as const;

function isSupportedExternalMediaExtension(kind: 'audio' | 'midi', filePath: string): boolean {
    if (kind === 'audio') {
        return isAudioFile(filePath);
    }
    return /\.midi?$/i.test(filePath);
}

function runMediaImport(
    kind: 'audio' | 'midi',
    file: File,
    shouldContinue: () => boolean
): Promise<'completed' | 'superseded'> {
    if (kind === 'audio') {
        return importAudioFile(file, { shouldContinue });
    }
    return importMidiFile(file, { shouldContinue });
}

/**
 * Reads an OS-opened audio or MIDI file from a granted path and imports it into
 * the current project (initializing one first if launched onto the start screen).
 */
export async function importExternalMediaFile(kind: 'audio' | 'midi', filePath: string): Promise<boolean> {
    const messages = MEDIA_ERROR_MESSAGES[kind];
    if (!isSupportedExternalMediaExtension(kind, filePath)) {
        notifyUser(messages.unsupported, 'error');
        return false;
    }

    let file: File;
    try {
        file = await readExternalFile(filePath);
    } catch (error) {
        notifyUser(messages.readFailed, 'error');
        logger.error(new Error(`Failed to read external ${kind} file`, { cause: error }));
        return false;
    }

    if (projectStore.value?.initialized !== true) {
        const created = await newProject();
        if (!created) {
            return false;
        }
    }

    const authority = captureProjectTransitionAuthority();

    try {
        const outcome = await runMediaImport(kind, file, authority.isCurrent);
        return outcome !== 'superseded';
    } catch (error) {
        notifyUser(messages.importFailed, 'error');
        logger.error(new Error(`Failed to import external ${kind} file`, { cause: error }));
        return false;
    }
}
