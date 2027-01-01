import { addClip, addTrack, importMidiFile, removeTrack } from '#/modules/Arrangement/useCases';
import { cacheAudioBuffer, decodeAudioFileBuffer } from '#/modules/AudioEngine/useCases';
import { captureProjectTransitionAuthority, confirmBranchLoss, newProject } from '#/modules/Project/useCases';
import { DEFAULT_TEMPO_BPM, transportStore } from '#/modules/Transport/stores';
import { isAudioFile } from '#/utils/audioFileExtensions';

const MIDI_FILE_EXTENSIONS = ['mid', 'midi'];
const MINIMUM_AUDIO_CLIP_BEATS = 4;

type ImportDroppedLaunchFilesInput = {
    files: readonly File[];
    /**
     * Runs once there is something to import and the user has agreed to what replacing the open project
     * deletes. The project is not replaced until it resolves.
     */
    onReplacementApproved?: () => Promise<void>;
};

type ImportDroppedLaunchFilesOutput =
    | { status: 'unsupported' }
    | { status: 'kept-open' }
    | { status: 'activation-failed' }
    | { status: 'superseded' }
    | { status: 'completed'; failedFileNames: string[] };

type SupportedDroppedFile = {
    file: File;
    kind: 'audio' | 'midi';
};

function getFileExtension(file: File): string {
    return file.name.toLowerCase().split('.').pop() ?? '';
}

function getFileNameWithoutExtension(file: File): string {
    return file.name.replace(/\.[^.]+$/, '');
}

function isMidiFile(file: File, extension: string): boolean {
    return MIDI_FILE_EXTENSIONS.includes(extension) || file.type === 'audio/midi';
}

function getSupportedDroppedFiles(files: readonly File[]): SupportedDroppedFile[] {
    const supportedFiles: SupportedDroppedFile[] = [];
    for (const file of files) {
        const extension = getFileExtension(file);
        if (isMidiFile(file, extension)) {
            supportedFiles.push({ file, kind: 'midi' });
        } else if (file.type.startsWith('audio/') || isAudioFile(file.name)) {
            supportedFiles.push({ file, kind: 'audio' });
        }
    }
    return supportedFiles;
}

async function approveReplacement(onReplacementApproved: (() => Promise<void>) | undefined): Promise<boolean> {
    if ((await confirmBranchLoss()) === 'stay') {
        return false;
    }
    await onReplacementApproved?.();
    return true;
}

function getAudioClipBeats(durationSeconds: number, tempo: number | undefined): number {
    const beatsPerMinute = tempo ?? DEFAULT_TEMPO_BPM;
    return Math.max(MINIMUM_AUDIO_CLIP_BEATS, Math.ceil((durationSeconds / 60) * beatsPerMinute));
}

export async function importDroppedLaunchFiles({
    files,
    onReplacementApproved,
}: ImportDroppedLaunchFilesInput): Promise<ImportDroppedLaunchFilesOutput> {
    const supportedFiles = getSupportedDroppedFiles(files);
    if (supportedFiles.length === 0) {
        return { status: 'unsupported' };
    }
    if (!(await approveReplacement(onReplacementApproved))) {
        return { status: 'kept-open' };
    }

    const failedFileNames: string[] = [];
    if (!(await newProject())) {
        return { status: 'activation-failed' };
    }
    const authority = captureProjectTransitionAuthority();

    for (const { file, kind } of supportedFiles) {
        if (!authority.isCurrent()) {
            return { status: 'superseded' };
        }
        if (kind === 'midi') {
            const outcome = await importMidiFile(file, { shouldContinue: authority.isCurrent });
            if (outcome === 'superseded' || !authority.isCurrent()) {
                return { status: 'superseded' };
            }
            continue;
        }

        const name = getFileNameWithoutExtension(file);
        let createdTrackId: string | null = null;
        try {
            const buffer = await decodeAudioFileBuffer(file);
            if (!authority.isCurrent()) {
                return { status: 'superseded' };
            }

            const bufferId = `audio-${crypto.randomUUID()}`;
            const track = addTrack({ name, kind: 'audio' });
            if (!track) {
                failedFileNames.push(file.name);
                continue;
            }
            createdTrackId = track.id;
            if (!authority.isCurrent()) {
                removeTrack(track.id);
                return { status: 'superseded' };
            }

            const beats = getAudioClipBeats(buffer.duration, transportStore.value?.tempo);
            const clip = addClip({
                trackId: track.id,
                startBeat: 0,
                endBeat: beats,
                name,
                type: 'audio',
                audioBufferId: bufferId,
            });
            if (!clip) {
                removeTrack(track.id);
                createdTrackId = null;
                failedFileNames.push(file.name);
                continue;
            }
            if (!authority.isCurrent()) {
                removeTrack(track.id);
                return { status: 'superseded' };
            }

            cacheAudioBuffer({ buffer, bufferId });
            createdTrackId = null;
        } catch {
            if (createdTrackId) {
                removeTrack(createdTrackId);
            }
            failedFileNames.push(file.name);
        }
    }

    return { status: 'completed', failedFileNames };
}
