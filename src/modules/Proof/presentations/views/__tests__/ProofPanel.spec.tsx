import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';

import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { createTrack, persistDevicePatch } from '#/modules/Arrangement/useCases';
import { updateDeviceParam } from '#/modules/AudioEngine/useCases';
import { executeUserAppAction, executeUserAppActionBatch } from '#/modules/Command/useCases';

import { getProofPatchSnapshot, type ProofTarget } from '../../../models/ProofPatch';
import { getProofPatchParameterValues } from '../../../services/getProofPatchParameterValues';
import {
    proofStore,
    getProofState,
    updateProofMeters,
    type ProofMeterData,
    type ProofState,
} from '../../../stores/proofStore';
import { prepareProofPatchSelection } from '../../../useCases/prepareProofPatchSelection';
import { bridges, type ProofAudioBridge } from '../../../useCases/proofParamBridge/helpers';
import { loadProofPatchWithAudio } from '../../../useCases/proofParamBridge/loadProofPatchWithAudio';
import { proofParamCommit } from '../../../useCases/proofParamBridge/proofParamCommit';
import { proofLimiterCeilingProjection } from '../../../useCases/proofParamBridge/reconcileProofLimiterCeiling';
import { proofPatchProjection } from '../../../useCases/proofParamBridge/reconcileProofPatch';
import { PROOF_PRESETS } from '../../../useCases/proofPresets';
import { eqFreqToX, eqGainToY } from '../../helpers/proofEqResponseMath';
import { ProofPanel } from '../ProofPanel';

// getAudioSampleRate reads the live AudioContext, which jsdom does not provide.
// Mock it so the latency readout assertion can pin a known, non-44100 rate.
// getAudioSampleRate, getDeviceOutputNode, and isEngineAudioAvailable are wired
// spies; the other AudioEngine keys listed in the mock are unread graph-coverage
// stubs (`vi.fn()`).
const sampleRateMock = vi.fn<() => number>(() => 48_000);
const committedProjectPatches = new Map<string, Record<string, number>>();
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/AudioEngine/useCases')>();
    return {
        ...actual,
        readSoloWithheldPadIndexes: actual.readSoloWithheldPadIndexes,
        initializeRetiredCrumbsFromSnapshot: vi.fn(),
        engineParameterAdmissionRegistry: actual.engineParameterAdmissionRegistry,
        setTrackVcaMultiplier: vi.fn(),
        isNativeProgrammeOutputOwned: () => false,
        requestNativeLiveClipMove: vi.fn(),
        captureLiveClapAuxReturnRemoval: vi.fn(() => null),
        clearParkedNativeClapAuxReturn: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
        resolveStoredControllerHosting: actual.resolveStoredControllerHosting,
        engineSampleRateOf: vi.fn((): number | null => null),
        acceptsSidechainInput: actual.acceptsSidechainInput,
        getSidechainTargetCapability: actual.getSidechainTargetCapability,
        findPadOutputHost: actual.findPadOutputHost,
        hasPadOutputHost: actual.hasPadOutputHost,
        hostsPadOutputs: actual.hostsPadOutputs,
        findMidiTransformDevice: actual.findMidiTransformDevice,
        isMidiTransformDevice: actual.isMidiTransformDevice,
        commitPitchEdit: vi.fn(),
        captureOfflineRenderSessionSource: vi.fn(() => {
            throw new Error('Unexpected selection render capture in this fixture');
        }),
        describeSubgraphPrintInput: vi.fn(),
        readLiveOfflineRenderProjectModels: vi.fn(),
        readLiveOfflineRenderSessionModels: vi.fn(),
        selectSubgraphPrintInput: vi.fn(),
        subgraphPrintInputsMatch: vi.fn(() => true),
        subscribeSubgraphPrintInputStores: vi.fn(() => () => undefined),
        openCachedAudioBufferHold: vi.fn(() => {
            throw new Error('Unexpected audio buffer residency hold in this fixture');
        }),
        captureOfflineRenderProjectSource: vi.fn(() => {
            throw new Error('Unexpected selection render capture in this fixture');
        }),
        captureOfflineRenderRuntimeInput: vi.fn(() => {
            throw new Error('Unexpected selection render capture in this fixture');
        }),
        builtinSynthVoice: { read: vi.fn() },
        rearmCommittedTrackInputMonitoring: vi.fn(async () => undefined),
        reconcileAutoInputMonitoring: vi.fn(),
        stopTrackInputMonitoring: vi.fn(),

        startFaustNote: vi.fn(),
        takesCarriedNativeNotes: vi.fn(() => false),
        writeNativeBuiltinParameters: vi.fn(),
        mirrorDeviceChainDelta: vi.fn(() => Promise.resolve({ outcome: 'skipped', reason: 'no session' })),
        projectsToDifferentNativeBank: vi.fn(() => false),
        nativeLiveGraphSessionSplice: vi.fn(() => Promise.resolve({ outcome: 'skipped', reason: 'no session' })),
        discardDecodedAudioFile: vi.fn(),
        getAudioSampleRate: () => sampleRateMock(),
        getDeviceOutputNode: () => null,
        isEngineAudioAvailable: () => true,
        addMidiFxToStrip: vi.fn(),
        analyzePitchForClip: vi.fn(),
        applyNoteExpression: vi.fn(),
        applyRuntimeGraphDelta: vi.fn(),
        AudioEngineToken: {},
        readAudioEngine: vi.fn(),
        cacheAudioBuffer: vi.fn(),
        clearReportedLatency: vi.fn(),
        createRuntimeGraphTopologyFingerprint: vi.fn(),
        decodeAudioFile: vi.fn(),
        ensureBusStrip: vi.fn(),
        garbageCollectCachedAudioBuffersByAge: vi.fn(),
        garbageCollectCachedAudioBuffersBySize: vi.fn(),
        garbageCollectFreezeAudioBuffers: vi.fn(),
        getAudioContext: vi.fn(),
        captureDeviceParameterRuntimeWriteAuthority: () => ({
            owner: Symbol(),
            canCommit: () => true,
            isCurrent: () => true,
            release: () => undefined,
        }),
        getCachedAudioBuffer: vi.fn(),
        restoreUnpinnedAudioBuffersFromIdb: vi.fn(),
        holdAudioBufferForSession: vi.fn(),
        getCompensationDelay: vi.fn(),
        getMixLatencySeconds: vi.fn(),
        getDefaultBendRangeSemitones: vi.fn(),
        getDeviceChainTailSeconds: vi.fn(),
        getFrozenTrackPrintedLatency: vi.fn(() => 0),
        getEngineState: vi.fn(),
        getFactoryDrumKitByIndex: vi.fn(),
        getRuntimeGraphRevision: vi.fn(),
        getTrackStrip: vi.fn(),
        initializeTrackStripFromSnapshot: vi.fn(),
        matchesRuntimeDeviceChainTopology: vi.fn(),
        removeBusStrip: vi.fn(),
        removeMidiFxFromStrip: vi.fn(),
        removeSend: vi.fn(),
        removeTrackStrip: vi.fn(),
        deactivateTrackStrip: vi.fn(),
        renderTrackSubgraphOffline: vi.fn(),
        reportLatency: vi.fn(),
        resolveToasterPadBinding: vi.fn(),
        setBusGain: vi.fn(),
        setSend: vi.fn(),
        setTrackGain: vi.fn(),
        setTrackMute: vi.fn(),
        setTrackOutput: vi.fn(),
        setTrackPan: vi.fn(),
        setTrackSoloGate: vi.fn(),
        startInputMonitoring: vi.fn(),
        stopInputMonitoring: vi.fn(),
        unwireSidechainRoute: vi.fn(),
        updateDeviceBypass: vi.fn(),
        updateDeviceParam: vi.fn(),
        updateDevicePatch: vi.fn(),
        updateMidiFxBypass: vi.fn(),
        updateMidiFxParam: vi.fn(),
        wireSidechainRoute: vi.fn(),
        isDeviceCarriedByNativeSession: () => false,
        sendNativeLiveMidiChannel: () => Promise.resolve(true),
        releaseNativeLiveHolds: () => Promise.resolve(),
        discardNativeLiveHoldReleases: () => Promise.resolve(),
        sendNativeLiveMidiControl: () => Promise.resolve(true),
        sendNativeLiveMidiNote: () => Promise.resolve(true),
        isBuiltinSynthDevice: actual.isBuiltinSynthDevice,
        isBypassedNoteReceiver: actual.isBypassedNoteReceiver,
        isDrumDevice: actual.isDrumDevice,
        resolveDrumKitBy: actual.resolveDrumKitBy,
        resolveDrumKitOutputGain: actual.resolveDrumKitOutputGain,
        resolveDrumKitVoice: actual.resolveDrumKitVoice,
        resolveLiveNoteControls: actual.resolveLiveNoteControls,
        resolveNoteReceivingInstrument: actual.resolveNoteReceivingInstrument,
    };
});

// Spied, not replaced: the panel calls it once per render of its own body, so
// it is the measurement of "did the whole desk re-render" for the meter-frame
// isolation test.
vi.mock('../../../models/ProofPatch', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../models/ProofPatch')>();
    return { ...actual, getProofPatchSnapshot: vi.fn(actual.getProofPatchSnapshot) };
});

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    persistDevicePatch: vi.fn(),
    // This view fixture has a synthetic track but no raw document owner.
    captureDevicePatchCommitValidation: () => ({ matchesCommittedParameters: () => true }),
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: vi.fn(),
    executeUserAppActionBatch: vi.fn(),
}));

vi.mock('../../../useCases/prepareProofPatchSelection', () => ({
    prepareProofPatchSelection: vi.fn(() => () => undefined),
}));

// resolveEligibleDeviceWriteTarget quarantines
// device writes for missing/ineligible owners — open the gate for the panel's
// synthetic devices, which have no real track owner in this isolated view test.
vi.mock('#/modules/Arrangement/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/stores')>()),
    resolveEligibleDeviceWriteTarget: vi.fn((deviceId: string) => ({
        status: 'eligible' as const,
        trackId: 'track-1',
        deviceId,
    })),
}));

const DEVICE_ID = 'proof-test-device';
const OTHER_DEVICE_ID = 'proof-test-device-b';

type RotaryEndGesture = (knob: HTMLElement, unmount: () => void) => void;

const EQ_ROTARY_ENDINGS: Array<readonly [string, RotaryEndGesture]> = [
    ['pointerup', (knob: HTMLElement, _unmount: () => void) => fireEvent.pointerUp(knob, { pointerId: 16 })],
    ['pointercancel', (knob: HTMLElement, _unmount: () => void) => fireEvent.pointerCancel(knob, { pointerId: 16 })],
    [
        'lost pointer capture',
        (knob: HTMLElement, _unmount: () => void) => fireEvent.lostPointerCapture(knob, { pointerId: 16 }),
    ],
    ['unmount', (_knob: HTMLElement, unmount: () => void) => unmount()],
];

const EQ_ROTARY_REPLACEMENT_CASES = EQ_ROTARY_ENDINGS.flatMap(([end, endGesture]) => [
    ['frequency', end, 0, endGesture] as const,
    ['gain', end, 1, endGesture] as const,
    ['Q', end, 2, endGesture] as const,
]);

type GestureEnding = (element: HTMLElement, pointerId: number, unmount: () => void) => void;

const CURVE_KNOB_ENDINGS: Array<readonly [string, GestureEnding]> = [
    ['pointerup', (element, pointerId) => fireEvent.pointerUp(element, { pointerId })],
    ['pointercancel', (element, pointerId) => fireEvent.pointerCancel(element, { pointerId })],
    ['lost pointer capture', (element, pointerId) => fireEvent.lostPointerCapture(element, { pointerId })],
    ['unmount', (_element, _pointerId, unmount) => unmount()],
];

const CURVE_KNOB_OVERLAP_CASES = CURVE_KNOB_ENDINGS.flatMap(([end, endGesture]) =>
    (['frequency', 'gain'] as const).flatMap((field) =>
        (['curve', 'knob'] as const).map((winner) => [field, winner, end, endGesture] as const)
    )
);

type ProofRotaryShape = readonly [
    label: string,
    uiLevel: ProofState['uiLevel'],
    slider: string,
    replacement: (patch: ProofState['patch']) => ProofState['patch'],
];

const replaceProofPatch = (label: string, patch: ProofState['patch']): ProofState['patch'] => ({
    ...patch,
    name: `replacement-${label}`,
    presetId: `replacement-${label}`,
});

const PROOF_ROTARY_SHAPES: readonly ProofRotaryShape[] = [
    ['scalar', 3, 'Limiter release', (patch) => replaceProofPatch('scalar', patch)],
    ['indexed band', 3, 'Dynamics Sub threshold', (patch) => replaceProofPatch('indexed-band', patch)],
    ['top-level panel', 1, 'Master limiter ceiling', (patch) => replaceProofPatch('top-level-panel', patch)],
    ['route', 4, 'Output gain', (patch) => replaceProofPatch('route', patch)],
];

const PROOF_ROTARY_REPLACEMENT_CASES = EQ_ROTARY_ENDINGS.flatMap(([end, endGesture]) =>
    PROOF_ROTARY_SHAPES.map(
        ([shape, uiLevel, slider, replacement]) => [shape, end, uiLevel, slider, replacement, endGesture] as const
    )
);

/**
 * One overshoot, every delivery target. The full sentence is asserted because
 * the defect was in the words: a target no platform normalizes was announced as
 * one that does, naming the raw target id as if it were a platform.
 */
const ALERT_INTEGRATED_LUFS = -4;

type LoudnessAlertCase = {
    target: ProofTarget;
    targetLufs: number;
    message: string;
    advice: string;
};

const LOUDNESS_ALERT_CASES: readonly LoudnessAlertCase[] = [
    {
        target: 'streaming',
        targetLufs: -14,
        message: 'Your master at -4.0 LUFS will be turned down by 10.0 dB on streaming platforms.',
        advice: 'Consider targeting -14 LUFS.',
    },
    {
        // A tighter self-imposed streaming target does not change what the
        // platform does: the turn-down is measured against the platform's own
        // normalization loudness, never against the user's chosen number.
        target: 'streaming',
        targetLufs: -20,
        message: 'Your master at -4.0 LUFS will be turned down by 10.0 dB on streaming platforms.',
        advice: 'Consider targeting -20 LUFS.',
    },
    {
        target: 'podcast',
        targetLufs: -16,
        message: 'Your master at -4.0 LUFS will be turned down by 12.0 dB on podcast platforms.',
        advice: 'Consider targeting -16 LUFS.',
    },
    {
        target: 'broadcast',
        targetLufs: -23,
        message: 'Your master at -4.0 LUFS will be turned down by 19.0 dB for EBU R128 broadcast delivery.',
        advice: 'Consider targeting -23 LUFS.',
    },
    {
        target: 'cd',
        targetLufs: -9,
        message:
            'Your master at -4.0 LUFS is 5.0 dB above your CD target, which no platform normalizes. Streaming platforms would still turn it down by 10.0 dB.',
        advice: 'Consider targeting -9 LUFS.',
    },
    {
        target: 'club',
        targetLufs: -6,
        message:
            'Your master at -4.0 LUFS is 2.0 dB above your Club / DJ target, which no platform normalizes. Streaming platforms would still turn it down by 10.0 dB.',
        advice: 'Consider targeting -6 LUFS.',
    },
    {
        // A saved custom target the panel must read back, not substitute.
        target: 'custom',
        targetLufs: -18,
        message:
            'Your master at -4.0 LUFS is 14.0 dB above your custom target, which no platform normalizes. Streaming platforms would still turn it down by 10.0 dB.',
        advice: 'Consider targeting -18 LUFS.',
    },
];

/** One engine meter frame, as the poll delivers it. */
const METER_FRAME: ProofMeterData = {
    inputLufs: -6.5,
    outputLufs: -7.5,
    outputStLufs: -8.5,
    integratedLufs: -9.5,
    truePeakDb: -1.5,
    lra: 4.5,
    correlation: 0.75,
    limiterGrDb: -2.5,
    dynGr: [-1, -2, -3, -4],
    tapPeaks: [{ peakL: -5, peakR: -6 }],
    latency: 64,
};

type MockedProofBridge = {
    [K in keyof ProofAudioBridge]: Mock<ProofAudioBridge[K]>;
};

function makeBridge(): MockedProofBridge {
    return {
        reorderModules: vi.fn<ProofAudioBridge['reorderModules']>(),
        resetIntegrated: vi.fn<ProofAudioBridge['resetIntegrated']>(),
    };
}

/**
 * The `[name, value]` pairs this device took through `updateDeviceParam`, in
 * order.
 *
 * That is the door every live Proof write reaches the DSP through, and the only
 * one a natively carried body is behind, so a panel gesture is read off it
 * rather than off the worklet bridge. Filtering by device id is what lets the
 * two-device tests below read each panel's own writes.
 */
function deviceWrites(deviceId: string): Array<[string, number]> {
    return vi
        .mocked(updateDeviceParam)
        .mock.calls.filter(([, writtenDeviceId]) => writtenDeviceId === deviceId)
        .map(([, , name, value]): [string, number] => [name, value]);
}

function selectSection(name: string): void {
    fireEvent.click(within(screen.getByRole('tablist', { name: 'Proof editor sections' })).getByRole('tab', { name }));
}

function renderProofPanel() {
    const rendered = render(<ProofPanel deviceId={DEVICE_ID} />);
    const section = ({ 1: 'Chain', 2: 'Chain', 3: 'EQ', 4: 'Chain', 5: 'Metering' } as const)[
        getProofState(DEVICE_ID).uiLevel
    ];
    selectSection(section);
    return rendered;
}

function knobsForSelectedSection(container: HTMLElement): HTMLElement[] {
    const section = container.querySelector('section[aria-label$=" controls"]');
    return Array.from(section?.querySelectorAll<HTMLElement>('.cursor-ns-resize') ?? []);
}

function seedProofTrack(
    devices: Array<{ id: string; parameterValues?: Record<string, number>; uiLevel?: number }>
): void {
    trackStore.set({
        ...defaultTrackState,
        tracks: [
            {
                ...createTrack({ id: 'track-1', name: 'Proof track', kind: 'audio' }),
                devices: devices.map(({ id, parameterValues, uiLevel }) => {
                    const device: {
                        id: string;
                        type: 'proof';
                        name: string;
                        bypassed: boolean;
                        parameterValues: Record<string, number>;
                        deviceState?: { version: 1; data: { uiLevel: number } };
                    } = {
                        id,
                        type: 'proof',
                        name: 'Proof',
                        bypassed: false,
                        parameterValues: parameterValues ?? {},
                    };
                    if (uiLevel !== undefined) {
                        device.deviceState = { version: 1, data: { uiLevel } };
                    }
                    return device;
                }),
            },
        ],
    });
}

function recordCommittedParam(deviceId: string, paramId: string, value: number): void {
    committedProjectPatches.set(deviceId, {
        ...committedProjectPatches.get(deviceId),
        [paramId]: value,
    });
    const current = trackStore.value;
    if (!current) {
        return;
    }
    trackStore.set({
        ...current,
        tracks: current.tracks.map((track) => ({
            ...track,
            devices: track.devices.map((device) => {
                if (device.id !== deviceId) {
                    return device;
                }
                return { ...device, parameterValues: { ...device.parameterValues, [paramId]: value } };
            }),
        })),
    });
}

function installDefaultCommandMocks(): void {
    vi.mocked(executeUserAppAction).mockImplementation(async (action, options) => {
        if (options?.shouldExecute?.() === false || options?.shouldCommit?.() === false) {
            return;
        }
        if (action.type === 'setDeviceParameter') {
            recordCommittedParam(action.payload.deviceId, action.payload.paramId, action.payload.value);
        }
        options?.onCommitted?.();
    });
    vi.mocked(executeUserAppActionBatch).mockImplementation(async (actions, options) => {
        if (options?.shouldExecute?.() === false) {
            return;
        }
        for (const action of actions) {
            if (action.type === 'setDeviceParameter') {
                recordCommittedParam(action.payload.deviceId, action.payload.paramId, action.payload.value);
            }
        }
        options?.onCommitted?.(actions);
    });
}

function seedState(overrides: Partial<ProofState> = {}): void {
    const next = { ...getProofState(DEVICE_ID), ...overrides };
    proofStore.set({
        [DEVICE_ID]: next,
    });
    seedProofTrack([
        {
            id: DEVICE_ID,
            parameterValues: overrides.patch ? getProofPatchParameterValues(overrides.patch) : {},
            uiLevel: overrides.uiLevel,
        },
        { id: OTHER_DEVICE_ID },
        { id: 'a' },
    ]);
}

beforeEach(() => {
    sampleRateMock.mockReturnValue(48_000);
    committedProjectPatches.clear();
    bridges.clear();
    proofStore.set({});
    seedProofTrack([{ id: DEVICE_ID }, { id: OTHER_DEVICE_ID }, { id: 'a' }]);
    installDefaultCommandMocks();
});

afterEach(() => {
    proofLimiterCeilingProjection.reset();
    proofPatchProjection.reset();
    proofParamCommit.reset();
    act(() => trackStore.set(defaultTrackState));
    bridges.clear();
    proofStore.set({});
    vi.clearAllMocks();
});

describe('ProofPanel', () => {
    it('opens Chain independently of the stored detail level', () => {
        render(<ProofPanel deviceId="a" />);
        const sections = screen.getByRole('tablist', { name: 'Proof editor sections' });
        fireEvent.click(within(sections).getByRole('tab', { name: 'Metering' }));
        expect(screen.queryByRole('group', { name: 'Signal Chain Order' })).not.toBeInTheDocument();
        fireEvent.click(within(sections).getByRole('tab', { name: 'Chain' }));
        expect(screen.getByRole('group', { name: 'Signal Chain Order' })).toHaveAttribute(
            'aria-labelledby',
            'a-chain-order-label'
        );
    });

    it('keeps stage navigation in signal order independently of bypass and ceiling', async () => {
        const patch = getProofState(DEVICE_ID).patch;
        seedState({ patch: { ...patch, chainOrder: [0, 2, 1, 3, 4], limCeiling: -3 } });
        const { unmount } = renderProofPanel();

        const chainControls = screen.getByRole('region', { name: 'Chain controls' });
        const stageGroups = within(chainControls)
            .getAllByRole('group')
            .filter((group) => group.getAttribute('aria-label')?.endsWith(' stage'));
        expect(stageGroups.map((group) => group.getAttribute('aria-label'))).toEqual([
            'EQ stage',
            'Imager stage',
            'Dynamics stage',
            'Exciter stage',
            'Limiter stage',
        ]);
        expect(screen.getByRole('slider', { name: /^Master limiter ceiling$/ })).toHaveAttribute('aria-valuenow', '-3');
        const bypass = screen.getByRole('button', { name: 'Dynamics module' });
        await act(async () => {
            fireEvent.click(bypass);
        });
        expect(bypass).toHaveAttribute('aria-pressed', 'false');
        const sections = screen.getByRole('tablist', { name: 'Proof editor sections' });
        await act(async () => {
            fireEvent.click(within(sections).getByRole('tab', { name: 'Dynamics' }));
        });
        expect(screen.getByRole('region', { name: 'Dynamics controls' })).toBeInTheDocument();
        expect(getProofState(DEVICE_ID).patch.dynBypassed).toBe(true);
        expect(within(sections).getByRole('tab', { name: 'Dynamics' })).toHaveAttribute('aria-selected', 'true');
        expect(within(sections).getAllByRole('tab', { selected: true })).toHaveLength(1);
        expect(screen.getByRole('slider', { name: 'Dynamics Sub threshold' })).toBeInTheDocument();
        expect(screen.getByRole('contentinfo', { name: 'Readings' })).toBeInTheDocument();
        unmount();
    });

    it('renders the panel for the given device without crashing', () => {
        renderProofPanel();
        expect(screen.getByRole('region', { name: 'Proof mastering panel' })).toBeInTheDocument();

        const compareGroup = screen.getByRole('radiogroup', { name: 'A/B compare' });
        expect(within(compareGroup).getByRole('radio', { name: 'A dry' })).toHaveAttribute(
            'aria-checked',
            String(getProofState(DEVICE_ID).abBypass)
        );
        expect(within(compareGroup).getByRole('radio', { name: 'B wet' })).toHaveAttribute(
            'aria-checked',
            String(!getProofState(DEVICE_ID).abBypass)
        );
    });

    it('exposes the compare control inside the mastering region', () => {
        renderProofPanel();
        const panel = screen.getByRole('region', { name: 'Proof mastering panel' });
        const compare = within(panel).getByRole('radio', { name: 'B wet' });
        compare.focus();
        expect(compare).toHaveFocus();
    });

    it.each([
        ['EQ', '8-band parametric EQ frequency response'],
        ['Metering', 'Output loudness over the last 30 seconds, against the target'],
    ])('keeps %s content inside the single scroll region', (section, surface) => {
        renderProofPanel();
        selectSection(section);
        const panel = screen.getByRole('region', { name: 'Proof mastering panel' });
        const canvas = within(panel).getByLabelText(surface);
        expect(panel).toHaveClass('overflow-y-auto');
        for (let node = canvas.parentElement; node !== null && node !== panel; node = node.parentElement) {
            expect(node.className).not.toMatch(/(?:^|\s)overflow-(?:auto|scroll|x-auto|y-auto)(?:\s|$)/);
        }
    });

    it.each([
        [
            'Chain',
            [
                'Dynamics Threshold',
                'Imager Width',
                'Exciter Drive',
                'Input gain',
                'Output gain',
                'Master limiter ceiling',
            ],
        ],
        ['EQ', ['EQ Low-Mid frequency', 'EQ Low-Mid gain', 'EQ Low-Mid Q']],
        [
            'Dynamics',
            [
                'Dynamics Sub threshold',
                'Dynamics low crossover frequency',
                'Dynamics mid crossover frequency',
                'Dynamics high crossover frequency',
            ],
        ],
        [
            'Imager',
            [
                'Imager auto mono bass frequency',
                'Imager Sub width',
                'Imager Low-Mid width',
                'Imager Hi-Mid width',
                'Imager High width',
            ],
        ],
        ['Exciter', ['Exciter Sub drive', 'Exciter Sub blend', 'Exciter High drive', 'Exciter High blend']],
        ['Limiter', ['Limiter ceiling', 'Limiter lookahead', 'Limiter release']],
    ])('exposes named %s controls', (section, names) => {
        renderProofPanel();
        selectSection(section);
        const labels = screen.getAllByRole('slider').map((control) => control.getAttribute('aria-label'));
        expect(labels).toEqual(expect.arrayContaining([...names]));
        expect(new Set(labels).size).toBe(labels.length);
    });

    it('finalizes a rotary preview before dispatching an interrupted target selection', async () => {
        const bridge = makeBridge();
        bridges.set(DEVICE_ID, bridge);
        seedState({ uiLevel: 3 });

        renderProofPanel();

        const knob = screen.getByRole('slider', { name: 'EQ Low-Mid frequency' });
        const initialFrequency = getProofState(DEVICE_ID).patch.eqBands[2]?.freq;

        fireEvent.pointerDown(knob, { button: 0, pointerId: 61, clientY: 100 });
        fireEvent.pointerMove(knob, { pointerId: 61, clientY: 70 });

        const previewFrequency = getProofState(DEVICE_ID).patch.eqBands[2]?.freq;
        expect(previewFrequency).not.toBe(initialFrequency);
        expect(executeUserAppAction).not.toHaveBeenCalled();

        fireEvent.click(screen.getByRole('button', { name: 'Integrated, target and reset' }));
        fireEvent.click(screen.getByRole('radio', { name: /^Broadcast/ }));

        await waitFor(() => expect(executeUserAppAction).toHaveBeenCalledTimes(1));
        expect(executeUserAppAction).toHaveBeenNthCalledWith(
            1,
            expect.objectContaining({
                type: 'setDeviceParameter',
                payload: expect.objectContaining({
                    deviceId: DEVICE_ID,
                    paramId: 'eq_band2_freq',
                    value: previewFrequency,
                }),
            }),
            expect.any(Object)
        );
        expect(prepareProofPatchSelection).toHaveBeenCalledExactlyOnceWith(DEVICE_ID, {
            kind: 'target',
            target: 'broadcast',
        });
        const [paramPersistOrder] = vi.mocked(executeUserAppAction).mock.invocationCallOrder;
        const [targetPersistOrder] = vi.mocked(prepareProofPatchSelection).mock.invocationCallOrder;
        if (paramPersistOrder === undefined || targetPersistOrder === undefined) {
            throw new Error('expected a parameter write and a target selection');
        }
        expect(paramPersistOrder).toBeLessThan(targetPersistOrder);

        fireEvent.pointerUp(knob, { pointerId: 61 });

        expect(executeUserAppAction).toHaveBeenCalledTimes(1);
        expect(persistDevicePatch).not.toHaveBeenCalled();
        expect(getProofState(DEVICE_ID).patch.eqBands[2]?.freq).toBe(previewFrequency);
    });

    it('finalizes an EQ curve preview before dispatching an interrupted target selection', async () => {
        const bridge = makeBridge();
        bridges.set(DEVICE_ID, bridge);
        seedState({ uiLevel: 3 });

        const { container } = renderProofPanel();
        const canvas = container.querySelector<HTMLCanvasElement>(
            'canvas[aria-label="8-band parametric EQ frequency response"]'
        );
        if (!canvas) {
            throw new Error('Expected the Level 3 EQ curve canvas');
        }
        const initialBand = getProofState(DEVICE_ID).patch.eqBands[2];
        if (!initialBand) {
            throw new Error('Expected EQ band 2');
        }
        const point = {
            x: eqFreqToX(initialBand.freq, 880),
            y: eqGainToY(initialBand.gain, 420, 7),
        };

        fireEvent.pointerDown(canvas, {
            button: 0,
            clientX: point.x,
            clientY: point.y,
            pointerId: 62,
        });
        fireEvent.pointerMove(canvas, {
            clientX: point.x + 15,
            clientY: point.y - 40,
            pointerId: 62,
        });

        const previewBand = getProofState(DEVICE_ID).patch.eqBands[2];
        expect(previewBand?.freq).not.toBe(initialBand.freq);
        expect(previewBand?.gain).not.toBe(initialBand.gain);
        expect(executeUserAppActionBatch).not.toHaveBeenCalled();

        fireEvent.click(screen.getByRole('button', { name: 'Integrated, target and reset' }));
        fireEvent.click(screen.getByRole('radio', { name: /^Broadcast/ }));

        await waitFor(() => expect(executeUserAppActionBatch).toHaveBeenCalledTimes(1));
        expect(executeUserAppActionBatch).toHaveBeenNthCalledWith(
            1,
            [
                expect.objectContaining({
                    payload: expect.objectContaining({
                        deviceId: DEVICE_ID,
                        paramId: 'eq_band2_freq',
                        value: previewBand?.freq,
                    }),
                }),
                expect.objectContaining({
                    payload: expect.objectContaining({
                        deviceId: DEVICE_ID,
                        paramId: 'eq_band2_gain',
                        value: previewBand?.gain,
                    }),
                }),
            ],
            expect.any(Object)
        );
        expect(prepareProofPatchSelection).toHaveBeenCalledExactlyOnceWith(DEVICE_ID, {
            kind: 'target',
            target: 'broadcast',
        });
        const [paramPersistOrder] = vi.mocked(executeUserAppActionBatch).mock.invocationCallOrder;
        const [targetPersistOrder] = vi.mocked(prepareProofPatchSelection).mock.invocationCallOrder;
        if (paramPersistOrder === undefined || targetPersistOrder === undefined) {
            throw new Error('expected a parameter write and a target selection');
        }
        expect(paramPersistOrder).toBeLessThan(targetPersistOrder);

        fireEvent.pointerUp(canvas, { pointerId: 62 });

        expect(executeUserAppActionBatch).toHaveBeenCalledTimes(1);
        expect(persistDevicePatch).not.toHaveBeenCalled();
        expect(getProofState(DEVICE_ID).patch.eqBands[2]?.freq).toBe(previewBand?.freq);
        expect(getProofState(DEVICE_ID).patch.eqBands[2]?.gain).toBe(previewBand?.gain);
    });

    it('cancels stale rotary authority when the panel switches devices with an identical patch snapshot', async () => {
        const bridgeA = makeBridge();
        const bridgeB = makeBridge();
        bridges.set(DEVICE_ID, bridgeA);
        bridges.set(OTHER_DEVICE_ID, bridgeB);
        seedState({ uiLevel: 4 });

        const { rerender } = renderProofPanel();
        const staleKnob = screen.getByRole('slider', { name: 'Input gain' });
        const initialGain = getProofState(DEVICE_ID).patch.inputGain;

        fireEvent.pointerDown(staleKnob, { button: 0, pointerId: 66, clientY: 100 });
        fireEvent.pointerMove(staleKnob, { pointerId: 66, clientY: 70 });

        const previewPatch = getProofState(DEVICE_ID).patch;
        expect(previewPatch.inputGain).not.toBe(initialGain);
        expect(deviceWrites(DEVICE_ID)).toHaveLength(1);
        expect(executeUserAppAction).not.toHaveBeenCalled();

        act(() => {
            proofStore.set({
                ...(proofStore.value ?? {}),
                [OTHER_DEVICE_ID]: {
                    ...getProofState(OTHER_DEVICE_ID),
                    uiLevel: 4,
                    patch: { ...previewPatch },
                },
            });
            seedProofTrack([
                { id: DEVICE_ID, uiLevel: 4 },
                { id: OTHER_DEVICE_ID, uiLevel: 4, parameterValues: getProofPatchParameterValues(previewPatch) },
            ]);
        });
        expect(getProofState(OTHER_DEVICE_ID).patch).toEqual(previewPatch);
        expect(getProofState(OTHER_DEVICE_ID).patch).not.toBe(previewPatch);
        rerender(<ProofPanel deviceId={OTHER_DEVICE_ID} />);

        fireEvent.pointerUp(staleKnob, { pointerId: 66 });

        expect(executeUserAppAction).not.toHaveBeenCalled();
        expect(committedProjectPatches.has(DEVICE_ID)).toBe(false);
        expect(committedProjectPatches.has(OTHER_DEVICE_ID)).toBe(false);
        expect(deviceWrites(DEVICE_ID)).toEqual([
            ['input_gain', previewPatch.inputGain],
            ['input_gain', initialGain],
        ]);
        expect(deviceWrites(OTHER_DEVICE_ID)).toEqual([]);

        selectSection('Chain');
        const freshKnob = screen.getByRole('slider', { name: 'Input gain' });
        const initialDeviceBGain = getProofState(OTHER_DEVICE_ID).patch.inputGain;
        fireEvent.pointerDown(freshKnob, { button: 0, pointerId: 67, clientY: 100 });
        fireEvent.pointerMove(freshKnob, { pointerId: 67, clientY: 70 });
        const finalDeviceBGain = getProofState(OTHER_DEVICE_ID).patch.inputGain;
        fireEvent.pointerUp(freshKnob, { pointerId: 67 });

        await waitFor(() => expect(executeUserAppAction).toHaveBeenCalledOnce());
        expect(finalDeviceBGain).not.toBe(initialDeviceBGain);
        expect(executeUserAppAction).toHaveBeenCalledWith(
            expect.objectContaining({
                type: 'setDeviceParameter',
                payload: expect.objectContaining({
                    deviceId: OTHER_DEVICE_ID,
                    paramId: 'input_gain',
                    value: finalDeviceBGain,
                }),
            }),
            expect.any(Object)
        );
        expect(deviceWrites(DEVICE_ID)).toEqual([
            ['input_gain', previewPatch.inputGain],
            ['input_gain', initialGain],
        ]);
        expect(deviceWrites(OTHER_DEVICE_ID)).toHaveLength(1);
        expect(deviceWrites(OTHER_DEVICE_ID)).toContainEqual(['input_gain', finalDeviceBGain]);
        expect(committedProjectPatches.get(OTHER_DEVICE_ID)).toEqual({
            input_gain: finalDeviceBGain,
        });
    });

    it('settles a Level 2 ceiling through the owning action before a module bypass commit', async () => {
        bridges.set(DEVICE_ID, makeBridge());
        seedState({ uiLevel: 2 });
        const admission = Promise.withResolvers<void>();
        vi.mocked(executeUserAppAction).mockImplementationOnce(async (_action, options) => {
            await admission.promise;
            expect(options?.shouldExecute?.()).toBe(true);
            options?.onCommitted?.();
        });
        renderProofPanel();

        const knob = screen.getByRole('slider', { name: 'Master limiter ceiling' });
        const initialCeiling = getProofState(DEVICE_ID).patch.limCeiling;
        fireEvent.pointerDown(knob, { button: 0, pointerId: 63, clientY: 100 });
        fireEvent.pointerMove(knob, { pointerId: 63, clientY: 70 });
        const previewCeiling = getProofState(DEVICE_ID).patch.limCeiling;
        expect(previewCeiling).not.toBe(initialCeiling);
        expect(executeUserAppAction).not.toHaveBeenCalled();

        fireEvent.click(screen.getByRole('button', { name: 'EQ module' }));
        await waitFor(() =>
            expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith(
                expect.objectContaining({
                    type: 'setDeviceParameter',
                    payload: expect.objectContaining({
                        deviceId: DEVICE_ID,
                        paramId: 'lim_ceiling',
                        value: previewCeiling,
                    }),
                }),
                expect.objectContaining({ onCommitted: expect.any(Function) })
            )
        );
        expect(executeUserAppAction).toHaveBeenCalledTimes(1);
        await act(async () => {
            admission.resolve();
        });
        await waitFor(() =>
            expect(executeUserAppAction).toHaveBeenNthCalledWith(
                2,
                expect.objectContaining({
                    type: 'setDeviceParameter',
                    payload: expect.objectContaining({
                        deviceId: DEVICE_ID,
                        paramId: 'eq_bypass',
                        value: 1,
                    }),
                }),
                expect.any(Object)
            )
        );
        expect(deviceWrites(DEVICE_ID)).toEqual([['lim_ceiling', previewCeiling]]);

        fireEvent.pointerUp(knob, { pointerId: 63 });
        expect(executeUserAppAction).toHaveBeenCalledTimes(2);
        expect(persistDevicePatch).not.toHaveBeenCalled();
        expect(deviceWrites(DEVICE_ID)).toHaveLength(1);
        expect(getProofState(DEVICE_ID).patch).toMatchObject({ limCeiling: previewCeiling, eqBypassed: true });
    });

    it('finalizes an EQ curve preview before a same-view granular commit', async () => {
        const bridge = makeBridge();
        bridges.set(DEVICE_ID, bridge);
        seedState({ uiLevel: 3 });

        const { container } = renderProofPanel();
        const canvas = container.querySelector<HTMLCanvasElement>(
            'canvas[aria-label="8-band parametric EQ frequency response"]'
        );
        if (!canvas) {
            throw new Error('Expected the Level 3 EQ curve canvas');
        }
        const initialBand = getProofState(DEVICE_ID).patch.eqBands[2];
        if (!initialBand) {
            throw new Error('Expected EQ band 2');
        }
        const point = {
            x: eqFreqToX(initialBand.freq, 880),
            y: eqGainToY(initialBand.gain, 420, 7),
        };

        fireEvent.pointerDown(canvas, {
            button: 0,
            clientX: point.x,
            clientY: point.y,
            pointerId: 64,
        });
        fireEvent.pointerMove(canvas, {
            clientX: point.x + 15,
            clientY: point.y - 40,
            pointerId: 64,
        });

        const previewBand = getProofState(DEVICE_ID).patch.eqBands[2];
        expect(previewBand?.freq).not.toBe(initialBand.freq);
        expect(previewBand?.gain).not.toBe(initialBand.gain);
        expect(executeUserAppActionBatch).not.toHaveBeenCalled();

        fireEvent.click(screen.getByRole('button', { name: 'EQ module' }));

        await waitFor(() => expect(executeUserAppActionBatch).toHaveBeenCalledTimes(1));
        await waitFor(() => expect(executeUserAppAction).toHaveBeenCalledTimes(1));
        expect(executeUserAppActionBatch).toHaveBeenCalledWith(
            [
                expect.objectContaining({
                    payload: expect.objectContaining({ paramId: 'eq_band2_freq', value: previewBand?.freq }),
                }),
                expect.objectContaining({
                    payload: expect.objectContaining({ paramId: 'eq_band2_gain', value: previewBand?.gain }),
                }),
            ],
            expect.any(Object)
        );
        expect(executeUserAppAction).toHaveBeenCalledWith(
            expect.objectContaining({
                payload: expect.objectContaining({ deviceId: DEVICE_ID, paramId: 'eq_bypass', value: 1 }),
            }),
            expect.any(Object)
        );
        expect(deviceWrites(DEVICE_ID)).toHaveLength(2);
        expect(deviceWrites(DEVICE_ID)[0]).toEqual(['eq_band2_freq', previewBand?.freq]);
        expect(deviceWrites(DEVICE_ID)[1]).toEqual(['eq_band2_gain', previewBand?.gain]);
        expect(getProofState(DEVICE_ID).patch.eqBands[2]).toMatchObject({
            freq: previewBand?.freq,
            gain: previewBand?.gain,
        });
        expect(getProofState(DEVICE_ID).patch.eqBypassed).toBe(true);
        expect(committedProjectPatches.get(DEVICE_ID)).toMatchObject({
            eq_band2_freq: previewBand?.freq,
            eq_band2_gain: previewBand?.gain,
            eq_bypass: 1,
        });

        fireEvent.pointerUp(canvas, { pointerId: 64 });

        expect(executeUserAppActionBatch).toHaveBeenCalledTimes(1);
        expect(executeUserAppAction).toHaveBeenCalledTimes(1);
        expect(persistDevicePatch).not.toHaveBeenCalled();
        expect(deviceWrites(DEVICE_ID)).toHaveLength(2);
        expect(getProofState(DEVICE_ID).patch.eqBands[2]).toMatchObject({
            freq: previewBand?.freq,
            gain: previewBand?.gain,
        });
        expect(getProofState(DEVICE_ID).patch.eqBypassed).toBe(true);
    });

    it('finalizes a Level 4 rotary preview before a chain reorder commit', async () => {
        const bridge = makeBridge();
        bridges.set(DEVICE_ID, bridge);
        seedState({ uiLevel: 4 });

        renderProofPanel();

        const knob = screen.getByRole('slider', { name: 'Input gain' });
        const initialGain = getProofState(DEVICE_ID).patch.inputGain;

        fireEvent.pointerDown(knob, { button: 0, pointerId: 65, clientY: 100 });
        fireEvent.pointerMove(knob, { pointerId: 65, clientY: 70 });

        const previewGain = getProofState(DEVICE_ID).patch.inputGain;
        expect(previewGain).not.toBe(initialGain);
        expect(executeUserAppAction).not.toHaveBeenCalled();

        fireEvent.click(screen.getByRole('button', { name: 'Move EQ later in the chain' }));

        const expectedOrder: [number, number, number, number, number] = [1, 0, 2, 3, 4];
        await waitFor(() => expect(executeUserAppAction).toHaveBeenCalledTimes(1));
        await waitFor(() => expect(executeUserAppActionBatch).toHaveBeenCalledTimes(1));
        expect(executeUserAppAction).toHaveBeenCalledWith(
            expect.objectContaining({
                payload: expect.objectContaining({ deviceId: DEVICE_ID, paramId: 'input_gain', value: previewGain }),
            }),
            expect.any(Object)
        );
        expect(executeUserAppActionBatch).toHaveBeenCalledWith(
            [
                expect.objectContaining({ payload: expect.objectContaining({ paramId: 'chain_order_0', value: 1 }) }),
                expect.objectContaining({ payload: expect.objectContaining({ paramId: 'chain_order_1', value: 0 }) }),
                expect.objectContaining({ payload: expect.objectContaining({ paramId: 'chain_order_2', value: 2 }) }),
                expect.objectContaining({ payload: expect.objectContaining({ paramId: 'chain_order_3', value: 3 }) }),
                expect.objectContaining({ payload: expect.objectContaining({ paramId: 'chain_order_4', value: 4 }) }),
            ],
            expect.any(Object)
        );
        expect(deviceWrites(DEVICE_ID)).toHaveLength(1);
        expect(deviceWrites(DEVICE_ID)).toContainEqual(['input_gain', previewGain]);
        expect(bridge.reorderModules).toHaveBeenCalledTimes(1);
        expect(bridge.reorderModules).toHaveBeenCalledWith(expectedOrder);
        expect(getProofState(DEVICE_ID).patch.inputGain).toBe(previewGain);
        expect(getProofState(DEVICE_ID).patch.chainOrder).toEqual(expectedOrder);

        fireEvent.pointerUp(knob, { pointerId: 65 });

        expect(executeUserAppAction).toHaveBeenCalledTimes(1);
        expect(executeUserAppActionBatch).toHaveBeenCalledTimes(1);
        expect(persistDevicePatch).not.toHaveBeenCalled();
        expect(deviceWrites(DEVICE_ID)).toHaveLength(1);
        expect(bridge.reorderModules).toHaveBeenCalledTimes(1);
        expect(getProofState(DEVICE_ID).patch.inputGain).toBe(previewGain);
        expect(getProofState(DEVICE_ID).patch.chainOrder).toEqual(expectedOrder);
        expect(committedProjectPatches.get(DEVICE_ID)).toMatchObject({
            input_gain: previewGain,
            chain_order_0: 1,
            chain_order_1: 0,
            chain_order_2: 2,
            chain_order_3: 3,
            chain_order_4: 4,
        });
    });

    it('sends only fields that changed during repeated Level 2 Exciter moves', async () => {
        const bridge = makeBridge();
        bridges.set(DEVICE_ID, bridge);
        seedState({ uiLevel: 2 });

        const { container } = renderProofPanel();
        const knobs = knobsForSelectedSection(container);
        expect(knobs).toHaveLength(10);
        const exciterKnob = screen.getByRole('slider', { name: 'Exciter Drive' });

        fireEvent.pointerDown(exciterKnob, { button: 0, pointerId: 7, clientY: 100 });
        fireEvent.pointerMove(exciterKnob, { pointerId: 7, clientY: 90 });
        vi.mocked(updateDeviceParam).mockClear();
        fireEvent.pointerMove(exciterKnob, { pointerId: 7, clientY: 60 });

        expect(deviceWrites(DEVICE_ID)).toHaveLength(4);
        expect(deviceWrites(DEVICE_ID)[0]).toEqual(['exc_band0_drive', expect.any(Number)]);
        expect(deviceWrites(DEVICE_ID)[1]).toEqual(['exc_band1_drive', expect.any(Number)]);
        expect(deviceWrites(DEVICE_ID)[2]).toEqual(['exc_band2_drive', expect.any(Number)]);
        expect(deviceWrites(DEVICE_ID)[3]).toEqual(['exc_band3_drive', expect.any(Number)]);
        expect(executeUserAppActionBatch).not.toHaveBeenCalled();

        fireEvent.pointerUp(exciterKnob, { pointerId: 7 });
        await waitFor(() => expect(executeUserAppActionBatch).toHaveBeenCalledTimes(1));
        expect(persistDevicePatch).not.toHaveBeenCalled();
    });

    it('persists an accepted transient edit when the panel unmounts during a drag', async () => {
        const bridge = makeBridge();
        bridges.set(DEVICE_ID, bridge);
        seedState({ uiLevel: 2 });

        const { container, unmount } = renderProofPanel();
        const knobs = knobsForSelectedSection(container);
        expect(knobs).toHaveLength(10);
        const exciterKnob = screen.getByRole('slider', { name: 'Exciter Drive' });

        fireEvent.pointerDown(exciterKnob, { button: 0, pointerId: 8, clientY: 100 });
        fireEvent.pointerMove(exciterKnob, { pointerId: 8, clientY: 80 });
        const transientValue = getProofState(DEVICE_ID).patch.excBands[0]?.drive;

        unmount();

        await waitFor(() => expect(executeUserAppActionBatch).toHaveBeenCalledTimes(1));
        expect(committedProjectPatches.get(DEVICE_ID)).toMatchObject({ exc_band0_drive: transientValue });
        expect(persistDevicePatch).not.toHaveBeenCalled();
    });

    it('persists an accepted EQ drag when the active level tears down', async () => {
        const bridge = makeBridge();
        bridges.set(DEVICE_ID, bridge);
        seedState({ uiLevel: 3 });

        const { container, unmount } = renderProofPanel();
        const canvas = container.querySelector<HTMLCanvasElement>(
            'canvas[aria-label="8-band parametric EQ frequency response"]'
        );
        if (!canvas) {
            throw new Error('Expected the Level 3 EQ curve canvas');
        }
        const peakX = eqFreqToX(250, 880);
        const peakY = eqGainToY(0, 420, 7);

        fireEvent.pointerDown(canvas, { clientX: peakX, clientY: peakY, pointerId: 14 });
        fireEvent.pointerMove(canvas, { clientX: peakX + 10, clientY: peakY - 50, pointerId: 14 });
        const transientBand = getProofState(DEVICE_ID).patch.eqBands[2];

        expect(executeUserAppActionBatch).not.toHaveBeenCalled();

        selectSection('Chain');

        await waitFor(() => expect(executeUserAppActionBatch).toHaveBeenCalledTimes(1));
        expect(committedProjectPatches.get(DEVICE_ID)).toMatchObject({
            eq_band2_freq: transientBand?.freq,
            eq_band2_gain: transientBand?.gain,
        });

        unmount();
        expect(executeUserAppActionBatch).toHaveBeenCalledTimes(1);
    });

    it('does not finalize an EQ drag after a preset replacement', () => {
        const bridge = makeBridge();
        bridges.set(DEVICE_ID, bridge);
        seedState({ uiLevel: 3 });

        const { container } = renderProofPanel();
        const canvas = container.querySelector<HTMLCanvasElement>(
            'canvas[aria-label="8-band parametric EQ frequency response"]'
        );
        if (!canvas) {
            throw new Error('Expected the Level 3 EQ curve canvas');
        }
        const peakX = eqFreqToX(250, 880);
        const peakY = eqGainToY(0, 420, 7);

        fireEvent.pointerDown(canvas, { clientX: peakX, clientY: peakY, pointerId: 15 });
        fireEvent.pointerMove(canvas, { clientX: peakX + 10, clientY: peakY - 50, pointerId: 15 });
        fireEvent.click(screen.getByRole('button', { name: 'Presets' }));
        fireEvent.click(screen.getByRole('button', { name: 'Streaming Master' }));

        expect(prepareProofPatchSelection).toHaveBeenCalledExactlyOnceWith(DEVICE_ID, {
            kind: 'preset',
            presetId: 'streaming',
        });
        expect(executeUserAppActionBatch).not.toHaveBeenCalled();

        fireEvent.pointerUp(canvas, { pointerId: 15 });

        expect(executeUserAppActionBatch).not.toHaveBeenCalled();
    });

    it('lets a newer section gesture supersede an EQ curve without a stale finalization', async () => {
        const bridge = makeBridge();
        bridges.set(DEVICE_ID, bridge);
        seedState({ uiLevel: 3 });

        const { container, unmount } = renderProofPanel();
        const canvas = container.querySelector<HTMLCanvasElement>(
            'canvas[aria-label="8-band parametric EQ frequency response"]'
        );
        if (!canvas) {
            throw new Error('Expected the Level 3 EQ curve canvas');
        }
        const peakX = eqFreqToX(250, 880);
        const peakY = eqGainToY(0, 420, 7);

        fireEvent.pointerDown(canvas, { clientX: peakX, clientY: peakY, pointerId: 21 });
        fireEvent.pointerMove(canvas, { clientX: peakX + 10, clientY: peakY - 50, pointerId: 21 });
        const curveBand = getProofState(DEVICE_ID).patch.eqBands[2];
        selectSection('Dynamics');
        const dynamicsCrossover = knobsForSelectedSection(container)[0];
        if (!dynamicsCrossover) {
            throw new Error('Expected the first Dynamics crossover knob');
        }

        fireEvent.pointerDown(dynamicsCrossover, { button: 0, pointerId: 22, clientY: 100 });
        fireEvent.pointerMove(dynamicsCrossover, { pointerId: 22, clientY: 80 });
        await waitFor(() => expect(executeUserAppActionBatch).toHaveBeenCalledTimes(1));
        const crossoverValue = getProofState(DEVICE_ID).patch.dynCrossoverFreqs[0];
        expect(committedProjectPatches.get(DEVICE_ID)).toMatchObject({
            eq_band2_freq: curveBand?.freq,
            eq_band2_gain: curveBand?.gain,
        });

        try {
            fireEvent.pointerUp(canvas, { pointerId: 21 });

            expect(executeUserAppActionBatch).toHaveBeenCalledTimes(1);
            expect(executeUserAppAction).not.toHaveBeenCalled();

            fireEvent.pointerUp(dynamicsCrossover, { pointerId: 22 });

            await waitFor(() => expect(executeUserAppAction).toHaveBeenCalledTimes(1));
            expect(getProofState(DEVICE_ID).patch.eqBands[2]).toMatchObject({
                freq: curveBand?.freq,
                gain: curveBand?.gain,
            });
            expect(getProofState(DEVICE_ID).patch.dynCrossoverFreqs[0]).toBe(crossoverValue);
            expect(committedProjectPatches.get(DEVICE_ID)).toMatchObject({
                dyn_xover0: crossoverValue,
            });
        } finally {
            unmount();
        }
    });

    it('keeps a superseded curve preview while the newer other-band knob commits', async () => {
        const bridge = makeBridge();
        bridges.set(DEVICE_ID, bridge);
        seedState({ uiLevel: 3 });

        const { container, unmount } = renderProofPanel();
        const canvas = container.querySelector<HTMLCanvasElement>(
            'canvas[aria-label="8-band parametric EQ frequency response"]'
        );
        if (!canvas) {
            throw new Error('Expected the Level 3 EQ curve canvas');
        }
        const peakX = eqFreqToX(250, 880);
        const peakY = eqGainToY(0, 420, 7);

        fireEvent.pointerDown(canvas, { clientX: peakX, clientY: peakY, pointerId: 23 });
        fireEvent.pointerMove(canvas, { clientX: peakX + 10, clientY: peakY - 50, pointerId: 23 });
        const curveBand = getProofState(DEVICE_ID).patch.eqBands[2];

        fireEvent.click(screen.getByRole('button', { name: 'Select 4 Mid band' }));
        const otherEqGain = screen.getByRole('slider', { name: 'EQ Mid gain' });

        fireEvent.pointerDown(otherEqGain, { button: 0, pointerId: 24, clientY: 100 });
        fireEvent.pointerMove(otherEqGain, { pointerId: 24, clientY: 80 });
        await waitFor(() => expect(executeUserAppActionBatch).toHaveBeenCalledTimes(1));
        const otherBand = getProofState(DEVICE_ID).patch.eqBands[3];
        expect(committedProjectPatches.get(DEVICE_ID)).toMatchObject({
            eq_band2_freq: curveBand?.freq,
            eq_band2_gain: curveBand?.gain,
        });

        try {
            fireEvent.pointerUp(canvas, { pointerId: 23 });

            expect(executeUserAppActionBatch).toHaveBeenCalledTimes(1);
            expect(executeUserAppAction).not.toHaveBeenCalled();

            fireEvent.pointerUp(otherEqGain, { pointerId: 24 });

            await waitFor(() => expect(executeUserAppAction).toHaveBeenCalledTimes(1));
            expect(getProofState(DEVICE_ID).patch.eqBands[2]).toMatchObject({
                freq: curveBand?.freq,
                gain: curveBand?.gain,
            });
            expect(getProofState(DEVICE_ID).patch.eqBands[3]?.gain).toBe(otherBand?.gain);
            expect(committedProjectPatches.get(DEVICE_ID)).toMatchObject({
                eq_band2_freq: curveBand?.freq,
                eq_band2_gain: curveBand?.gain,
                eq_band3_gain: otherBand?.gain,
            });
        } finally {
            unmount();
        }
    });

    it('keeps a newer rotary gesture current after finalizing a factory-preset drag', async () => {
        const bridge = makeBridge();
        bridges.set(DEVICE_ID, bridge);
        const factoryPreset = PROOF_PRESETS.find((preset) => preset.id === 'streaming');
        if (!factoryPreset) {
            throw new Error('Expected the Streaming Master factory preset');
        }
        seedState({ uiLevel: 3, patch: factoryPreset.patch });

        const { unmount } = renderProofPanel();
        const firstKnob = screen.getByRole('slider', { name: 'EQ Low-Mid frequency' });
        const secondKnob = screen.getByRole('slider', { name: 'EQ Low-Mid gain' });

        fireEvent.pointerDown(firstKnob, { button: 0, pointerId: 41, clientY: 100 });
        fireEvent.pointerMove(firstKnob, { pointerId: 41, clientY: 80 });
        const firstTransientPatch = getProofState(DEVICE_ID).patch;
        expect(firstTransientPatch.presetId).toBe('streaming');
        expect(executeUserAppAction).not.toHaveBeenCalled();

        const secondStartGain = getProofState(DEVICE_ID).patch.eqBands[2]?.gain;
        fireEvent.pointerDown(secondKnob, { button: 0, pointerId: 42, clientY: 100 });

        await waitFor(() => expect(executeUserAppAction).toHaveBeenCalledTimes(1));
        expect(executeUserAppAction).toHaveBeenNthCalledWith(
            1,
            expect.objectContaining({
                payload: expect.objectContaining({
                    deviceId: DEVICE_ID,
                    paramId: 'eq_band2_freq',
                    value: firstTransientPatch.eqBands[2]?.freq,
                }),
            }),
            expect.any(Object)
        );

        fireEvent.pointerMove(secondKnob, { pointerId: 42, clientY: 80 });
        const secondTransientPatch = getProofState(DEVICE_ID).patch;
        expect(secondTransientPatch.eqBands[2]?.gain).not.toBe(secondStartGain);
        expect(executeUserAppAction).toHaveBeenCalledTimes(1);

        fireEvent.pointerUp(secondKnob, { pointerId: 42 });

        await waitFor(() => expect(executeUserAppAction).toHaveBeenCalledTimes(2));
        expect(executeUserAppAction).toHaveBeenNthCalledWith(
            2,
            expect.objectContaining({
                payload: expect.objectContaining({
                    deviceId: DEVICE_ID,
                    paramId: 'eq_band2_gain',
                    value: secondTransientPatch.eqBands[2]?.gain,
                }),
            }),
            expect.any(Object)
        );
        expect(getProofState(DEVICE_ID).patch.eqBands[2]?.gain).toBe(secondTransientPatch.eqBands[2]?.gain);
        expect(getProofState(DEVICE_ID).patch.presetId).toBeUndefined();

        fireEvent.pointerUp(firstKnob, { pointerId: 41 });

        expect(executeUserAppAction).toHaveBeenCalledTimes(2);
        expect(getProofState(DEVICE_ID).patch.eqBands[2]?.gain).toBe(secondTransientPatch.eqBands[2]?.gain);

        unmount();
    });

    it.each(CURVE_KNOB_OVERLAP_CASES)(
        'serializes curve and same-band %s knob gestures when %s wins and the loser ends via %s',
        async (field, winner, _end, endGesture) => {
            const bridge = makeBridge();
            bridges.set(DEVICE_ID, bridge);
            seedState({ uiLevel: 3 });

            const { container, unmount } = renderProofPanel();
            const canvas = container.querySelector<HTMLCanvasElement>(
                'canvas[aria-label="8-band parametric EQ frequency response"]'
            );
            if (!canvas) {
                throw new Error('Expected the Level 3 EQ curve canvas');
            }
            const knobs = knobsForSelectedSection(container);
            const knob = knobs[field === 'frequency' ? 0 : 1];
            if (!knob) {
                throw new Error(`Expected the EQ band 2 ${field} knob`);
            }

            const curvePointerId = 31;
            const knobPointerId = 32;
            const getBand2Point = (): { x: number; y: number } => {
                const band = getProofState(DEVICE_ID).patch.eqBands[2];
                if (!band) {
                    throw new Error('Expected EQ band 2');
                }
                return {
                    x: eqFreqToX(band.freq, 880),
                    y: eqGainToY(band.gain, 420, 7),
                };
            };

            const startCurveGesture = (): void => {
                const point = getBand2Point();
                fireEvent.pointerDown(canvas, {
                    button: 0,
                    clientX: point.x,
                    clientY: point.y,
                    pointerId: curvePointerId,
                });
                fireEvent.pointerMove(canvas, {
                    clientX: point.x + 10,
                    clientY: point.y - 50,
                    pointerId: curvePointerId,
                });
            };

            const startKnobGesture = (): void => {
                fireEvent.pointerDown(knob, { button: 0, pointerId: knobPointerId, clientY: 100 });
                fireEvent.pointerMove(knob, { pointerId: knobPointerId, clientY: 80 });
            };

            if (winner === 'curve') {
                startKnobGesture();
                startCurveGesture();
            } else {
                startCurveGesture();
                startKnobGesture();
            }

            const loser = winner === 'curve' ? knob : canvas;
            const loserPointerId = winner === 'curve' ? knobPointerId : curvePointerId;
            const winningElement = winner === 'curve' ? canvas : knob;
            const winningPointerId = winner === 'curve' ? curvePointerId : knobPointerId;

            if (winner === 'curve') {
                const point = getBand2Point();
                fireEvent.pointerMove(winningElement, {
                    pointerId: winningPointerId,
                    clientX: point.x + 15,
                    clientY: point.y - 25,
                });
            } else {
                fireEvent.pointerMove(winningElement, { pointerId: winningPointerId, clientY: 65 });
            }

            const totalCommitsAfterFirst = () =>
                vi.mocked(executeUserAppAction).mock.calls.length +
                vi.mocked(executeUserAppActionBatch).mock.calls.length;
            await waitFor(() => expect(totalCommitsAfterFirst()).toBe(1));
            const expectedBand = getProofState(DEVICE_ID).patch.eqBands[2];
            if (!expectedBand) {
                throw new Error('Expected the winning EQ band 2 edit');
            }
            const transientEngineWriteCount = deviceWrites(DEVICE_ID).length;
            if (winner === 'curve') {
                fireEvent.pointerMove(loser, { pointerId: loserPointerId, clientY: 40 });
            } else {
                const point = getBand2Point();
                fireEvent.pointerMove(loser, {
                    pointerId: loserPointerId,
                    clientX: point.x + 20,
                    clientY: point.y - 20,
                });
            }

            expect(getProofState(DEVICE_ID).patch.eqBands[2]).toMatchObject({
                freq: expectedBand.freq,
                gain: expectedBand.gain,
            });
            expect(deviceWrites(DEVICE_ID)).toHaveLength(transientEngineWriteCount);

            endGesture(loser, loserPointerId, unmount);

            if (_end !== 'unmount') {
                fireEvent.pointerUp(winningElement, { pointerId: winningPointerId });
            }

            await waitFor(() => expect(totalCommitsAfterFirst()).toBe(2));
            expect(getProofState(DEVICE_ID).patch.eqBands[2]).toMatchObject({
                freq: expectedBand.freq,
                gain: expectedBand.gain,
            });
            expect(committedProjectPatches.get(DEVICE_ID)).toMatchObject({
                eq_band2_freq: expectedBand.freq,
                eq_band2_gain: expectedBand.gain,
            });
            expect(deviceWrites(DEVICE_ID)).toHaveLength(transientEngineWriteCount);

            if (_end !== 'unmount') {
                unmount();
            }
        }
    );

    it.each(EQ_ROTARY_REPLACEMENT_CASES)(
        'preserves a replacement preset after a stale EQ %s drag via %s',
        (_field, _end, fieldIndex, endGesture) => {
            const bridge = makeBridge();
            bridges.set(DEVICE_ID, bridge);
            seedState({ uiLevel: 3 });

            const { container, unmount } = renderProofPanel();
            const knobs = knobsForSelectedSection(container);
            const knob = knobs[fieldIndex];
            if (!knob) {
                throw new Error(`Expected the EQ ${_field} knob`);
            }

            fireEvent.pointerDown(knob, { button: 0, pointerId: 16, clientY: 100 });
            fireEvent.pointerMove(knob, { pointerId: 16, clientY: 80 });
            expect(getProofState(DEVICE_ID).patch.presetId).toBeUndefined();

            fireEvent.click(screen.getByRole('button', { name: 'Presets' }));
            fireEvent.click(screen.getByRole('button', { name: 'Streaming Master' }));
            expect(prepareProofPatchSelection).toHaveBeenCalledExactlyOnceWith(DEVICE_ID, {
                kind: 'preset',
                presetId: 'streaming',
            });
            const replacement = PROOF_PRESETS.find((preset) => preset.id === 'streaming');
            if (!replacement) {
                throw new Error('Expected the Streaming Master factory preset');
            }
            act(() => loadProofPatchWithAudio({ deviceId: DEVICE_ID, patch: replacement.patch }));
            expect(getProofState(DEVICE_ID).patch).toEqual(replacement.patch);
            expect(executeUserAppAction).not.toHaveBeenCalled();

            endGesture(knob, unmount);

            expect(getProofState(DEVICE_ID).patch).toEqual(replacement.patch);
            expect(executeUserAppAction).not.toHaveBeenCalled();
        }
    );

    it.each(PROOF_ROTARY_REPLACEMENT_CASES)(
        'preserves an authoritative replacement after a stale Proof %s drag via %s',
        (_shape, _end, uiLevel, slider, replacement, endGesture) => {
            const bridge = makeBridge();
            bridges.set(DEVICE_ID, bridge);
            seedState({ uiLevel });

            const { unmount } = renderProofPanel();
            if (_shape === 'scalar') {
                selectSection('Limiter');
            }
            if (_shape === 'indexed band') {
                selectSection('Dynamics');
            }
            const knob = screen.getByRole('slider', { name: slider });

            fireEvent.pointerDown(knob, { button: 0, pointerId: 16, clientY: 100 });
            fireEvent.pointerMove(knob, { pointerId: 16, clientY: 80 });
            const replacementPatch = replacement(getProofState(DEVICE_ID).patch);

            act(() => {
                loadProofPatchWithAudio({ deviceId: DEVICE_ID, patch: replacementPatch });
            });

            expect(getProofState(DEVICE_ID).patch).toEqual(replacementPatch);
            expect(executeUserAppAction).not.toHaveBeenCalled();

            endGesture(knob, unmount);

            expect(getProofState(DEVICE_ID).patch).toEqual(replacementPatch);
            expect(executeUserAppAction).not.toHaveBeenCalled();
        }
    );

    it.each([
        ['frequency', 0],
        ['gain', 1],
        ['Q', 2],
    ] as const)('finalizes an accepted EQ %s rotary drag exactly once', async (_field, fieldIndex) => {
        const bridge = makeBridge();
        bridges.set(DEVICE_ID, bridge);
        seedState({ uiLevel: 3 });

        const { container } = renderProofPanel();
        const knobs = knobsForSelectedSection(container);
        const knob = knobs[fieldIndex];
        if (!knob) {
            throw new Error(`Expected the EQ ${_field} knob`);
        }

        fireEvent.pointerDown(knob, { button: 0, pointerId: 17, clientY: 100 });
        fireEvent.pointerMove(knob, { pointerId: 17, clientY: 80 });
        expect(executeUserAppAction).not.toHaveBeenCalled();

        fireEvent.pointerUp(knob, { pointerId: 17 });

        await waitFor(() => expect(executeUserAppAction).toHaveBeenCalledTimes(1));
        expect(getProofState(DEVICE_ID).patch.presetId).toBeUndefined();
    });

    it('toggles A/B compare through the bridge and the store (no inline view-code store write)', () => {
        const bridge = makeBridge();
        bridges.set(DEVICE_ID, bridge);
        seedState({ abBypass: false });

        renderProofPanel();

        // Clicking the compare segment routes through the engine operation and
        // setProofAbBypass (store) — the prior implementation poked proofStore.set
        // inline from view code.
        fireEvent.click(screen.getByRole('radio', { name: 'A dry' }));

        expect(deviceWrites(DEVICE_ID)).toContainEqual(['ab_bypass', 1]);
        expect(getProofState(DEVICE_ID).abBypass).toBe(true);
    });

    // ── Fix 1: latency readout uses the real sample rate, not a hard-coded 44100 ──
    it('computes the latency readout from the engine sample rate', () => {
        sampleRateMock.mockReturnValue(48_000);
        seedState({ uiLevel: 4, latency: 480 });

        renderProofPanel();

        // 480 samples / 48000 Hz = 10.0 ms. At the old hard-coded 44100 it would read 10.9 ms.
        expect(screen.getByText('480 samples, 10.0 ms')).toBeInTheDocument();
        expect(screen.queryByText(/10\.9 ms/)).not.toBeInTheDocument();
    });

    // ── Fix 6: accessibility — reorder controls and a live order announcement ──
    it('exposes keyboard-labelled chain-reorder controls and a live order announcement', () => {
        seedState({ uiLevel: 4 });

        renderProofPanel();

        expect(screen.getByLabelText('Move EQ later in the chain')).toBeInTheDocument();
        expect(screen.getByLabelText('Move Limiter earlier in the chain')).toBeInTheDocument();
        const status = within(screen.getByRole('region', { name: 'Chain controls' })).getByRole('status');
        expect(status.parentElement).toHaveClass('relative');
        expect(status).toHaveTextContent('Signal chain order: EQ, Dynamics, Imager, Exciter, Limiter');
    });

    // ── Fix 6: accessibility — inline tap meters ──
    it('exposes the inline tap meters as ARIA meters with current values', () => {
        seedState({
            uiLevel: 2,
            tapPeaks: [
                { peakL: -12, peakR: -10 },
                { peakL: -100, peakR: -100 },
                { peakL: -100, peakR: -100 },
                { peakL: -100, peakR: -100 },
                { peakL: -100, peakR: -100 },
                { peakL: -100, peakR: -100 },
            ],
        });

        renderProofPanel();

        const inputMeter = screen.getByLabelText('In peak left');
        expect(inputMeter).toHaveAttribute('role', 'meter');
        expect(inputMeter).toHaveAttribute('aria-valuenow', '-12');
        expect(inputMeter).toHaveAttribute('aria-valuemin', '-60');
        expect(inputMeter).toHaveAttribute('aria-valuemax', '0');
    });

    // ── Fix 6: accessibility — streaming loudness warning is an alert ──
    it('announces the streaming loudness warning as an alert', () => {
        seedState({ uiLevel: 1, integratedLufs: -8 }); // well above the -14 streaming target

        renderProofPanel();

        const alert = screen.getByRole('alert');
        expect(alert).toHaveTextContent(/turned down/);
    });

    // ── The alert must not invent platform normalization for targets that have
    // none, and must report the turn-down each named platform actually applies.
    it.each(LOUDNESS_ALERT_CASES)(
        'states the whole $target loudness warning at $targetLufs LUFS on the play desk',
        ({ target, targetLufs, message }) => {
            seedState({
                uiLevel: 1,
                integratedLufs: ALERT_INTEGRATED_LUFS,
                patch: { ...getProofState(DEVICE_ID).patch, target, targetLufs },
            });

            renderProofPanel();

            expect(screen.getByRole('alert').textContent).toContain(message);
        }
    );

    it.each(LOUDNESS_ALERT_CASES)(
        'states the whole $target loudness warning at $targetLufs LUFS on the lab bench',
        ({ target, targetLufs, message, advice }) => {
            seedState({
                uiLevel: 5,
                integratedLufs: ALERT_INTEGRATED_LUFS,
                patch: { ...getProofState(DEVICE_ID).patch, target, targetLufs },
            });

            renderProofPanel();

            expect(screen.getByRole('alert').textContent).toBe(`${message} ${advice}`);
        }
    );

    it.each([1, 5] as const)('shows no loudness warning at level %s when the master is on target', (uiLevel) => {
        seedState({
            uiLevel,
            integratedLufs: -14.5,
            patch: { ...getProofState(DEVICE_ID).patch, target: 'streaming', targetLufs: -14 },
        });

        renderProofPanel();

        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });

    it('announces and clears each Lab meter warning at its own threshold for the selected Proof', () => {
        seedState({ uiLevel: 5 });
        renderProofPanel();
        const lab = within(screen.getByRole('region', { name: 'Metering controls' }));
        const strip = within(screen.getByRole('contentinfo', { name: 'Readings' }));
        const boundaryFrame = { ...METER_FRAME, integratedLufs: -14.5, truePeakDb: -1, correlation: 0.3 };
        const correlationWarning = /^Correlation out of range:/;

        act(() => {
            updateProofMeters(DEVICE_ID, boundaryFrame);
            updateProofMeters('other-proof', { ...boundaryFrame, truePeakDb: -0.2, correlation: -0.5 });
        });
        expect(strip.getByText('−1.0 dBTP')).not.toHaveClass('proof-strip-danger');
        expect(lab.getByText('+0.30')).toBeInTheDocument();
        expect(lab.queryByRole('alert', { name: correlationWarning })).not.toBeInTheDocument();

        act(() => updateProofMeters(DEVICE_ID, { ...boundaryFrame, truePeakDb: -0.6 }));
        expect(strip.getByText('−0.6 dBTP')).toHaveClass('proof-strip-danger');
        expect(lab.queryByRole('alert', { name: correlationWarning })).not.toBeInTheDocument();

        act(() => updateProofMeters(DEVICE_ID, { ...boundaryFrame, correlation: 0.24 }));
        expect(lab.getByRole('alert', { name: 'Correlation out of range: +0.24' })).toHaveAttribute(
            'aria-live',
            'polite'
        );

        act(() => updateProofMeters(DEVICE_ID, boundaryFrame));
        expect(strip.getByText('−1.0 dBTP')).not.toHaveClass('proof-strip-danger');
        expect(lab.queryByRole('alert', { name: correlationWarning })).not.toBeInTheDocument();

        selectSection('Limiter');
        act(() => updateProofMeters(DEVICE_ID, { ...boundaryFrame, truePeakDb: -0.6 }));
        expect(within(screen.getByRole('region', { name: 'Limiter' })).getByText('−0.6 dBTP')).toHaveClass(
            'proof-lim-danger'
        );
    });

    it('renders Loudness, Gain applied, Tonal balance, and Correlation regions in Metering', () => {
        renderProofPanel();
        selectSection('Metering');
        const controls = screen.getByRole('region', { name: 'Metering controls' });
        const loudness = within(controls).getByRole('region', { name: 'Loudness' });
        const tonal = within(controls).getByRole('region', { name: 'Tonal balance' });
        const gain = within(controls).getByRole('region', { name: 'Gain applied' });
        const correlation = within(controls).getByRole('region', { name: 'Correlation' });

        expect(loudness).toBeInTheDocument();
        expect(tonal).toBeInTheDocument();
        expect(gain).toBeInTheDocument();
        expect(correlation).toBeInTheDocument();
        expect(loudness.parentElement).toHaveClass('proof-met-top');
        expect(gain.parentElement).toBe(loudness.parentElement);
        expect(tonal.parentElement).toHaveClass('proof-met-bottom');
        expect(correlation.parentElement).toBe(tonal.parentElement);
    });

    it('shows signed Lab gain from live input and output only when both readings are available', () => {
        seedState({ uiLevel: 5 });
        renderProofPanel();
        const lab = within(screen.getByRole('region', { name: 'Metering controls' }));
        const gain = lab.getByRole('region', { name: 'Gain applied' });
        const frame = { ...METER_FRAME, integratedLufs: -14.5 };

        act(() => updateProofMeters(DEVICE_ID, { ...frame, inputLufs: -19.2, outputLufs: -15.7 }));
        expect(within(gain).getByText('−19.2 LUFS')).toBeInTheDocument();
        expect(within(gain).getByText('−15.7 LUFS')).toBeInTheDocument();
        expect(gain).toHaveTextContent(/Gain applied\+3\.5dB/);

        act(() => updateProofMeters(DEVICE_ID, { ...frame, inputLufs: -12.5, outputLufs: -14.2 }));
        expect(gain).toHaveTextContent(/Gain applied−1\.7dB/);

        act(() => updateProofMeters(DEVICE_ID, { ...frame, inputLufs: -100, outputLufs: -14.2 }));
        expect(gain).toHaveTextContent(/Gain applied—dB/);

        act(() => updateProofMeters(DEVICE_ID, { ...frame, inputLufs: -12.5, outputLufs: -12.5 }));
        expect(gain).toHaveTextContent(/Gain applied0\.0dB/);

        act(() => updateProofMeters(DEVICE_ID, { ...frame, inputLufs: -12.5, outputLufs: -100 }));
        expect(gain).toHaveTextContent(/Gain applied—dB/);
    });

    it('leaves the desk unrendered by a meter frame and still updates the readouts', () => {
        const snapshot = vi.mocked(getProofPatchSnapshot);
        seedState({ uiLevel: 3 });

        renderProofPanel();
        snapshot.mockClear();

        act(() => {
            updateProofMeters(DEVICE_ID, METER_FRAME);
        });

        // The panel body runs `getProofPatchSnapshot` once per render, so a
        // silent spy is the desk — knobs, sections and gesture ownership —
        // holding still through the ~62 frames a second the engine pushes.
        expect(snapshot).not.toHaveBeenCalled();
        expect(screen.getAllByText('−7.5 LUFS').length).toBeGreaterThan(0);
        expect(screen.getAllByText('−8.5 LUFS').length).toBeGreaterThan(0);

        // Control: a patch change through the same store still reaches the
        // desk, so the assertion above cannot pass merely because the spy went
        // quiet or the subscription broke outright.
        act(() => {
            seedState({
                ...getProofState(DEVICE_ID),
                patch: { ...getProofState(DEVICE_ID).patch, limCeiling: -0.7 },
            });
        });
        expect(snapshot).toHaveBeenCalled();
    });

    it('keeps the A/B compare switch out of persisted device data', () => {
        const bridge = makeBridge();
        bridges.set(DEVICE_ID, bridge);
        seedState({ abBypass: false });
        trackStore.set({
            ...defaultTrackState,
            tracks: [
                {
                    ...createTrack({ id: 'track-1', name: 'Proof track', kind: 'audio' }),
                    devices: [
                        {
                            id: DEVICE_ID,
                            type: 'proof',
                            name: 'Proof',
                            bypassed: false,
                            parameterValues: { input_gain: 2 },
                        },
                    ],
                },
            ],
        });
        const projectBefore = structuredClone(trackStore.value);

        renderProofPanel();
        const dry = screen.getByRole('radio', { name: 'A dry' });
        const wet = screen.getByRole('radio', { name: 'B wet' });
        fireEvent.click(dry);

        // `ab_bypass` is runtime state: a persisted 1 replays as a fully
        // bypassed Proof chain on the next project load.
        expect(deviceWrites(DEVICE_ID)).toContainEqual(['ab_bypass', 1]);
        expect(getProofState(DEVICE_ID).abBypass).toBe(true);
        expect(persistDevicePatch).not.toHaveBeenCalled();
        expect(executeUserAppAction).not.toHaveBeenCalled();
        expect(dry).toHaveAttribute('aria-checked', 'true');
        expect(wet).toHaveAttribute('aria-checked', 'false');
        expect(trackStore.value).toEqual(projectBefore);
        fireEvent.click(wet);
        expect(deviceWrites(DEVICE_ID)).toContainEqual(['ab_bypass', 0]);
        expect(dry).toHaveAttribute('aria-checked', 'false');
        expect(wet).toHaveAttribute('aria-checked', 'true');
        expect(getProofState(DEVICE_ID).abBypass).toBe(false);
        expect(persistDevicePatch).not.toHaveBeenCalled();
        expect(executeUserAppAction).not.toHaveBeenCalled();
        expect(trackStore.value).toEqual(projectBefore);
    });

    it('moves linked imager bands by an offset instead of flattening the preset', () => {
        const bridge = makeBridge();
        bridges.set(DEVICE_ID, bridge);
        const edm = PROOF_PRESETS.find((preset) => preset.id === 'edm');
        if (!edm) {
            throw new Error('Expected the EDM factory preset');
        }
        seedState({ uiLevel: 2, patch: edm.patch });

        renderProofPanel();
        const imagerKnob = screen.getByRole('slider', { name: 'Imager Width' });

        fireEvent.pointerDown(imagerKnob, { button: 0, pointerId: 71, clientY: 100 });
        fireEvent.pointerMove(imagerKnob, { pointerId: 71, clientY: 80 });
        fireEvent.pointerUp(imagerKnob, { pointerId: 71 });

        const widths = getProofState(DEVICE_ID).patch.imgBandWidth;
        expect(widths[2]).toBeGreaterThan(edm.patch.imgBandWidth[2]);
        // The preset's high-band spread and its mono bass both survive.
        expect(widths[3] - widths[2]).toBeCloseTo(edm.patch.imgBandWidth[3] - edm.patch.imgBandWidth[2], 5);
        expect(widths[0]).toBe(edm.patch.imgBandWidth[0]);
        expect(widths[1]).toBe(edm.patch.imgBandWidth[1]);
    });

    it('moves linked exciter drives by an offset and leaves the band switches alone', () => {
        const bridge = makeBridge();
        bridges.set(DEVICE_ID, bridge);
        const warm = PROOF_PRESETS.find((preset) => preset.id === 'warm');
        if (!warm) {
            throw new Error('Expected the Warm Master factory preset');
        }
        seedState({ uiLevel: 2, patch: warm.patch });

        renderProofPanel();
        const exciterKnob = screen.getByRole('slider', { name: 'Exciter Drive' });

        fireEvent.pointerDown(exciterKnob, { button: 0, pointerId: 72, clientY: 100 });
        fireEvent.pointerMove(exciterKnob, { pointerId: 72, clientY: 80 });
        fireEvent.pointerUp(exciterKnob, { pointerId: 72 });

        const bands = getProofState(DEVICE_ID).patch.excBands;
        const representative = bands[1]!.drive;
        expect(representative).toBeGreaterThan(warm.patch.excBands[1]!.drive);
        for (const [bandIndex, band] of bands.entries()) {
            const original = warm.patch.excBands[bandIndex]!;
            expect(band.drive - representative).toBeCloseTo(original.drive - warm.patch.excBands[1]!.drive, 5);
            // The Warm preset deliberately voices band 2 out.
            expect(band.enabled).toBe(original.enabled);
        }
    });

    it('moves linked dynamics thresholds by an offset and keeps the band tilt', () => {
        const bridge = makeBridge();
        bridges.set(DEVICE_ID, bridge);
        const edm = PROOF_PRESETS.find((preset) => preset.id === 'edm');
        if (!edm) {
            throw new Error('Expected the EDM factory preset');
        }
        seedState({ uiLevel: 2, patch: edm.patch });

        renderProofPanel();
        const dynamicsKnob = screen.getByRole('slider', { name: 'Dynamics Threshold' });

        fireEvent.pointerDown(dynamicsKnob, { button: 0, pointerId: 73, clientY: 100 });
        fireEvent.pointerMove(dynamicsKnob, { pointerId: 73, clientY: 80 });
        fireEvent.pointerUp(dynamicsKnob, { pointerId: 73 });

        const bands = getProofState(DEVICE_ID).patch.dynBands;
        const representative = bands[0]!.threshold;
        expect(representative).toBeGreaterThan(edm.patch.dynBands[0]!.threshold);
        for (const [bandIndex, band] of bands.entries()) {
            const original = edm.patch.dynBands[bandIndex]!;
            expect(band.threshold - representative).toBeCloseTo(
                original.threshold - edm.patch.dynBands[0]!.threshold,
                5
            );
        }
    });

    it.each([3, 5] as const)('draws the saved custom target in Level %s loudness history', (uiLevel) => {
        seedState({
            uiLevel,
            patch: { ...getProofState(DEVICE_ID).patch, target: 'custom', targetLufs: -18 },
        });

        renderProofPanel();
        selectSection('Chain');
        const chainLoudness = screen.getByRole('region', { name: 'Loudness' });
        expect(within(chainLoudness).getByText('Custom')).toBeInTheDocument();
        expect(within(chainLoudness).getByText('−18 LUFS')).toBeInTheDocument();

        selectSection('Metering');
        const meteringLoudness = screen.getByRole('region', { name: 'Loudness' });
        expect(within(meteringLoudness).getByText('Custom −18')).toBeInTheDocument();
    });

    // ── Fix 2: the dead EQ "Output Gain" stub knob is gone ──
    it('does not render the no-op EQ Output Gain knob in the shape view', () => {
        seedState({ uiLevel: 2 });

        renderProofPanel();
        selectSection('EQ');

        expect(screen.queryByText('Output Gain')).not.toBeInTheDocument();
    });

    it('routes Level 3 patch edits through owned setDeviceParameter actions', async () => {
        const bridge = makeBridge();
        bridges.set(DEVICE_ID, bridge);
        seedState({ uiLevel: 3 });

        renderProofPanel();

        selectSection('Limiter');
        const limiterToggle = screen.getByRole('button', { name: 'Limiter module' });
        expect(limiterToggle).toHaveAttribute('aria-pressed', 'true');
        fireEvent.click(limiterToggle);

        await waitFor(() => expect(executeUserAppAction).toHaveBeenCalledTimes(1));
        expect(getProofState(DEVICE_ID).patch.limBypassed).toBe(true);
        expect(executeUserAppAction).toHaveBeenCalledWith(
            expect.objectContaining({
                type: 'setDeviceParameter',
                payload: expect.objectContaining({ deviceId: DEVICE_ID, paramId: 'lim_bypass', value: 1 }),
            }),
            expect.any(Object)
        );
        expect(persistDevicePatch).not.toHaveBeenCalled();
    });

    const minHeightClasses = (element: HTMLElement | null | undefined): string[] =>
        (element?.className ?? '').split(/\s+/).filter((token) => token.startsWith('min-h-'));

    it('keeps the faceplate overflow-auto with no min-height floor so it scrolls instead of clipping', () => {
        renderProofPanel();
        const faceplate = screen.getByRole('region', { name: 'Proof mastering panel' });
        expect(faceplate).toHaveClass('h-full');
        expect(faceplate).toHaveClass('overflow-y-auto');
        expect(faceplate.tagName).toBe('SECTION');
        expect(faceplate).toHaveAttribute('tabindex', '0');
        expect(faceplate).toHaveClass('[&>*]:shrink-0');
        expect(faceplate).not.toHaveClass('overflow-hidden');
        expect(minHeightClasses(faceplate)).toEqual(['min-h-0']);
    });

    it('lets the limiter section shrink inside the scroll region without nested scrollbars', () => {
        renderProofPanel();
        selectSection('Limiter');
        const panel = screen.getByRole('region', { name: 'Proof mastering panel' });
        const controls = screen.getByRole('region', { name: 'Limiter controls' });
        const limitingSurface = screen.getByLabelText(
            'A passage before and after the limiter, with the ceiling, the look-ahead and the reduction'
        );
        expect(controls).toHaveClass('min-w-0');
        for (let node = limitingSurface.parentElement; node !== null && node !== panel; node = node.parentElement) {
            expect(node.className).not.toMatch(/(?:^|\s)overflow-(?:auto|scroll|x-auto|y-auto)(?:\s|$)/);
        }
    });

    it('renders Chain module screens, % width, disabled Mono below tooltip, and bypassed stage state', () => {
        const warm = PROOF_PRESETS.find((preset) => preset.id === 'warm');
        if (!warm) {
            throw new TypeError('Expected Warm Master factory preset');
        }
        seedState({
            patch: {
                ...warm.patch,
                excBypassed: true,
                imgAutoMonoBass: false,
            },
            truePeakDb: -0.4,
        });

        renderProofPanel();
        const chainControls = screen.getByRole('region', { name: 'Chain controls' });

        expect(within(chainControls).getByRole('slider', { name: 'Imager Width' })).toHaveAttribute(
            'aria-valuetext',
            '100%'
        );
        expect(within(chainControls).getByRole('slider', { name: 'Mono below' })).toHaveAttribute(
            'title',
            'Auto mono bass is off — turn it on in Imager to apply this frequency'
        );
        expect(within(chainControls).getByRole('group', { name: 'Exciter stage' })).toHaveClass('proof-stage-off');
        expect(within(chainControls).getByRole('group', { name: 'EQ stage' })).not.toHaveClass('proof-stage-off');
        expect(within(chainControls).getByText('−0.4').className).toContain('proof-chain-level-danger');
    });

    it('preserves the last active Imager mono-bass crossover across tab switches when Auto mono bass turns off', () => {
        const patch = getProofState(DEVICE_ID).patch;
        seedState({ patch: { ...patch, imgAutoMonoBass: true, imgMonoBassFreq: 110 } });
        renderProofPanel();

        selectSection('Imager');
        const widthSvgBefore = within(screen.getByRole('region', { name: 'Stereo width' })).getByRole('img');
        expect(within(widthSvgBefore).getByText('110 Hz')).toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: 'Imager auto mono bass' }));
        expect(getProofState(DEVICE_ID).patch.imgAutoMonoBass).toBe(false);

        selectSection('EQ');
        selectSection('Imager');

        const widthSvgAfter = within(screen.getByRole('region', { name: 'Stereo width' })).getByRole('img');
        expect(within(widthSvgAfter).getByText('110 Hz')).toBeInTheDocument();
        expect(within(widthSvgAfter).queryByText('120 Hz')).not.toBeInTheDocument();
    });
});
