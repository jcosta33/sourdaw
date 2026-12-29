import { describe, it, expect, vi, beforeEach } from 'vitest';

import { nextUp } from '#/helpers/__tests__/floatSteps';
import { CLIP_MAX_GAIN, FADER_MAX_GAIN } from '#/utils/audioLevelLaw';

import {
    RUNTIME_ACTION_OVERRIDE_PAYLOAD_KEYS,
    RUNTIME_ACTION_OVERRIDE_REQUIRED_PAYLOAD_KEYS,
    type RuntimeAction,
} from '../../models/RuntimeAction';
import { describeLevelRefusal } from '../describeLevelRefusal';
import { describeProposalValidationRefusal } from '../describeProposalValidationRefusal';
import { describeRejectedActions } from '../describeRejectedActions';
import { listRejectedActions } from '../listRejectedActions';
import { validateActions } from '../validateActions';

const { mockLogger } = vi.hoisted(() => ({
    mockLogger: {
        warn: vi.fn(),
        info: vi.fn(),
        error: vi.fn(),
        debug: vi.fn(),
    },
}));

const arrangementState = vi.hoisted(() => ({
    tracks: [
        { id: 'track-1', kind: 'audio' },
        { id: 'vca-1', kind: 'vca' },
    ],
}));

vi.mock('#/infra/logger/appLogger', () => ({
    logger: mockLogger,
}));

vi.mock('#/modules/Arrangement/stores', () => ({
    sanitizeTrackSnapshot: vi.fn(),
    readMusicalRangeInputs: vi.fn(() => []),
    resolveEligibleClipWriteTarget: vi.fn<typeof import('#/modules/Arrangement/stores').resolveEligibleClipWriteTarget>(
        () => ({ status: 'ineligible' })
    ),
    trackStore: {
        get value() {
            return { tracks: arrangementState.tracks, selectedTrackId: null };
        },
    },
    // Reached only transitively, through the Automation use-case barrel the
    // validator imports its gain-lane rule from. The validator never reads
    // either of these.
    markerStore: {
        get value() {
            return null;
        },
    },
    readMusicalRange: () => null,
    resolveEligibleDeviceWriteTarget: () => null,
    // Reached only transitively, through the Transport use-case barrel the payload
    // validator imports its timeline validators from. The validateActions path
    // these tests exercise never calls or reads any of these.
    activeRecordingRef: {
        current: [],
        capturedRootIdentity: null,
        startWrapCount: 0,
        startBeat: 0,
        startedLooping: false,
        passOrigins: new Map(),
        midiAdmissions: [],
        overdubTargets: [],
    },
    clipSelectionStore: {
        get value() {
            return null;
        },
    },
    takeLaneStore: {
        get value() {
            return null;
        },
    },
    soloModeStore: {
        get value() {
            return null;
        },
    },
    adjustmentLayerStore: {
        get value() {
            return null;
        },
    },
    gainEnvelopeStore: {
        get value() {
            return null;
        },
    },
    clampDeviceParamWrite: vi.fn(),
    clipHasActiveGainEnvelope: vi.fn(),
    deriveEffectiveAudibility: vi.fn(),
    deriveVcaMultiplier: vi.fn(),
    findActiveVcaTrack: vi.fn(),
    getGainEnvelopeSeries: vi.fn(),
    getHeldClips: vi.fn(),
    getTrackEligibility: vi.fn(),
    isFrozenTrackRefusingRecording: vi.fn(),
    readSoloPadWithholding: vi.fn(() => ({
        withheldPadTrackIds: new Set<string>(),
        withheldPadHostTrackIds: new Set<string>(),
    })),
    readSoloWithheldPadTrackIds: vi.fn(() => new Set<string>()),
    shouldCreateLiveTrackStrip: vi.fn(),
}));

describe('validateActions', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        arrangementState.tracks = [
            { id: 'track-1', kind: 'audio' },
            { id: 'vca-1', kind: 'vca' },
        ];
    });

    it('should filter unknown action types and log a warning', () => {
        const actions = [{ type: 'notARealAction' }] as unknown as RuntimeAction[];
        const result = validateActions(actions);

        expect(result).toEqual([]);
        expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('Unknown action type'));
    });

    it.each(['exportProject', 'leaveCollabSession', 'newProject', 'saveProject'] as const)(
        'should reject fire-and-forget action $type from AI admission',
        (type) => {
            const actions = [{ type }] as RuntimeAction[];

            expect(validateActions(actions)).toEqual([]);
            expect(mockLogger.warn).toHaveBeenCalledWith(`Unawaited AI action rejected: ${type}`);
        }
    );

    it('should reject the Command-only punch-region inverse as unavailable to AI', () => {
        const actions = [
            {
                type: 'restorePunchRegion',
                payload: {
                    expected: { punchInBeat: 20, punchOutBeat: 21 },
                    replacement: { punchInBeat: 4, punchOutBeat: 12 },
                },
            },
        ] as unknown as RuntimeAction[];

        expect(validateActions(actions)).toEqual([]);
        expect(mockLogger.warn).toHaveBeenCalledWith(
            expect.stringContaining('Unknown action type rejected: restorePunchRegion')
        );
    });

    it('should reject the Command-only clip loop-length inverse as unavailable to AI', () => {
        const actions = [
            {
                type: 'restoreClipLoopLength',
                payload: {
                    clipId: 'clip-1',
                    expected: { present: true, value: 2 },
                    replacement: { present: false, value: 0 },
                },
            },
        ] as unknown as RuntimeAction[];

        expect(validateActions(actions)).toEqual([]);
        expect(mockLogger.warn).toHaveBeenCalledWith(
            expect.stringContaining('Unknown action type rejected: restoreClipLoopLength')
        );
    });

    it('should reject the internal legacy VCA restoration action as unavailable to AI', () => {
        const actions = [
            { type: 'restoreLegacyVcaState', payload: { groups: [], trackMemberships: [] } },
        ] as unknown as RuntimeAction[];

        expect(validateActions(actions)).toEqual([]);
        expect(mockLogger.warn).toHaveBeenCalledWith(
            expect.stringContaining('Unknown action type rejected: restoreLegacyVcaState')
        );
    });

    it.each([
        { type: 'duplicateClip', payload: { clipId: 'clip-1', targetClipId: 'clip-2' } },
        { type: 'duplicateClipToNextBar', payload: { clipId: 'clip-1', targetClipId: 'clip-2' } },
        { type: 'addMarker', payload: { beat: 4, name: 'Verse', markerId: 'marker-1' } },
        { type: 'addSection', payload: { startBeat: 0, endBeat: 8, name: 'Verse', sectionId: 'section-1' } },
        {
            type: 'addAutomationLane',
            payload: { trackId: 'track-1', parameterId: 'gain', parameterName: 'Gain', laneId: 'lane-1' },
        },
        { type: 'extractGroove', payload: { clipId: 'clip-1', templateId: 'groove-1' } },
        { type: 'createCollabSession', payload: { name: 'Review', sessionId: 'session-1' } },
        {
            type: 'joinCollabSession',
            payload: { inviteString: 'invite', peerName: 'Mixer', sessionId: 'session-1' },
        },
        { type: 'setTrackVca', payload: { trackId: 'track-1', vcaTrackId: 'vca-1', expectedVcaTrackId: null } },
        { type: 'addChordEvent', payload: { beat: 0, root: 0, quality: 'major', eventId: 'chord-1' } },
    ] as const)('should reject payloads outside the initiating contract for $type', (action) => {
        expect(validateActions([action])).toEqual([]);
        expect(mockLogger.warn).toHaveBeenCalledWith(`Command-owned payload fields rejected for action ${action.type}`);

        const allowedKeys: readonly string[] = RUNTIME_ACTION_OVERRIDE_PAYLOAD_KEYS[action.type];
        const initiatingPayload = Object.fromEntries(
            Object.entries(action.payload).filter(([key]) => allowedKeys.includes(key))
        );
        for (const missingRequiredKey of RUNTIME_ACTION_OVERRIDE_REQUIRED_PAYLOAD_KEYS[action.type]) {
            const missingRequiredPayload = Object.fromEntries(
                Object.entries(initiatingPayload).filter(([key]) => key !== missingRequiredKey)
            );
            const missingRequiredAction = { ...action, payload: missingRequiredPayload };

            expect(validateActions([missingRequiredAction] as unknown as RuntimeAction[])).toEqual([]);
            expect(mockLogger.warn).toHaveBeenLastCalledWith(
                `Command-owned payload fields rejected for action ${action.type}`
            );
        }
    });

    it.each([
        { type: 'reverseClip', payload: { clipId: 'clip-1', reversedBufferId: 'buffer-supplied-by-the-model' } },
    ] as const)('should reject an application-owned id smuggled into $type', (action) => {
        // `materializeCommandApplicationIds` mints one of these only when the incoming
        // value is absent or empty, so a supplied one is taken verbatim: the reversed
        // buffer is cached under whatever key the model chose — colliding with an
        // existing buffer id — and the freeze guard trusts an identity it did not mint.
        expect(validateActions([action])).toEqual([]);
        expect(mockLogger.warn).toHaveBeenCalledWith(`Command-owned payload fields rejected for action ${action.type}`);
    });

    it.each([
        { type: 'unfreezeTrack', payload: { trackId: 'track-1' } },
        { type: 'reverseClip', payload: { clipId: 'clip-1' } },
    ] as const)('should keep the initiating $type payload the tool declaration exposes', (action) => {
        expect(validateActions([action])).toEqual([action]);
    });

    // Every field documented in `handlerContract.ts` as "AiRuntime payload validation
    // rejects this field" (or "these fields") is pinned here as one (action type,
    // application-owned field) pair. `hasOnlyInitiatingPayloadKeys` returns `true`
    // unconditionally for any action type absent from `RUNTIME_ACTION_OVERRIDE_PAYLOAD_KEYS`,
    // so a documented field with no map entry — or a map entry a maintainer widens to
    // include it — is otherwise invisible to this suite. A field added to the contract
    // without a matching row here has nowhere obvious to be pinned; removing the row
    // that excludes one of these fields reddens the case below instead of shipping quietly.
    const APPLICATION_OWNED_PAYLOAD_FIELDS = [
        {
            type: 'armTrack',
            field: 'midiInputTrackId',
            basePayload: { trackId: 'track-1', armed: true },
            value: 'midi-input-1',
        },
        {
            type: 'armTrack',
            field: 'expectedMidiInputTrackId',
            basePayload: { trackId: 'track-1', armed: true },
            value: 'midi-input-1',
        },
        {
            type: 'armTrack',
            field: 'midiInputOwnerId',
            basePayload: { trackId: 'track-1', armed: true },
            value: 'owner-1',
        },
        {
            type: 'armTrack',
            field: 'expectedMidiInputOwnerId',
            basePayload: { trackId: 'track-1', armed: true },
            value: 'owner-1',
        },
        { type: 'setTempo', field: 'tempoChangeId', basePayload: { bpm: 120 }, value: 'tempo-change-1' },
        { type: 'setTempo', field: 'expectedBpm', basePayload: { bpm: 120 }, value: 110 },
        {
            type: 'addClip',
            field: 'id',
            basePayload: { trackId: 'track-1', startBeat: 0, endBeat: 4, name: 'Clip' },
            value: 'clip-supplied-by-the-model',
        },
        {
            type: 'addClip',
            field: 'assetHash',
            basePayload: { trackId: 'track-1', startBeat: 0, endBeat: 4, name: 'Clip' },
            value: 'hash-1',
        },
        {
            type: 'addClip',
            field: 'isGhost',
            basePayload: { trackId: 'track-1', startBeat: 0, endBeat: 4, name: 'Clip' },
            value: true,
        },
        {
            type: 'addClip',
            field: 'audioOffsetBeats',
            basePayload: { trackId: 'track-1', startBeat: 0, endBeat: 4, name: 'Clip' },
            value: 1,
        },
        {
            type: 'addClip',
            field: 'midiOffsetBeats',
            basePayload: { trackId: 'track-1', startBeat: 0, endBeat: 4, name: 'Clip' },
            value: 1,
        },
        {
            type: 'addClip',
            field: 'fadeInBeats',
            basePayload: { trackId: 'track-1', startBeat: 0, endBeat: 4, name: 'Clip' },
            value: 1,
        },
        {
            type: 'addClip',
            field: 'fadeOutBeats',
            basePayload: { trackId: 'track-1', startBeat: 0, endBeat: 4, name: 'Clip' },
            value: 1,
        },
        {
            type: 'addClip',
            field: 'gain',
            basePayload: { trackId: 'track-1', startBeat: 0, endBeat: 4, name: 'Clip' },
            value: 1,
        },
        {
            type: 'addClip',
            field: 'color',
            basePayload: { trackId: 'track-1', startBeat: 0, endBeat: 4, name: 'Clip' },
            value: '#ffffff',
        },
        {
            type: 'addClip',
            field: 'locked',
            basePayload: { trackId: 'track-1', startBeat: 0, endBeat: 4, name: 'Clip' },
            value: true,
        },
        {
            type: 'setClipFade',
            field: 'expectedFadeInBeats',
            basePayload: { clipId: 'clip-1', fadeInBeats: 0, fadeOutBeats: 0 },
            value: 1,
        },
        {
            type: 'setClipFade',
            field: 'expectedFadeOutBeats',
            basePayload: { clipId: 'clip-1', fadeInBeats: 0, fadeOutBeats: 0 },
            value: 1,
        },
        {
            type: 'setClipGain',
            field: 'expectedGain',
            basePayload: { clipId: 'clip-1', gain: 1 },
            value: 0.5,
        },
        {
            type: 'setPunchEnabled',
            field: 'expectedEnabled',
            basePayload: { enabled: true },
            value: false,
        },
        {
            type: 'deleteTime',
            field: 'replayPlan',
            basePayload: { startBeat: 0, endBeat: 4 },
            value: {
                version: 1,
                operation: { type: 'delete', startBeat: 0, endBeat: 4 },
                clips: [],
                midi: { version: 1, notes: [] },
            },
        },
        {
            type: 'duplicateTimeRange',
            field: 'replayPlan',
            basePayload: { startBeat: 0, endBeat: 4 },
            value: {
                version: 1,
                operation: { type: 'duplicate', startBeat: 0, endBeat: 4 },
                clips: [],
                midi: { version: 1, notes: [] },
            },
        },
    ] as const;

    it.each(APPLICATION_OWNED_PAYLOAD_FIELDS)(
        'drops $type carrying the application-owned $field and keeps it without $field',
        ({ type, field, basePayload, value }) => {
            const withField = { type, payload: { ...basePayload, [field]: value } } as unknown as RuntimeAction;
            const withoutField = { type, payload: basePayload } as unknown as RuntimeAction;

            expect(validateActions([withField])).toEqual([]);
            expect(mockLogger.warn).toHaveBeenLastCalledWith(
                `Command-owned payload fields rejected for action ${type}`
            );

            expect(validateActions([withoutField])).toEqual([withoutField]);
        }
    );

    it('should reject hidden and symbol payload fields', () => {
        const hiddenPayload = Object.defineProperty({ clipId: 'clip-1' }, 'targetClipId', { value: 'clip-2' });
        const symbolPayload = { clipId: 'clip-1', [Symbol('targetClipId')]: 'clip-2' };
        const actions = [
            { type: 'duplicateClip', payload: hiddenPayload },
            { type: 'duplicateClip', payload: symbolPayload },
        ] as unknown as RuntimeAction[];

        expect(validateActions(actions)).toEqual([]);
        expect(mockLogger.warn).toHaveBeenCalledTimes(2);
    });

    it('should reject invalid setTempo bpm', () => {
        const actions = [{ type: 'setTempo', payload: { bpm: 5 } }] as unknown as RuntimeAction[];
        expect(validateActions(actions)).toEqual([]);
        expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('Invalid payload for action setTempo'));
    });

    it('should keep valid actions', () => {
        const valid = [{ type: 'setTempo', payload: { bpm: 120 } }] as unknown as RuntimeAction[];
        expect(validateActions(valid)).toEqual(valid);
    });

    const unavailableVcaActions: RuntimeAction[] = [
        { type: 'setTrackVca', payload: { trackId: 'missing-track', vcaTrackId: 'vca-1' } },
        { type: 'setTrackVca', payload: { trackId: 'track-1', vcaTrackId: 'missing-vca' } },
        { type: 'setTrackVca', payload: { trackId: 'vca-1', vcaTrackId: 'vca-1' } },
        { type: 'setTrackVca', payload: { trackId: 'track-1', vcaTrackId: 'track-1' } },
    ];

    it.each(unavailableVcaActions)('should reject unavailable VCA identities for $type', (action) => {
        expect(validateActions([action])).toEqual([]);
        expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('Unavailable target for action'));
    });

    it('should retain structurally valid VCA actions when every identity is available', () => {
        const actions: RuntimeAction[] = [
            { type: 'setTrackVca', payload: { trackId: 'track-1', vcaTrackId: 'vca-1' } },
            { type: 'setTrackVca', payload: { trackId: 'track-1', vcaTrackId: null } },
            { type: 'setTrackGain', payload: { trackId: 'vca-1', gain: 0.75 } },
        ];

        expect(validateActions(actions)).toEqual(actions);
    });

    it('should preserve quantizeNotes and transposeNotes with noteIds', () => {
        const actions: RuntimeAction[] = [
            { type: 'quantizeNotes', payload: { clipId: 'clip-1', gridSize: 0.25, noteIds: ['n1', 'n2'] } },
            { type: 'transposeNotes', payload: { clipId: 'clip-1', semitones: 5, noteIds: ['n1'] } },
        ];

        expect(validateActions(actions)).toEqual(actions);
    });
});

describe('naming why a level request was refused', () => {
    const CEILING_6 = "9.5 dB is above this control's ceiling of 6.0 dB.";

    it.each<{ label: string; action: RuntimeAction; reason: string | null }>([
        {
            label: 'a linear track gain above the fader ceiling',
            action: { type: 'setTrackGain', payload: { trackId: 'track-1', gain: 3 } },
            reason: CEILING_6,
        },
        {
            label: 'a linear master gain above the fader ceiling',
            action: { type: 'setMasterGain', payload: { gain: 3 } },
            reason: CEILING_6,
        },
        {
            label: 'a track gain in dB above the ceiling',
            action: { type: 'setTrackGain', payload: { trackId: 'track-1', gainDb: 9.5 } },
            reason: CEILING_6,
        },
        {
            label: 'a track gain in dB below the floor',
            action: { type: 'setTrackGain', payload: { trackId: 'track-1', gainDb: -70 } },
            reason: "-70.0 dB is below this control's floor of -60.0 dB.",
        },
        {
            label: 'a send level in dB above its unity ceiling',
            action: { type: 'setSend', payload: { trackId: 'track-1', busId: 'bus-1', levelDb: 3 } },
            reason: "3.0 dB is above this control's ceiling of 0.0 dB.",
        },
        {
            label: 'a linear send level above unity',
            action: { type: 'addSend', payload: { trackId: 'track-1', busId: 'bus-1', level: 2 } },
            reason: "6.0 dB is above this control's ceiling of 0.0 dB.",
        },
        {
            label: 'a metronome volume in dB above its ceiling',
            action: { type: 'setMetronomeVolume', payload: { volumeDb: 3 } },
            reason: "3.0 dB is above this control's ceiling of 0.0 dB.",
        },
        {
            label: 'a clip gain in dB above the clip ceiling',
            action: { type: 'setClipGain', payload: { clipId: 'clip-1', gainDb: 12 } },
            reason: "12.0 dB is above this control's ceiling of 6.02 dB.",
        },
        {
            label: 'an out-of-range level beside another invalid field',
            action: { type: 'setTrackGain', payload: { trackId: '', gainDb: 9.5 } },
            reason: CEILING_6,
        },
        {
            label: 'a linear clip gain above the clip ceiling',
            action: { type: 'setClipGain', payload: { clipId: 'clip-1', gain: CLIP_MAX_GAIN + 0.01 } },
            reason: "6.1 dB is above this control's ceiling of 6.02 dB.",
        },
        {
            label: 'a linear metronome volume above unity',
            action: { type: 'setMetronomeVolume', payload: { volume: 1.1 } },
            reason: "0.8 dB is above this control's ceiling of 0.0 dB.",
        },
        {
            label: 'a non-finite linear track gain',
            action: { type: 'setTrackGain', payload: { trackId: 'track-1', gain: Infinity } },
            reason: null,
        },
        {
            label: 'a non-finite track gain in dB',
            action: { type: 'setTrackGain', payload: { trackId: 'track-1', gainDb: Infinity } },
            reason: null,
        },
        {
            label: 'a linear track gain one ulp above the fader maximum',
            action: { type: 'setTrackGain', payload: { trackId: 'track-1', gain: nextUp(FADER_MAX_GAIN) } },
            reason: "A level just above this control's ceiling of 6.0 dB.",
        },
        {
            label: 'a linear track gain exactly at the fader maximum',
            action: { type: 'setTrackGain', payload: { trackId: 'track-1', gain: FADER_MAX_GAIN } },
            reason: null,
        },
        {
            label: 'an in-range send level on a send from a track to itself',
            action: { type: 'setSend', payload: { trackId: 'track-1', busId: 'track-1', levelDb: -3 } },
            reason: null,
        },
        {
            label: 'a level stated in two forms',
            action: { type: 'setTrackGain', payload: { trackId: 'track-1', gain: 3, gainDb: 3 } },
            reason: null,
        },
        {
            label: 'a relative change beyond the delta bound',
            action: { type: 'setTrackGain', payload: { trackId: 'track-1', deltaDb: 90 } },
            reason: 'A relative change of +90.0 dB exceeds the ±60 dB limit on a single command.',
        },
        {
            label: 'a positive relative track gain change above the delta bound',
            action: { type: 'setTrackGain', payload: { trackId: 'track-1', deltaDb: 62 } },
            reason: 'A relative change of +62.0 dB exceeds the ±60 dB limit on a single command.',
        },
        {
            label: 'a negative relative track gain change below the delta bound',
            action: { type: 'setTrackGain', payload: { trackId: 'track-1', deltaDb: -61 } },
            reason: 'A relative change of -61.0 dB exceeds the ±60 dB limit on a single command.',
        },
        {
            label: 'a relative track gain change slightly above the delta bound',
            action: { type: 'setTrackGain', payload: { trackId: 'track-1', deltaDb: 60.005 } },
            reason: 'A relative change of +60.01 dB exceeds the ±60 dB limit on a single command.',
        },
        {
            label: 'a relative track gain change one ulp above the positive delta bound',
            action: { type: 'setTrackGain', payload: { trackId: 'track-1', deltaDb: nextUp(60) } },
            reason: 'A relative change just above +60 dB exceeds the ±60 dB limit on a single command.',
        },
        {
            label: 'a relative track gain change one ulp below the negative delta bound',
            action: { type: 'setTrackGain', payload: { trackId: 'track-1', deltaDb: -nextUp(60) } },
            reason: 'A relative change just below -60 dB exceeds the ±60 dB limit on a single command.',
        },
        {
            label: 'a relative track gain change exactly at the positive delta bound',
            action: { type: 'setTrackGain', payload: { trackId: 'track-1', deltaDb: 60 } },
            reason: null,
        },
        {
            label: 'a relative track gain change exactly at the negative delta bound',
            action: { type: 'setTrackGain', payload: { trackId: 'track-1', deltaDb: -60 } },
            reason: null,
        },
        {
            label: 'a non-finite relative track gain change',
            action: { type: 'setTrackGain', payload: { trackId: 'track-1', deltaDb: Infinity } },
            reason: null,
        },
        {
            label: 'a relative track gain change beyond the delta bound beside another invalid field',
            action: { type: 'setTrackGain', payload: { trackId: '', deltaDb: 62 } },
            reason: 'A relative change of +62.0 dB exceeds the ±60 dB limit on a single command.',
        },
        {
            label: 'a relative send level change beyond the delta bound',
            action: { type: 'setSend', payload: { trackId: 'track-1', busId: 'bus-1', deltaDb: 62 } },
            reason: 'A relative change of +62.0 dB exceeds the ±60 dB limit on a single command.',
        },
        {
            label: 'an action that carries no level',
            action: { type: 'setTrackPan', payload: { trackId: 'track-1', pan: 80 } },
            reason: null,
        },
    ])('describes $label', ({ action, reason }) => {
        expect(describeLevelRefusal(action)).toBe(reason);
    });

    it('names the refused level by action type and leaves other rejections as the bare type', () => {
        const refusedLevel: RuntimeAction = { type: 'setTrackGain', payload: { trackId: 'track-1', gain: 3 } };
        const otherInvalid: RuntimeAction = { type: 'setTrackPan', payload: { trackId: 'track-1', pan: 80 } };
        const fine: RuntimeAction = { type: 'setTrackGain', payload: { trackId: 'track-1', gain: 0.5 } };
        const actions = [refusedLevel, otherInvalid, fine];

        const rejected = listRejectedActions(actions, validateActions(actions));

        expect(rejected).toEqual([
            { type: 'setTrackGain', reason: CEILING_6 },
            { type: 'setTrackPan', reason: null },
        ]);
        expect(describeRejectedActions(rejected)).toBe(
            "setTrackGain: 9.5 dB is above this control's ceiling of 6.0 dB, setTrackPan"
        );
    });

    it('joins a reason that ends in a period and a bare type without doubled punctuation', () => {
        const described = describeRejectedActions([
            { type: 'setTrackGain', reason: CEILING_6 },
            { type: 'setClipGain', reason: null },
        ]);

        expect(described).toBe("setTrackGain: 9.5 dB is above this control's ceiling of 6.0 dB, setClipGain");
    });

    it('lists nothing when every action survives validation', () => {
        const actions: RuntimeAction[] = [{ type: 'setTrackGain', payload: { trackId: 'track-1', gain: 0.5 } }];

        expect(listRejectedActions(actions, validateActions(actions))).toEqual([]);
    });

    it('ends a single named level reason with a period', () => {
        expect(
            describeProposalValidationRefusal([
                { type: 'setTrackGain', reason: "6.1 dB is above this control's ceiling of 6.0 dB." },
            ])
        ).toBe(
            "The proposal list failed runtime validation. setTrackGain: 6.1 dB is above this control's ceiling of 6.0 dB."
        );
    });

    it('lists a bare rejected type beside a named one and ends with a period', () => {
        expect(
            describeProposalValidationRefusal([
                { type: 'setTrackGain', reason: "6.1 dB is above this control's ceiling of 6.0 dB." },
                { type: 'setTrackPan', reason: null },
            ])
        ).toBe(
            "The proposal list failed runtime validation. setTrackGain: 6.1 dB is above this control's ceiling of 6.0 dB, setTrackPan."
        );
    });

    it('surfaces the relative delta limit through rejection listing and proposal validation refusal', () => {
        const actions: RuntimeAction[] = [{ type: 'setTrackGain', payload: { trackId: 'track-1', deltaDb: 62 } }];
        const expectedReason = 'A relative change of +62.0 dB exceeds the ±60 dB limit on a single command.';

        const rejected = listRejectedActions(actions, validateActions(actions));

        expect(rejected).toEqual([{ type: 'setTrackGain', reason: expectedReason }]);
        expect(describeRejectedActions(rejected)).toBe(
            'setTrackGain: A relative change of +62.0 dB exceeds the ±60 dB limit on a single command'
        );
        expect(describeProposalValidationRefusal(rejected)).toBe(
            'The proposal list failed runtime validation. setTrackGain: A relative change of +62.0 dB exceeds the ±60 dB limit on a single command.'
        );
    });

    it('keeps the base sentence when no rejection carries a reason', () => {
        expect(describeProposalValidationRefusal([{ type: 'setTrackPan', reason: null }])).toBe(
            'The proposal list failed runtime validation.'
        );
    });
});
