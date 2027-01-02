import { decodeAudioFileBuffer } from '#/modules/AudioEngine/useCases';
import { importedSampleLibrary } from '#/modules/SampleLibrary/useCases';
import { isAudioFile } from '#/utils/audioFileExtensions';

export async function importLibrarySample(file: File, isCurrent: () => boolean) {
    if (!isCurrent()) {
        return { status: 'cancelled' } as const;
    }
    if (!file.type.startsWith('audio/') && !isAudioFile(file.name)) {
        return { status: 'invalid' } as const;
    }
    let durationSeconds: number;
    try {
        const buffer = await decodeAudioFileBuffer(file, { shouldContinue: isCurrent });
        durationSeconds = buffer.duration;
    } catch {
        if (!isCurrent()) {
            return { status: 'cancelled' } as const;
        }
        return { status: 'invalid' } as const;
    }
    if (!isCurrent()) {
        return { status: 'cancelled' } as const;
    }
    if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
        return { status: 'invalid' } as const;
    }
    try {
        const row = await importedSampleLibrary().import(file, durationSeconds);
        return { status: 'saved', row } as const;
    } catch {
        return { status: 'save-failed' } as const;
    }
}
