import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { automationStore } from '#/modules/Automation/stores';
import { tempoMapStore, timeSignatureMapStore } from '#/modules/Transport/stores';
import { isRecord } from '#/utils/structuralEquality';

import { trackStore } from '../stores/trackStore';

import { ClipDummy } from './ClipDummy';
import { TrackDummy } from './TrackDummy';

/**
 * The project a global time edit at beats 8 to 12 leaves untouched on its left and moves on its
 * right: a meter change and a tempo change after the edit, and automation points on the cut's two
 * boundaries (beats 8 and 12) with one before and one after.
 */
export const originalMeterChanges = [
    { id: 'meter-start', beat: 0, numerator: 4, denominator: 4 },
    { id: 'meter-late', beat: 16, numerator: 3, denominator: 4 },
];

export const originalTempoChanges = [
    { id: 'tempo-start', beat: 0, tempo: 120, curve: 'instant' as const },
    { id: 'tempo-late', beat: 16, tempo: 90, curve: 'instant' as const },
];

export const originalAutomationBeats = [4, 8, 12, 20];

export function arrangeMapsAroundTimeEdit(): void {
    trackStore.set({
        tracks: [
            TrackDummy.create({
                id: 'track-1',
                kind: 'midi',
                clips: [ClipDummy.create({ id: 'clip', trackId: 'track-1', type: 'midi', startBeat: 0, endBeat: 32 })],
            }),
        ],
        selectedTrackId: 'track-1',
        ghostClips: [],
    });
    tempoMapStore.set({ changes: structuredClone(originalTempoChanges) });
    timeSignatureMapStore.set({ changes: structuredClone(originalMeterChanges) });
    automationStore.set({
        lanes: [
            {
                id: 'lane-gain',
                trackId: 'track-1',
                parameterId: 'gain',
                parameterName: 'Gain',
                points: originalAutomationBeats.map((beat) => ({
                    beat,
                    value: beat / 20,
                    curve: 'linear' as const,
                    tension: 0,
                })),
                objects: [],
                visible: true,
                enabled: true,
                collapsed: false,
                minValue: 0,
                maxValue: 1,
            },
        ],
    });
    flushAutomergeStorageWrites();
}

/** How many undo entries a saved session holds, so a reload test waits for the entry it will restore. */
export function countUndoEntriesIn(raw: string | null): number {
    if (raw === null) {
        return 0;
    }
    const saved: unknown = JSON.parse(raw);
    if (!isRecord(saved) || !Array.isArray(saved.past)) {
        return 0;
    }
    return saved.past.length;
}

export function readMapsAroundTimeEdit() {
    return structuredClone({
        meters: timeSignatureMapStore.value?.changes,
        tempo: tempoMapStore.value?.changes,
        automationPoints: automationStore.value?.lanes.flatMap((lane) => lane.points),
    });
}

export function expectedOriginalMaps() {
    return {
        meters: originalMeterChanges,
        tempo: originalTempoChanges,
        automationPoints: originalAutomationBeats.map((beat) => ({
            beat,
            value: beat / 20,
            curve: 'linear',
            tension: 0,
        })),
    };
}
