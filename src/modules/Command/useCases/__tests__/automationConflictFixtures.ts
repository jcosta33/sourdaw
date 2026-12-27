import { expect } from 'vitest';

import { defaultTrackState, markerStore, trackStore } from '#/modules/Arrangement/stores';
import { createTrack, setTrackStoreState } from '#/modules/Arrangement/useCases';
import { type AutomationPointSnapshot } from '#/modules/Automation/events';
import { automationStore, modulationStore } from '#/modules/Automation/stores';
import { createAutomationLane } from '#/modules/Automation/useCases';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';
import { type AppAction } from '#/utils/handlerContract';

import { type Slice1DivergedFixture } from './drumPreviewBranchConflictFixtures';

const TRACK_ID = 'auto-conflict-track';
const BUS_ID = 'auto-conflict-bus';
const LANE_ID = 'auto-conflict-lane';
const SECTION_ID = 'auto-conflict-section';
const MOD_ID = 'auto-conflict-mod';

const BASE_POINTS: AutomationPointSnapshot[] = [
    { id: 'auto-pt-0', beat: 0, value: 0.2, curve: 'linear', tension: 0 },
    { id: 'auto-pt-1', beat: 2, value: 0.6, curve: 'linear', tension: 0 },
    { id: 'auto-pt-2', beat: 4, value: 0.8, curve: 'linear', tension: 0 },
];

const PEER_POINTS: AutomationPointSnapshot[] = [
    ...BASE_POINTS,
    { id: 'auto-pt-peer', beat: 6, value: 0.4, curve: 'linear', tension: 0 },
];

const BASE_MODULATOR = {
    id: MOD_ID,
    name: 'Conflict LFO',
    trackId: TRACK_ID,
    kind: 'lfo' as const,
    config: { kind: 'lfo' as const, waveform: 'sine' as const, rate: 1, sync: true, phase: 0, depth: 0.5 },
    mappings: [{ targetTrackId: TRACK_ID, targetDeviceId: 'dev-1', targetParamId: 'cutoff', amount: 0.3 }],
    enabled: true,
};

type Snapshot = {
    automation: typeof automationStore.value;
    modulation: typeof modulationStore.value;
    tracks: typeof trackStore.value;
    markers: typeof markerStore.value;
    transport: typeof transportStore.value;
};

function captureSnapshot(): Snapshot {
    return {
        automation: structuredClone(automationStore.value),
        modulation: structuredClone(modulationStore.value),
        tracks: structuredClone(trackStore.value),
        markers: structuredClone(markerStore.value),
        transport: structuredClone(transportStore.value),
    };
}

function restoreSnapshot(snapshot: Snapshot): void {
    automationStore.set(snapshot.automation ?? { lanes: [] });
    modulationStore.set(snapshot.modulation ?? { modulators: [] });
    setTrackStoreState(snapshot.tracks ?? { ...defaultTrackState, tracks: [] });
    markerStore.set(snapshot.markers ?? { markers: [], sections: [] });
    transportStore.set(snapshot.transport ?? defaultTransportState);
}

function seedAutomationWorld(): void {
    const audioTrack = {
        ...createTrack({ id: TRACK_ID, name: 'Lead', kind: 'audio', withoutDefaultDevice: true }),
        gain: 0.5,
        automationMode: 'read' as const,
        frozen: false,
        sends: [{ busId: BUS_ID, level: 0.5, preFader: false }],
    };
    const busTrack = {
        ...createTrack({ id: BUS_ID, name: 'Verb', kind: 'bus', withoutDefaultDevice: true }),
        gain: 0.5,
        automationMode: 'read' as const,
        frozen: false,
        sends: [],
    };
    setTrackStoreState({ ...defaultTrackState, tracks: [audioTrack, busTrack] });
    markerStore.set({
        markers: [],
        sections: [{ id: SECTION_ID, name: 'Chorus', startBeat: 8, endBeat: 16, color: '#ff0000' }],
    });
    transportStore.set({ ...defaultTransportState, timeSignatureNumerator: 4, timeSignatureDenominator: 4 });
    automationStore.set({
        lanes: [
            {
                ...createAutomationLane(TRACK_ID, 'gain', 'Gain'),
                id: LANE_ID,
                enabled: true,
                points: structuredClone(PEER_POINTS).map((point) => ({ ...point, curve: 'linear' as const })),
            },
        ],
    });
    modulationStore.set({ modulators: [structuredClone(BASE_MODULATOR)] });
}

function createFixture(title: string, actionType: string, action: AppAction, reason?: string): Slice1DivergedFixture {
    let saved: Snapshot | null = null;
    let seeded: Snapshot | null = null;
    return {
        title,
        actionType,
        reason,
        createDivergedAction: () => {
            saved = captureSnapshot();
            seedAutomationWorld();
            seeded = captureSnapshot();
            return action;
        },
        verifyRefusalNonEffects: () => {
            if (!seeded) {
                throw new Error(`Expected seeded snapshot for ${actionType}`);
            }
            expect(automationStore.value).toEqual(seeded.automation);
            expect(modulationStore.value).toEqual(seeded.modulation);
            expect(trackStore.value).toEqual(seeded.tracks);
            expect(markerStore.value).toEqual(seeded.markers);
            expect(transportStore.value).toEqual(seeded.transport);
        },
        cleanup: () => {
            if (saved) {
                restoreSnapshot(saved);
            }
            saved = null;
            seeded = null;
        },
    };
}

function createTransformFixture(
    actionType:
        | 'scaleAutomation'
        | 'stretchAutomation'
        | 'invertAutomation'
        | 'reverseAutomation'
        | 'thinAutomation'
        | 'quantizeAutomation',
    action: AppAction
): Slice1DivergedFixture {
    return createFixture(`${actionType} refuses when expectedPoints diverges from the live lane`, actionType, action);
}

const SEND_RANGE_PAYLOAD = {
    trackIds: [TRACK_ID],
    busId: BUS_ID,
    sectionName: 'Chorus',
    reductionDb: 3,
    busName: 'Verb',
    sectionId: SECTION_ID,
    startBeat: 8,
    endBeat: 16,
    expectedSends: [{ trackId: TRACK_ID, level: 0.9, preFader: false }],
    expectedSection: { name: 'Chorus', startBeat: 8, endBeat: 16 },
};

const SEND_RANGES_PAYLOAD = {
    trackIds: [TRACK_ID],
    busId: BUS_ID,
    sectionIds: [SECTION_ID],
    tailBars: 1,
    targetLevelDb: -6,
    busName: 'Verb',
    expectedTimeSignature: [4, 4] as [number, number],
    ranges: [{ sectionId: SECTION_ID, sectionName: 'Chorus', startBeat: 8, endBeat: 16, automationStartBeat: 12 }],
    expectedTracks: [
        {
            trackId: TRACK_ID,
            trackName: 'Lead',
            frozen: false,
            automationMode: 'read' as const,
            sendLevel: 0.9,
            sendPreFader: false,
        },
    ],
};

const TRACK_GAIN_RANGE_PAYLOAD = {
    trackIds: [BUS_ID],
    sectionName: 'Chorus',
    gainDb: 3,
    sectionId: SECTION_ID,
    startBeat: 8,
    endBeat: 16,
    expectedTracks: [{ trackId: BUS_ID, trackName: 'Verb', gain: 0.9, automationMode: 'read' as const, frozen: false }],
    expectedSection: { name: 'Chorus', startBeat: 8, endBeat: 16 },
};

export const AUTOMATION_CONFLICT_FIXTURES: readonly Slice1DivergedFixture[] = [
    createFixture(
        'addAutomationLane refuses a missing track target',
        'addAutomationLane',
        {
            type: 'addAutomationLane',
            payload: { trackId: 'missing-track', parameterId: 'gain', parameterName: 'Gain', laneId: 'new-lane' },
        },
        'Track is unavailable: missing-track'
    ),
    createFixture(
        'setAutomationLaneEnabled refuses when expectedEnabled diverges from live state',
        'setAutomationLaneEnabled',
        { type: 'setAutomationLaneEnabled', payload: { laneId: LANE_ID, enabled: false, expectedEnabled: false } }
    ),
    createFixture(
        'addAutomationPoint refuses an unavailable lane on a hydrated store',
        'addAutomationPoint',
        { type: 'addAutomationPoint', payload: { laneId: 'missing-lane', pointId: 'pt-x', beat: 2, value: 0.5 } },
        'Automation lane is unavailable: missing-lane'
    ),
    createFixture(
        'removeAutomationPoint refuses when expectedPoint diverges from the live point',
        'removeAutomationPoint',
        {
            type: 'removeAutomationPoint',
            payload: {
                laneId: LANE_ID,
                pointIndex: 1,
                pointId: 'auto-pt-1',
                expectedPoint: { ...BASE_POINTS[1]!, value: 0.1 },
            },
        }
    ),
    createTransformFixture('scaleAutomation', {
        type: 'scaleAutomation',
        payload: { laneId: LANE_ID, factor: 0.5, anchor: 0, expectedPoints: BASE_POINTS },
    }),
    createTransformFixture('stretchAutomation', {
        type: 'stretchAutomation',
        payload: { laneId: LANE_ID, factor: 2, anchorBeat: 0, expectedPoints: BASE_POINTS },
    }),
    createTransformFixture('invertAutomation', {
        type: 'invertAutomation',
        payload: { laneId: LANE_ID, expectedPoints: BASE_POINTS },
    }),
    createTransformFixture('reverseAutomation', {
        type: 'reverseAutomation',
        payload: { laneId: LANE_ID, expectedPoints: BASE_POINTS },
    }),
    createTransformFixture('thinAutomation', {
        type: 'thinAutomation',
        payload: { laneId: LANE_ID, tolerance: 0.1, expectedPoints: BASE_POINTS },
    }),
    createTransformFixture('quantizeAutomation', {
        type: 'quantizeAutomation',
        payload: { laneId: LANE_ID, gridSize: 1, expectedPoints: BASE_POINTS },
    }),
    createFixture('automateSendRange refuses when expectedSends diverges', 'automateSendRange', {
        type: 'automateSendRange',
        payload: SEND_RANGE_PAYLOAD,
    }),
    createFixture('removeSendAutomationRange refuses when target lanes do not match', 'removeSendAutomationRange', {
        type: 'removeSendAutomationRange',
        payload: SEND_RANGE_PAYLOAD,
    }),
    createFixture('automateSendRanges refuses when expectedTracks diverges', 'automateSendRanges', {
        type: 'automateSendRanges',
        payload: SEND_RANGES_PAYLOAD,
    }),
    createFixture('removeSendAutomationRanges refuses when target lanes do not match', 'removeSendAutomationRanges', {
        type: 'removeSendAutomationRanges',
        payload: SEND_RANGES_PAYLOAD,
    }),
    createFixture('automateTrackGainRange refuses when expectedTracks diverges', 'automateTrackGainRange', {
        type: 'automateTrackGainRange',
        payload: TRACK_GAIN_RANGE_PAYLOAD,
    }),
    createFixture(
        'removeTrackGainAutomationRange refuses when target lanes do not match',
        'removeTrackGainAutomationRange',
        { type: 'removeTrackGainAutomationRange', payload: TRACK_GAIN_RANGE_PAYLOAD }
    ),
    createFixture('addModulator refuses an already existing modulatorId', 'addModulator', {
        type: 'addModulator',
        payload: {
            modulatorId: MOD_ID,
            modulator: {
                name: 'Duplicate',
                trackId: TRACK_ID,
                kind: 'lfo',
                config: BASE_MODULATOR.config,
                mappings: [],
                enabled: true,
            },
        },
    }),
    createFixture('removeModulator refuses when expectedModulator diverges', 'removeModulator', {
        type: 'removeModulator',
        payload: { modulatorId: MOD_ID, expectedModulator: { ...BASE_MODULATOR, name: 'Stale name' } },
    }),
    createFixture('updateModulator refuses when expectedPatch diverges', 'updateModulator', {
        type: 'updateModulator',
        payload: { modulatorId: MOD_ID, patch: { name: 'Next' }, expectedPatch: { name: 'Stale name' } },
    }),
    createFixture('addMapping refuses when expectedAbsent is true and target exists', 'addMapping', {
        type: 'addMapping',
        payload: { modulatorId: MOD_ID, mapping: BASE_MODULATOR.mappings[0]!, expectedAbsent: true },
    }),
    createFixture('removeMapping refuses when expectedMapping diverges', 'removeMapping', {
        type: 'removeMapping',
        payload: {
            modulatorId: MOD_ID,
            target: { targetTrackId: TRACK_ID, targetDeviceId: 'dev-1', targetParamId: 'cutoff' },
            expectedMapping: { ...BASE_MODULATOR.mappings[0]!, amount: 0.99 },
        },
    }),
];
