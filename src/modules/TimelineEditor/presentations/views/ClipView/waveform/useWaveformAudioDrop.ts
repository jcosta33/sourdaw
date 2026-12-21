import { type DragEvent, useState } from 'react';

import { relinkClipAudioSource, replaceClipAudioBuffer } from '#/modules/Arrangement/useCases';
import { decodeAudioFile, discardDecodedAudioFile, getCachedAudioBuffer } from '#/modules/AudioEngine/useCases';
import { captureArrangementMediaAuthority, verifyAudioBufferReferences } from '#/modules/Project/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

type UseWaveformAudioDropOptions = {
    clipId: string;
    audioBufferId: string | undefined;
};

type RelinkDroppedAudioInput = {
    sourceBufferId: string;
    replacementBufferId: string;
    fileName: string;
    isCurrent: () => boolean;
};

type WaveformDroppedAudioInput = {
    file: File;
    clipId: string;
    audioBufferId: string | undefined;
    onBufferReplaced: () => void;
};

const relinkDroppedAudio = async (input: RelinkDroppedAudioInput): Promise<boolean | null> => {
    try {
        const result = await relinkClipAudioSource({
            sourceBufferId: input.sourceBufferId,
            replacementBufferId: input.replacementBufferId,
            shouldExecute: input.isCurrent,
        });
        return result.status === 'relinked';
    } catch {
        discardDecodedAudioFile(input.replacementBufferId);
        if (input.isCurrent()) {
            notifyUser(`Failed to relink "${input.fileName}"`, 'error');
        }
        return null;
    }
};

const importDroppedWaveformAudio = async (input: WaveformDroppedAudioInput): Promise<void> => {
    const { file, clipId, audioBufferId, onBufferReplaced } = input;
    const authority = captureArrangementMediaAuthority();
    try {
        const { id: bufferId } = await decodeAudioFile(file);
        if (!authority.isCurrent()) {
            discardDecodedAudioFile(bufferId);
            return;
        }
        const sourceBufferId = audioBufferId ?? clipId;
        const sourceIsMissing = getCachedAudioBuffer({ bufferId: sourceBufferId }) === null;
        let repaired: boolean | null;
        if (sourceIsMissing) {
            repaired = await relinkDroppedAudio({
                sourceBufferId,
                replacementBufferId: bufferId,
                fileName: file.name,
                isCurrent: authority.isCurrent,
            });
            if (repaired === null) {
                return;
            }
        } else {
            repaired = replaceClipAudioBuffer(clipId, bufferId);
        }
        if (!authority.isCurrent()) {
            if (!repaired) {
                discardDecodedAudioFile(bufferId);
            }
            return;
        }
        if (repaired) {
            verifyAudioBufferReferences();
            onBufferReplaced();
            return;
        }
        discardDecodedAudioFile(bufferId);
    } catch {
        if (authority.isCurrent()) {
            notifyUser(`Failed to import "${file.name}" — unsupported format or corrupt file`, 'error');
        }
    } finally {
        authority.dispose();
    }
};

export const useWaveformAudioDrop = (
    options: UseWaveformAudioDropOptions
): {
    isDragging: boolean;
    bufferVersion: number;
    handleDragOver: (event: DragEvent<HTMLDivElement>) => void;
    handleDragLeave: () => void;
    handleDrop: (event: DragEvent<HTMLDivElement>) => Promise<void>;
} => {
    const [isDragging, setIsDragging] = useState(false);
    const [bufferVersion, setBufferVersion] = useState(0);
    const handleDragOver = (event: DragEvent<HTMLDivElement>): void => {
        event.preventDefault();
        setIsDragging(true);
    };
    const handleDragLeave = (): void => {
        setIsDragging(false);
    };
    const handleDrop = async (event: DragEvent<HTMLDivElement>): Promise<void> => {
        event.preventDefault();
        setIsDragging(false);
        const file = event.dataTransfer.files[0];
        if (!file || !file.type.startsWith('audio/')) {
            return;
        }
        await importDroppedWaveformAudio({
            file,
            clipId: options.clipId,
            audioBufferId: options.audioBufferId,
            onBufferReplaced: () => setBufferVersion((value) => value + 1),
        });
    };
    return { isDragging, bufferVersion, handleDragOver, handleDragLeave, handleDrop };
};
