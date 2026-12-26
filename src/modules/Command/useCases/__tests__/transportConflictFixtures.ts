import { expect } from 'vitest';

import { defaultTransportState, transportStore } from '#/modules/Transport/stores';

import { type Slice1DivergedFixture } from './drumPreviewBranchConflictFixtures';

function snapshotTransport() {
    return transportStore.value ? structuredClone(transportStore.value) : null;
}

function restoreTransport(saved: typeof transportStore.value) {
    transportStore.set(saved ?? defaultTransportState);
}

function createTransportFixture(
    title: string,
    actionType: Slice1DivergedFixture['actionType'],
    seed: Partial<typeof defaultTransportState>,
    action: NonNullable<Slice1DivergedFixture['divergedAction']>
): Slice1DivergedFixture {
    let saved: typeof transportStore.value = null;
    let seeded: typeof transportStore.value = null;
    return {
        title,
        actionType,
        createDivergedAction: () => {
            saved = snapshotTransport();
            transportStore.set({ ...defaultTransportState, ...seed });
            seeded = snapshotTransport();
            return action;
        },
        verifyRefusalNonEffects: () => {
            expect(transportStore.value).toEqual(seeded);
        },
        cleanup: () => {
            restoreTransport(saved);
            saved = null;
            seeded = null;
        },
    };
}

export const TRANSPORT_CONFLICT_FIXTURES: readonly Slice1DivergedFixture[] = [
    createTransportFixture(
        'setMasterGain refuses when expectedPercent diverges from live master gain',
        'setMasterGain',
        { masterGain: 50 },
        { type: 'setMasterGain', payload: { gain: 0.8, expectedPercent: 80 } }
    ),
    createTransportFixture(
        'restoreMasterGain refuses when expectedPercent diverges from live master gain',
        'restoreMasterGain',
        { masterGain: 50 },
        { type: 'restoreMasterGain', payload: { expectedPercent: 65, replacementPercent: 80 } }
    ),
    createTransportFixture(
        'setTimeSignature refuses when expectedNumerator/expectedDenominator diverge from live meter',
        'setTimeSignature',
        { timeSignatureNumerator: 5, timeSignatureDenominator: 4 },
        {
            type: 'setTimeSignature',
            payload: { numerator: 4, denominator: 4, expectedNumerator: 7, expectedDenominator: 8 },
        }
    ),
    createTransportFixture(
        'restorePunchRegion refuses when expected endpoints diverge from live punch region',
        'restorePunchRegion',
        { punchInBeat: 4, punchOutBeat: 24 },
        {
            type: 'restorePunchRegion',
            payload: {
                expected: { punchInBeat: 4, punchOutBeat: 12 },
                replacement: { punchInBeat: 2, punchOutBeat: 8 },
            },
        }
    ),
    createTransportFixture(
        'setPunchEnabled refuses when expectedEnabled diverges from live punch state',
        'setPunchEnabled',
        { punchInEnabled: true, isPlaying: false, isRecording: false },
        { type: 'setPunchEnabled', payload: { enabled: false, expectedEnabled: false } }
    ),
    createTransportFixture(
        'setPunchEnabled refuses when transport is busy even if expectedEnabled matches',
        'setPunchEnabled',
        { punchInEnabled: false, isPlaying: true, isRecording: false },
        { type: 'setPunchEnabled', payload: { enabled: true, expectedEnabled: false } }
    ),
    createTransportFixture(
        'setLoopEnabled refuses when expectedEnabled diverges from live looping state',
        'setLoopEnabled',
        { loopStart: 0, loopEnd: 8, isLooping: true },
        { type: 'setLoopEnabled', payload: { enabled: true, expectedEnabled: false } }
    ),
    createTransportFixture(
        'setMetronomeVolume refuses when expectedVolume diverges from live metronome volume',
        'setMetronomeVolume',
        { metronomeVolume: 0.75 },
        { type: 'setMetronomeVolume', payload: { volume: 0.5, expectedVolume: 0.4 } }
    ),
    createTransportFixture(
        'setMetronomeEnabled refuses when expectedEnabled diverges from live metronome state',
        'setMetronomeEnabled',
        { metronomeEnabled: true },
        { type: 'setMetronomeEnabled', payload: { enabled: true, expectedEnabled: false } }
    ),
];
