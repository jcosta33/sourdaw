import { type DragEvent, useRef, useState } from 'react';

import { type Track, trackStore } from '#/modules/Arrangement/stores';
import { relinkClipAudioSource, replaceClipAudioBuffer } from '#/modules/Arrangement/useCases';
import { decodeAudioFile, discardDecodedAudioFile, getCachedAudioBuffer } from '#/modules/AudioEngine/useCases';
import { captureArrangementMediaAuthority, verifyAudioBufferReferences } from '#/modules/Project/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

type UseWaveformAudioDropOptions = {
    clipId: string;
    audioBufferId: string | undefined;
};

type CapturedClipSourceOwner = Readonly<{
    audioBufferId: string | undefined;
    trackId: string;
    trackKind: Track['kind'];
    activeAlternativeId: string | undefined;
}>;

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
    isLatestDrop: () => boolean;
    onBufferReplaced: () => void;
};

const captureClipSourceOwner = (clipId: string, audioBufferId: string | undefined): CapturedClipSourceOwner | null => {
    const state = trackStore.value;
    if (!state) {
        return null;
    }
    for (const track of state.tracks) {
        for (const clip of track.clips) {
            if (clip.id !== clipId) {
                continue;
            }
            if (clip.type !== 'audio' || clip.audioBufferId !== audioBufferId) {
                return null;
            }
            return {
                audioBufferId: clip.audioBufferId,
                trackId: track.id,
                trackKind: track.kind,
                activeAlternativeId: track.activeAlternativeId,
            };
        }
    }
    return null;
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

type ApplyDecodedWaveformAudioInput = {
    bufferId: string;
    clipId: string;
    fileName: string;
    sourceBufferId: string;
    sourceIsMissing: boolean;
    capturedOwner: CapturedClipSourceOwner | null;
    isAuthorityCurrent: () => boolean;
    isLatestDrop: () => boolean;
    onBufferReplaced: () => void;
};

const performWaveformBufferUpdate = async (input: ApplyDecodedWaveformAudioInput): Promise<boolean | null> => {
    if (input.sourceIsMissing) {
        return relinkDroppedAudio({
            sourceBufferId: input.sourceBufferId,
            replacementBufferId: input.bufferId,
            fileName: input.fileName,
            isCurrent: () => input.isAuthorityCurrent() && input.isLatestDrop(),
        });
    }
    if (!input.capturedOwner) {
        discardDecodedAudioFile(input.bufferId);
        return null;
    }
    return replaceClipAudioBuffer(input.clipId, input.bufferId, input.capturedOwner);
};

const applyDecodedWaveformAudio = async (input: ApplyDecodedWaveformAudioInput): Promise<void> => {
    let committed = false;
    try {
        if (!input.isAuthorityCurrent() || !input.isLatestDrop()) {
            discardDecodedAudioFile(input.bufferId);
            return;
        }
        const repaired = await performWaveformBufferUpdate(input);
        if (repaired === null) {
            return;
        }
        committed = repaired;
        if (!input.isAuthorityCurrent()) {
            if (!repaired) {
                discardDecodedAudioFile(input.bufferId);
            }
            return;
        }
        if (repaired) {
            verifyAudioBufferReferences();
            if (input.isLatestDrop()) {
                input.onBufferReplaced();
            }
            return;
        }
        discardDecodedAudioFile(input.bufferId);
    } catch {
        if (committed) {
            return;
        }
        discardDecodedAudioFile(input.bufferId);
        if (input.isAuthorityCurrent() && input.isLatestDrop()) {
            notifyUser(`Failed to replace audio with "${input.fileName}"`, 'error');
        }
    }
};

const importDroppedWaveformAudio = async (input: WaveformDroppedAudioInput): Promise<void> => {
    const { file, clipId, audioBufferId, isLatestDrop, onBufferReplaced } = input;
    const authority = captureArrangementMediaAuthority();
    const capturedOwner = captureClipSourceOwner(clipId, audioBufferId);
    const sourceBufferId = audioBufferId ?? clipId;
    const sourceIsMissing = getCachedAudioBuffer({ bufferId: sourceBufferId }) === null;
    try {
        if (!sourceIsMissing && !capturedOwner) {
            return;
        }
        let bufferId: string;
        try {
            const decoded = await decodeAudioFile(file);
            bufferId = decoded.id;
        } catch {
            if (authority.isCurrent() && isLatestDrop()) {
                notifyUser(`Failed to import "${file.name}" — unsupported format or corrupt file`, 'error');
            }
            return;
        }
        await applyDecodedWaveformAudio({
            bufferId,
            clipId,
            fileName: file.name,
            sourceBufferId,
            sourceIsMissing,
            capturedOwner,
            isAuthorityCurrent: authority.isCurrent,
            isLatestDrop,
            onBufferReplaced,
        });
    } finally {
        authority.dispose();
    }
};

export const useWaveformAudioDrop = (
    options: UseWaveformAudioDropOptions
): {
    isDragging: boolean;
    /** Counts buffer replacements. Passing a new one down renders the surface again, which re-reads the cache. */
    bufferVersion: number;
    handleDragOver: (event: DragEvent<HTMLDivElement>) => void;
    handleDragLeave: (event: DragEvent<HTMLDivElement>) => void;
    handleDrop: (event: DragEvent<HTMLDivElement>) => Promise<void>;
} => {
    const [isDragging, setIsDragging] = useState(false);
    const [bufferVersion, setBufferVersion] = useState(0);
    const latestDropByClipRef = useRef<Map<string, number>>(new Map());
    const handleDragOver = (event: DragEvent<HTMLDivElement>): void => {
        event.preventDefault();
        setIsDragging(true);
    };
    const handleDragLeave = (event: DragEvent<HTMLDivElement>): void => {
        if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) {
            return;
        }
        setIsDragging(false);
    };
    const handleDrop = async (event: DragEvent<HTMLDivElement>): Promise<void> => {
        event.preventDefault();
        setIsDragging(false);
        const file = event.dataTransfer.files[0];
        if (!file || !file.type.startsWith('audio/')) {
            return;
        }
        const clipId = options.clipId;
        const token = (latestDropByClipRef.current.get(clipId) ?? 0) + 1;
        latestDropByClipRef.current.set(clipId, token);
        const isLatestDrop = (): boolean => latestDropByClipRef.current.get(clipId) === token;
        await importDroppedWaveformAudio({
            file,
            clipId,
            audioBufferId: options.audioBufferId,
            isLatestDrop,
            onBufferReplaced: () => setBufferVersion((value) => value + 1),
        });
    };
    return { isDragging, bufferVersion, handleDragOver, handleDragLeave, handleDrop };
};
