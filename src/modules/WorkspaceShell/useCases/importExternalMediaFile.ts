import { logger } from '#/infra/logger/appLogger';
import { importAudioFile, importMidiFile } from '#/modules/Arrangement/useCases';
import { projectStore } from '#/modules/Project/stores';
import { captureProjectTransitionAuthority, newProject } from '#/modules/Project/useCases';
import { isAudioFile } from '#/utils/audioFileExtensions';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { readExternalFile } from '../repositories/readExternalFile';

/**
 * Reads an OS-opened audio or MIDI file from a granted path and imports it into
 * the current project (initializing one first if launched onto the start screen).
 */
export async function importExternalMediaFile(kind: 'audio' | 'midi', filePath: string): Promise<boolean> {
    if (kind === 'audio' && !isAudioFile(filePath)) {
        notifyUser('Unsupported audio file format', 'error');
        return false;
    }
    if (kind === 'midi' && !/\.midi?$/i.test(filePath)) {
        notifyUser('Unsupported MIDI file format', 'error');
        return false;
    }

    let file: File;
    try {
        file = await readExternalFile(filePath);
    } catch (error) {
        notifyUser(kind === 'audio' ? 'Failed to read audio file' : 'Failed to read MIDI file', 'error');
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
        const outcome =
            kind === 'audio'
                ? await importAudioFile(file, { shouldContinue: authority.isCurrent })
                : await importMidiFile(file, { shouldContinue: authority.isCurrent });
        return outcome !== 'superseded';
    } catch (error) {
        notifyUser(kind === 'audio' ? 'Failed to import audio file' : 'Failed to import MIDI file', 'error');
        logger.error(new Error(`Failed to import external ${kind} file`, { cause: error }));
        return false;
    }
}
