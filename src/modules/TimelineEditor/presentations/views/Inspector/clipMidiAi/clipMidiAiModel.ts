import { type MidiStoreState } from '#/modules/MIDI/stores';
import { projectClipMidiEvents } from '#/modules/MIDI/useCases';
import { secondsBetweenBeats } from '#/modules/Transport/useCases';
import { projectClipLoopExpansion } from '#/utils/clipLoopProjection';

import { type Clip } from '../../../../models/TrackViewTypes';

export type RenderQuality = 'low' | 'standard' | 'high' | 'maximum';

export type RenderResult = {
    audio: Float32Array;
    sampleRate: number;
    label: string;
    name: string;
};

export type DdspTimedNote = { durationSec: number; pitch: number; startSec: number; velocity: number };

export const TTS_SPEED_VARIANTS = [0.95, 1.0, 1.05] as const;
export const SVS_SEED_VARIANTS = [42, 1337, 2025] as const;
export const VARIANT_LABELS = ['A', 'B', 'C'] as const;

export const QUALITY_OPTIONS: Array<{ value: RenderQuality; label: string }> = [
    { value: 'low', label: 'Low (3 steps)' },
    { value: 'standard', label: 'Standard (5 steps)' },
    { value: 'high', label: 'High (10 steps)' },
    { value: 'maximum', label: 'Maximum (20 steps)' },
];

export const EMPTY_MIDI_STATE: MidiStoreState = {
    probabilitySeed: 0,
    notesByClipId: {},
    ccByClipId: {},
    pitchBendByClipId: {},
};

type DdspSourceFingerprintInput = {
    defaultTempo: number;
    durationSec: number;
    instrument: { artifactVersion?: string; id: string } | undefined;
    notes: ReadonlyArray<DdspTimedNote>;
    projection: Pick<Clip, 'endBeat' | 'loopEnabled' | 'loopLength' | 'midiOffsetBeats' | 'startBeat'>;
};

export function ddspSourceFingerprint({
    defaultTempo,
    durationSec,
    instrument,
    notes,
    projection,
}: DdspSourceFingerprintInput): string {
    return JSON.stringify([
        instrument?.id ?? null,
        instrument?.artifactVersion ?? null,
        defaultTempo,
        durationSec,
        notes.map(({ pitch, velocity, startSec, durationSec: noteDurationSec }) => [
            pitch,
            velocity,
            startSec,
            noteDurationSec,
        ]),
        projection.startBeat,
        projection.endBeat,
        projection.midiOffsetBeats ?? 0,
        projection.loopEnabled ?? false,
        projection.loopLength ?? null,
    ]);
}

export function projectDdspNotes({
    clip,
    defaultTempo,
    notes,
    tempoChanges,
}: {
    clip: Clip;
    defaultTempo: number;
    notes: MidiStoreState['notesByClipId'][string];
    tempoChanges: Parameters<typeof secondsBetweenBeats>[0];
}): DdspTimedNote[] {
    const loopProjection = projectClipLoopExpansion({
        clipDurationBeats: clip.endBeat - clip.startBeat,
        configuredLoopLengthBeats: clip.loopLength,
        loopEnabled: clip.loopEnabled ?? false,
    });
    const midiOffsetBeats = clip.midiOffsetBeats ?? 0;
    const projectedNotes = Array.from({ length: loopProjection.iterationCount }, (_, iterationIndex) => {
        const iterationStartBeat = clip.startBeat + iterationIndex * loopProjection.loopLengthBeats;
        return notes.flatMap((note) =>
            projectClipMidiEvents({
                events: [note],
                clipId: clip.id,
                clipStartBeat: clip.startBeat,
                clipEndBeat: clip.endBeat,
                iterationStartBeat,
                loopLengthBeats: loopProjection.loopLengthBeats,
                midiOffsetBeats,
                loopEnabled: clip.loopEnabled ?? false,
            })
        );
    }).flat();
    return projectedNotes.flatMap((note) => {
        const endBeat = note.startBeat + note.duration;
        if (endBeat <= note.startBeat) {
            return [];
        }
        return [
            {
                pitch: note.pitch,
                velocity: note.velocity,
                startSec: secondsBetweenBeats(tempoChanges, clip.startBeat, note.startBeat, defaultTempo),
                durationSec: secondsBetweenBeats(tempoChanges, note.startBeat, endBeat, defaultTempo),
            },
        ];
    });
}

// projectClipMidiEvents reads grooveTemplateStore at call time. Passing the
// subscribed snapshot through makes that hidden input part of the projection's
// memoization dependencies in the panel state hook.
export function projectDdspNotesForGroove(
    input: Parameters<typeof projectDdspNotes>[0] & { grooveTemplateState: unknown }
): DdspTimedNote[] {
    void input.grooveTemplateState;
    return projectDdspNotes(input);
}

export const getVariantLabel = (index: number): string => VARIANT_LABELS[index] ?? 'A';
export const getTtsSpeedVariant = (index: number): number => TTS_SPEED_VARIANTS[index] ?? 1;
export const getSvsSeedVariant = (index: number): number => SVS_SEED_VARIANTS[index] ?? 42;

export const getShortPreview = (text: string): string => {
    const trimmed = text.trim();
    return trimmed.slice(0, 20) + (trimmed.length > 20 ? '…' : '');
};

export const getErrorMessage = (error: unknown, fallback: string): string =>
    error instanceof Error ? error.message : fallback;

export const readTtsBaseSpeed = (raw: string): number | null => {
    const speed = parseFloat(raw);
    return isFinite(speed) && speed > 0 ? speed : null;
};

export type SvsRenderOutput = { audio: Float32Array; sampleRate: number };

export const parseSvsRenderResult = (rawResult: unknown): SvsRenderOutput => {
    if (
        !rawResult ||
        typeof rawResult !== 'object' ||
        !('audio' in rawResult) ||
        !('sampleRate' in rawResult) ||
        !(rawResult.audio instanceof Float32Array) ||
        typeof rawResult.sampleRate !== 'number'
    ) {
        throw new Error('Invalid output from rendering engine');
    }
    return { audio: rawResult.audio, sampleRate: rawResult.sampleRate };
};
