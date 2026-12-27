import { type DragEvent, useState } from 'react';

import { createTrack, importMidiFile } from '#/modules/Arrangement/useCases';
import { decodeAudioFile, discardDecodedAudioFile } from '#/modules/AudioEngine/useCases';
import { executeAppActionBatch } from '#/modules/Command/useCases';
import { captureProjectTransitionAuthority } from '#/modules/Project/useCases';
import { DEFAULT_TEMPO_BPM, transportStore } from '#/modules/Transport/stores';
import { isAudioFile } from '#/utils/audioFileExtensions';
import { notifyUser } from '#/utils/Notification/notifyUser';

type DroppedFileImport =
    | { kind: 'midi'; file: File }
    | { kind: 'skip' }
    | { kind: 'audio'; file: File; bufferId: string; buffer: AudioBuffer }
    | { kind: 'error'; file: File };

type ProjectTransitionAuthority = ReturnType<typeof captureProjectTransitionAuthority>;

const discardPendingAudio = (pendingDecodedAudioIds: Set<string>): void => {
    for (const bufferId of pendingDecodedAudioIds) {
        discardDecodedAudioFile(bufferId);
    }
    pendingDecodedAudioIds.clear();
};

const classifyDroppedFile = async (file: File, pendingDecodedAudioIds: Set<string>): Promise<DroppedFileImport> => {
    const ext = file.name.toLowerCase().split('.').pop() ?? '';
    if (['mid', 'midi'].includes(ext) || file.type === 'audio/midi') {
        return { kind: 'midi', file };
    }
    const isAudio = file.type.startsWith('audio/') || isAudioFile(file.name);
    if (!isAudio) {
        return { kind: 'skip' };
    }
    try {
        const { id: bufferId, buffer } = await decodeAudioFile(file);
        pendingDecodedAudioIds.add(bufferId);
        return { kind: 'audio', file, bufferId, buffer };
    } catch {
        return { kind: 'error', file };
    }
};

const importDroppedMidiFile = async (
    file: File,
    authority: ProjectTransitionAuthority,
    pendingDecodedAudioIds: Set<string>
): Promise<'continue' | 'stop'> => {
    try {
        const outcome = await importMidiFile(file, { shouldContinue: authority.isCurrent });
        if (outcome === 'superseded') {
            discardPendingAudio(pendingDecodedAudioIds);
            return 'stop';
        }
        return 'continue';
    } catch {
        if (!authority.isCurrent()) {
            discardPendingAudio(pendingDecodedAudioIds);
            return 'stop';
        }
        notifyUser(`Failed to import "${file.name}" — unsupported format or corrupt file`, 'error');
        return 'continue';
    }
};

const isRetainedImport = (status: string): boolean =>
    status === 'committed' || status === 'committed-with-warning' || status === 'ambiguous';

const importDroppedAudioFile = async (
    result: Extract<DroppedFileImport, { kind: 'audio' }>,
    pendingDecodedAudioIds: Set<string>
): Promise<void> => {
    const name = result.file.name.replace(/\.[^.]+$/, '');
    const newTrack = createTrack({ name, kind: 'audio' });
    const tempo = transportStore.value?.tempo ?? DEFAULT_TEMPO_BPM;
    const durationBeats = Math.max(4, Math.ceil((result.buffer.duration / 60) * tempo));
    const batchResult = await executeAppActionBatch(
        [
            {
                type: 'addTrack' as const,
                payload: {
                    id: newTrack.id,
                    name: newTrack.name,
                    kind: newTrack.kind,
                    color: newTrack.color,
                    initialAlternativeId: newTrack.activeAlternativeId,
                },
            },
            {
                type: 'addClip' as const,
                payload: {
                    trackId: newTrack.id,
                    startBeat: 0,
                    endBeat: durationBeats,
                    name,
                    type: 'audio' as const,
                    audioBufferId: result.bufferId,
                },
            },
        ],
        {
            groupId: `import-audio-${crypto.randomUUID()}`,
            groupLabel: `Import audio: ${name}`,
            source: 'manual',
            requireCompensation: true,
        }
    );
    if (!isRetainedImport(batchResult.status)) {
        discardDecodedAudioFile(result.bufferId);
        pendingDecodedAudioIds.delete(result.bufferId);
        return;
    }
    pendingDecodedAudioIds.delete(result.bufferId);
};

const applyDroppedImports = async (
    imports: DroppedFileImport[],
    authority: ProjectTransitionAuthority,
    pendingDecodedAudioIds: Set<string>
): Promise<void> => {
    for (const result of imports) {
        if (!authority.isCurrent()) {
            discardPendingAudio(pendingDecodedAudioIds);
            return;
        }
        if (result.kind === 'skip') {
            continue;
        }
        if (result.kind === 'error') {
            if (authority.isCurrent()) {
                notifyUser(`Failed to import "${result.file.name}" — unsupported format or corrupt file`, 'error');
            }
            continue;
        }
        if (result.kind === 'midi') {
            const outcome = await importDroppedMidiFile(result.file, authority, pendingDecodedAudioIds);
            if (outcome === 'stop') {
                return;
            }
            continue;
        }
        await importDroppedAudioFile(result, pendingDecodedAudioIds);
    }
};

export const handleArrangeEmptyDrop = async (
    event: DragEvent<HTMLDivElement>,
    setIsDragOver: (dragging: boolean) => void
): Promise<void> => {
    const authority = captureProjectTransitionAuthority();
    event.preventDefault();
    event.stopPropagation();
    setIsDragOver(false);
    const files = Array.from(event.dataTransfer.files);
    const pendingDecodedAudioIds = new Set<string>();
    const imports = await Promise.all(files.map((file) => classifyDroppedFile(file, pendingDecodedAudioIds)));
    if (!authority.isCurrent()) {
        discardPendingAudio(pendingDecodedAudioIds);
        return;
    }
    await applyDroppedImports(imports, authority, pendingDecodedAudioIds);
};

export const useArrangeEmptyDrop = () => {
    const [isDragOver, setIsDragOver] = useState(false);
    const handleDrop = async (event: DragEvent<HTMLDivElement>): Promise<void> => {
        await handleArrangeEmptyDrop(event, setIsDragOver);
    };
    const handleDragOver = (event: DragEvent<HTMLDivElement>): void => {
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
        setIsDragOver(true);
    };
    const handleDragLeave = (event: DragEvent<HTMLDivElement>): void => {
        if (event.currentTarget === event.target || !event.currentTarget.contains(event.relatedTarget as Node)) {
            setIsDragOver(false);
        }
    };
    return { isDragOver, handleDrop, handleDragOver, handleDragLeave };
};
