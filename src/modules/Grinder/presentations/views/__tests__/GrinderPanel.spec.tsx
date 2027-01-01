import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { Container } from '#/infra/di/Container';
import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import { spy } from '#/infra/di/testing/spy';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState, sanitizeTrackSnapshot, type Track, trackStore } from '#/modules/Arrangement/stores';
import { createTrack, getArrangementHandlers } from '#/modules/Arrangement/useCases';
import {
    configureAudioDeviceRuntimeSink,
    initEngineDeviceCollaborators,
    readAudioEngine,
} from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { runProjectLoadTransaction, setProjectIdentityTransitionDependencies } from '#/modules/Project/useCases';

import { grinderNeuralProfileParams } from '../../../models/GrinderNeuralProfileParams';
import { DEFAULT_PATCH } from '../../../models/GrinderPatch';
import { parseGrinderNamFile } from '../../../services/parseGrinderNamFile';
import { grinderNeuralLibraryStore } from '../../../stores/grinderNeuralLibraryStore';
import { getGrinderState, grinderStore } from '../../../stores/grinderStore';
import { grinderNeuralHydration } from '../../../useCases/grinderNeuralHydrationState';
import { beginMicDrag } from '../../../useCases/grinderParamBridge/beginMicDrag';
import { grinderParamBridgeDependencies } from '../../../useCases/grinderParamBridge/grinderParamBridgeDependencies';
import { paramBatcher } from '../../../useCases/grinderParamBridge/helpers';
import { GRINDER_PRESETS } from '../../../useCases/grinderPresets';
import { restoreGrinderNeuralLibrary } from '../../../useCases/restoreGrinderNeuralLibrary';
import { GrinderPanel } from '../GrinderPanel';

const batch = vi.hoisted(() => vi.fn(async () => ({ status: 'no-op', actions: [] })));
const batchOverride = vi.hoisted(() => ({
    fn: null as null | typeof batch,
}));
vi.mock('#/modules/Command/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Command/useCases')>();
    return {
        ...actual,
        executeAppActionBatch: (...args: Parameters<typeof actual.executeAppActionBatch>) =>
            batchOverride.fn
                ? (batchOverride.fn(...(args as Parameters<typeof batch>)) as ReturnType<
                      typeof actual.executeAppActionBatch
                  >)
                : actual.executeAppActionBatch(...args),
    };
});

beforeEach(() => {
    fillCommandRegisteredPorts();
});

registerDeviceEnginePorts();

vi.mock('../../../useCases/importGrinderNeuralModels', () => ({
    importGrinderNeuralModels: vi.fn(async () => []),
}));

vi.mock('../../../useCases/restoreGrinderNeuralLibrary', () => ({
    restoreGrinderNeuralLibrary: vi.fn(async () => undefined),
}));

describe('GrinderPanel', () => {
    const device_id = 'test-device';

    function grinderTrack(parameterValues: Record<string, number>, trackId = 'track-1', deviceId = device_id): Track {
        return {
            ...createTrack({ id: trackId, name: 'Guitar', kind: 'audio' }),
            devices: [{ id: deviceId, name: 'Grinder', type: 'grinder', bypassed: false, parameterValues }],
        };
    }

    function setProjectTracks(tracks: Track[]): void {
        trackStore.set({ tracks, selectedTrackId: tracks[0]?.id ?? null, ghostClips: [] });
    }

    async function mountCommandRuntime(
        tracks: Track[],
        registerCleanup: (fn: () => void) => void,
        selectedTrackId = tracks[0]?.id ?? null
    ) {
        function cleanupRuntime() {
            paramBatcher.cancelAll();
            cleanup();
            clearUndoHistory();
            resetActionReplayAuthority();
            readAudioEngine().setUseCaseDeviceCollaborators(null);
            vi.restoreAllMocks();
            clearHandlerRegistry();
            trackStore.set({ ...defaultTrackState, tracks: [] });
            flushAutomergeStorageWrites();
            removeCrdtDoc('root');
            configureAutomergeStoragePort(null);
            grinderNeuralHydration.resetForProject();
            grinderStore.set({});
        }
        registerCleanup(cleanupRuntime);
        configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('GrinderPanel integration');
        grinderNeuralHydration.resetForProject();
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        trackStore.set({ ...defaultTrackState, selectedTrackId, tracks: sanitizeTrackSnapshot({ tracks }).tracks });
        flushAutomergeStorageWrites();

        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort({
            record: () => [],
            markReverted: () => ({ status: 'unavailable' }),
            clear: () => undefined,
        });
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: () => Promise.resolve() });
        const transition = runProjectLoadTransaction();
        expect(await transition.prepare()).toBe(true);
        expect(transition.activate()).toBe(true);

        const audioWrites: Array<[string, string, string, number]> = [];
        const wire = vi.spyOn(readAudioEngine(), 'setUseCaseDeviceCollaborators');
        initEngineDeviceCollaborators();
        const collaborators = wire.mock.calls[0]?.[0];
        if (!collaborators) {
            throw new Error('Missing AudioEngine parameter receipt wiring');
        }
        vi.spyOn(readAudioEngine(), 'updateDeviceParam').mockImplementation((trackId, deviceId, paramId, value) => {
            const complete = collaborators.captureParameterWriteReceipt(trackId, deviceId, paramId).begin();
            audioWrites.push([trackId, deviceId, paramId, value]);
            complete();
        });
        return {
            audioWrites,
            rawParameterValues(trackId: string, deviceId: string): Record<string, number> {
                flushAutomergeStorageWrites();
                const doc = getCrdtDoc<{ tracks: { tracks: Track[] } }>('root');
                const device = doc?.tracks.tracks
                    .find((track) => track.id === trackId)
                    ?.devices.find((candidate) => candidate.id === deviceId);
                if (!device) {
                    throw new Error(`Missing Grinder ${deviceId} on ${trackId}`);
                }
                return device.parameterValues;
            },
        };
    }

    beforeEach(() => {
        grinderNeuralLibraryStore.set({
            hydrated: true,
            loading: false,
            importing: false,
            error: null,
            restoreError: null,
            entries: [],
        });
        grinderStore.set({
            [device_id]: {
                patch: {
                    ...DEFAULT_PATCH,
                    uiSection: 'lab',
                    gateEnabled: true,
                },
                basePatch: DEFAULT_PATCH,
            },
        });
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
    });

    it.each(['amp', 'browse'] as const)('keeps gain, tone and master in signal order in %s', (section) => {
        grinderStore.set({
            [device_id]: { patch: { ...DEFAULT_PATCH, uiSection: section }, basePatch: DEFAULT_PATCH },
        });
        render(<GrinderPanel deviceId={device_id} />);
        const controls = within(screen.getByRole('region', { name: 'Grinder controls' }));
        const names = controls.getAllByRole('slider').map((slider) => slider.getAttribute('aria-label'));
        expect(names.filter((name) => ['Gain', 'Bass', 'Mid', 'Treble', 'Master'].includes(name ?? ''))).toEqual([
            'Gain',
            'Bass',
            'Mid',
            'Treble',
            'Master',
        ]);
    });

    it('marks the named preset selected through edits and leaves unnamed presets unselected', () => {
        const patch = {
            ...DEFAULT_PATCH,
            uiSection: 'browse' as const,
            name: 'Clean Twin',
            ampModel: 'clean-twin' as const,
            gain: 3,
        };
        grinderStore.set({ [device_id]: { patch, basePatch: DEFAULT_PATCH } });
        render(<GrinderPanel deviceId={device_id} />);
        const presets = within(screen.getByRole('complementary', { name: 'Grinder presets' }));
        const clean = presets.getByRole('button', { name: /^Clean Twin/ });
        const sparkle = presets.getByRole('button', { name: /^Sparkle Clean/ });
        expect(clean).toHaveAttribute('aria-pressed', 'true');
        expect(sparkle).toHaveAttribute('aria-pressed', 'false');
        expect(clean.querySelector('svg.lucide-check[aria-hidden="true"]')).toBeInTheDocument();
        expect(sparkle.querySelector('svg.lucide-check')).not.toBeInTheDocument();
        act(() => grinderStore.set({ [device_id]: { patch: { ...patch, gain: 4 }, basePatch: DEFAULT_PATCH } }));
        expect(clean).toHaveAttribute('aria-pressed', 'true');
        for (const name of ['Init', 'My Rig']) {
            act(() => grinderStore.set({ [device_id]: { patch: { ...patch, name }, basePatch: DEFAULT_PATCH } }));
            expect(
                presets
                    .queryAllByRole('button', { pressed: true })
                    .filter((button) => button.classList.contains('grinder-window'))
            ).toHaveLength(0);
        }
    });

    it('marks the current amp model with an accessible state and visible check', () => {
        grinderStore.set({
            [device_id]: {
                patch: { ...DEFAULT_PATCH, uiSection: 'amp', ampModel: 'lead-jcm' },
                basePatch: DEFAULT_PATCH,
            },
        });
        render(<GrinderPanel deviceId={device_id} />);
        const selected = screen.getByRole('button', { name: 'Lead JCM British · EL34 Focused sustain and cut' });
        const unselected = screen.getByRole('button', { name: 'Clean Twin American · 6L6 Headroom, bloom, glass' });
        expect(selected).toHaveAttribute('aria-pressed', 'true');
        expect(unselected).toHaveAttribute('aria-pressed', 'false');
        expect(selected.querySelector('svg.lucide-check[aria-hidden="true"]')).toBeInTheDocument();
        expect(unselected.querySelector('svg.lucide-check')).not.toBeInTheDocument();
    });

    it('routes Lab gate controls to the mounted Grinder even when another track is selected', async ({
        onTestFinished,
    }) => {
        const otherDeviceId = 'other-grinder';
        const otherPatch = { ...DEFAULT_PATCH, gateThreshold: -36, gateAttack: 8.1, gateRelease: 244 };
        grinderStore.set({
            [device_id]: { patch: { ...DEFAULT_PATCH, uiSection: 'lab' }, basePatch: DEFAULT_PATCH },
            [otherDeviceId]: { patch: otherPatch, basePatch: DEFAULT_PATCH },
        });
        const runtime = await mountCommandRuntime(
            [
                grinderTrack(
                    { gateEnabled: 0, gateThreshold: -36, gateAttack: 8.1, gateRelease: 244 },
                    'track-2',
                    otherDeviceId
                ),
                grinderTrack({ gateEnabled: 1, gateThreshold: -53, gateAttack: 4.2, gateRelease: 175 }),
            ],
            onTestFinished
        );

        render(<GrinderPanel deviceId={device_id} />);
        const panel = within(screen.getByRole('region', { name: 'Grinder controls' }));

        fireEvent.click(panel.getByRole('button', { name: 'Gate On', pressed: true }));
        await waitFor(() =>
            expect(panel.getByRole('button', { name: 'Gate Off', pressed: false })).toBeInTheDocument()
        );
        expect(runtime.audioWrites).toEqual([['track-1', device_id, 'gateEnabled', 0]]);

        fireEvent.click(panel.getByRole('button', { name: 'Gate Off', pressed: false }));
        await waitFor(() =>
            expect(panel.getByRole('button', { name: 'Gate On', pressed: true })).toBeInTheDocument()
        );
        expect(runtime.audioWrites).toEqual([
            ['track-1', device_id, 'gateEnabled', 0],
            ['track-1', device_id, 'gateEnabled', 1],
        ]);

        const controls = [
            ['Gate', 'ArrowUp', 'gateThreshold', -53, -52],
            ['G Atk', 'ArrowDown', 'gateAttack', 4.2, 4.1],
            ['G Rel', 'ArrowUp', 'gateRelease', 175, 176],
        ] as const;
        for (const [name, key, parameter, previous, next] of controls) {
            const knob = panel.getByRole('slider', { name });
            expect(knob).toHaveAttribute('aria-valuenow', String(previous));
            fireEvent.keyDown(knob, { key });
            fireEvent.keyUp(knob, { key });
            expect(knob).toHaveAttribute('aria-valuenow', String(next));
            await waitFor(() => expect(runtime.rawParameterValues('track-1', device_id)[parameter]).toBe(next));
        }

        const writes = [
            ['gateEnabled', 0],
            ['gateEnabled', 1],
            ...controls.flatMap(([, , parameter, , next]) => [
                [parameter, next],
                [parameter, next],
            ]),
        ];
        expect(runtime.audioWrites).toEqual(
            writes.map(([parameter, value]) => ['track-1', device_id, parameter, value])
        );
        expect(runtime.rawParameterValues('track-1', device_id)).toMatchObject(Object.fromEntries(writes));
        expect(getGrinderState(otherDeviceId).patch).toEqual(otherPatch);
    });

    it('should render an enabled drive pedal as pressed when the stored patch enables it', () => {
        grinderStore.set({
            [device_id]: {
                patch: {
                    ...DEFAULT_PATCH,
                    uiSection: 'drive',
                    prePedals: [
                        {
                            id: 'od1',
                            type: 'overdrive',
                            enabled: true,
                            params: { drive: 4.5, tone: 5.5, level: 6.8 },
                        },
                    ],
                },
                basePatch: DEFAULT_PATCH,
            },
        });

        render(<GrinderPanel deviceId={device_id} />);

        expect(screen.getByRole('button', { name: 'Overdrive' })).toHaveAttribute('aria-pressed', 'true');
        for (const parameter of ['Drive', 'Tone', 'Level']) {
            expect(screen.getByRole('slider', { name: `Overdrive ${parameter}` })).toBeInTheDocument();
        }
    });

    it('should show non-duplicated neural status content instead of a repeated mode guide', () => {
        grinderStore.set({
            [device_id]: {
                patch: {
                    ...DEFAULT_PATCH,
                    uiSection: 'neural',
                    engineMode: 'capture',
                    neuralEnabled: true,
                    neuralModelName: 'Factory Voice A',
                    neuralModelFamily: 'NAM-compatible',
                },
                basePatch: DEFAULT_PATCH,
            },
        });

        render(<GrinderPanel deviceId={device_id} />);

        expect(screen.queryByText('Mode guide')).not.toBeInTheDocument();
        expect(screen.getByText('Signal path')).toBeInTheDocument();
        expect(
            screen.getByText(/selecting a library voice now swaps the active built-in capture profile/i)
        ).toBeInTheDocument();
    });

    it('should render the imported captures section in the Neural browser', () => {
        grinderNeuralLibraryStore.set({
            hydrated: true,
            loading: false,
            importing: false,
            error: null,
            restoreError: null,
            entries: [],
        });
        grinderStore.set({
            [device_id]: {
                patch: {
                    ...DEFAULT_PATCH,
                    uiSection: 'neural',
                    engineMode: 'capture',
                    neuralEnabled: true,
                },
                basePatch: DEFAULT_PATCH,
            },
        });

        render(<GrinderPanel deviceId={device_id} />);

        expect(screen.getByText('Imported captures')).toBeInTheDocument();
    });

    it('should keep a patch-only imported fallback visible when the reusable library entry is gone', () => {
        grinderStore.set({
            [device_id]: {
                patch: {
                    ...DEFAULT_PATCH,
                    uiSection: 'neural',
                    engineMode: 'capture',
                    neuralEnabled: true,
                    neuralModelId: 'imported-tight-rhythm',
                    neuralModelName: 'Tight Rhythm',
                    neuralModelFamily: 'NAM import',
                    neuralModelSource: 'imported',
                    neuralPlacement: 'amp-capture',
                    neuralModelProfile: {
                        derivedFrom: 'nam',
                        sourceArchitecture: 'WaveNet',
                        sourceSampleRate: 48_000,
                        sourceWeightCount: 12,
                        preferredTier: 'standard',
                        inputDrive: 1.18,
                        asymmetry: 0.04,
                        outputTrim: 0.9,
                        contourMix: 0.22,
                        recurrentBias: 0.02,
                        convWeights: [
                            [0.1, 0.7, 0.2],
                            [0.09, 0.68, 0.23],
                            [0.12, 0.66, 0.2],
                            [0.11, 0.67, 0.19],
                            [0.08, 0.72, 0.16],
                            [0.07, 0.74, 0.15],
                            [0.13, 0.64, 0.19],
                            [0.1, 0.69, 0.18],
                            [0.09, 0.7, 0.17],
                            [0.11, 0.68, 0.17],
                        ],
                        model: null,
                        modelDigest: null,
                    },
                },
                basePatch: DEFAULT_PATCH,
            },
        });

        render(<GrinderPanel deviceId={device_id} />);

        expect(screen.getByText('Selected in this patch')).toBeInTheDocument();
    });

    it('should expose the current front-end pedal chain order in the drive section', () => {
        grinderStore.set({
            [device_id]: {
                patch: {
                    ...DEFAULT_PATCH,
                    uiSection: 'drive',
                    prePedals: [
                        {
                            id: 'dist1',
                            type: 'distortion',
                            enabled: true,
                            params: { drive: 4.2, tone: 4.4, level: 6.0 },
                        },
                        {
                            id: 'od1',
                            type: 'overdrive',
                            enabled: true,
                            params: { drive: 2.8, tone: 5.2, level: 5.4 },
                        },
                    ],
                },
                basePatch: DEFAULT_PATCH,
            },
        });

        render(<GrinderPanel deviceId={device_id} />);

        expect(screen.getByText('Chain order')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: /1 Distortion/i })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: /2 Overdrive/i })).toBeInTheDocument();
    });

    it('should expose a direct room control in the cab section', () => {
        grinderStore.set({
            [device_id]: {
                patch: {
                    ...DEFAULT_PATCH,
                    uiSection: 'cab',
                },
                basePatch: DEFAULT_PATCH,
            },
        });

        render(<GrinderPanel deviceId={device_id} />);

        expect(screen.getByText('Room')).toBeInTheDocument();
    });

    it('should expose cabinet voice, cabinet mode, and routing preset controls in the cab section', () => {
        grinderStore.set({
            [device_id]: {
                patch: {
                    ...DEFAULT_PATCH,
                    uiSection: 'cab',
                    cabType: 'parametric',
                    cabIrId: '2x12-open',
                    routingMode: 'parallel',
                },
                basePatch: DEFAULT_PATCH,
            },
        });

        render(<GrinderPanel deviceId={device_id} />);

        expect(screen.getByText('Cab voice')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: '2x12 Open' })).toBeInTheDocument();
        expect(screen.getByText('Cab mode')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Parametric' })).toBeInTheDocument();
        expect(screen.getByText('Routing preset')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Parallel' })).toBeInTheDocument();
    });

    it('should render mic 2 position controls only when mic 2 is enabled', () => {
        grinderStore.set({
            [device_id]: {
                patch: {
                    ...DEFAULT_PATCH,
                    uiSection: 'cab',
                    mic2: { ...DEFAULT_PATCH.mic2, enabled: true },
                },
                basePatch: DEFAULT_PATCH,
            },
        });

        const enabled_view = render(<GrinderPanel deviceId={device_id} />);
        expect(within(enabled_view.container).getByText('Mic 2')).toBeInTheDocument();
        for (const mic of ['Mic 1', 'Mic 2']) {
            for (const parameter of ['horizontal position', 'vertical position', 'distance']) {
                expect(
                    within(enabled_view.container).getByRole('slider', { name: `${mic} ${parameter}` })
                ).toBeInTheDocument();
            }
        }
        enabled_view.unmount();

        grinderStore.set({
            [device_id]: {
                patch: {
                    ...DEFAULT_PATCH,
                    uiSection: 'cab',
                    mic2: { ...DEFAULT_PATCH.mic2, enabled: false },
                },
                basePatch: DEFAULT_PATCH,
            },
        });

        const disabled_view = render(<GrinderPanel deviceId={device_id} />);
        expect(within(disabled_view.container).queryByText('Mic 2')).not.toBeInTheDocument();
    });

    describe('cabinet edits', () => {
        const otherDeviceId = 'other-grinder';
        const otherPatch = { ...DEFAULT_PATCH, mic1: { ...DEFAULT_PATCH.mic1, positionX: 0.91 } };
        const cabTracks = () => [
            grinderTrack({
                mic1PositionX: 0.24,
                mic1PositionY: 0.38,
                mic1Distance: 0.46,
                mic2Enabled: 1,
                mic2PositionX: 0.62,
                mic2PositionY: 0.73,
                mic2Distance: 0.87,
            }),
            grinderTrack({ mic1PositionX: 0.91 }, 'track-2', otherDeviceId),
        ];

        it('applies cabinet voice, mode and routing choices to the selected Grinder', async ({ onTestFinished }) => {
            grinderStore.set({
                [device_id]: { patch: { ...DEFAULT_PATCH, uiSection: 'cab' }, basePatch: DEFAULT_PATCH },
                [otherDeviceId]: { patch: otherPatch, basePatch: DEFAULT_PATCH },
            });
            const runtime = await mountCommandRuntime(cabTracks(), onTestFinished);

            render(<GrinderPanel deviceId={device_id} />);
            const panel = within(screen.getByRole('region', { name: 'Grinder controls' }));

            const choices = [
                ['4x12 Tight', '1x12 Combo', 'cabIrSlot', 2],
                ['Both', 'Parametric', 'cabType', 1],
                ['Serial', 'Dual Amp', 'routingMode', 3],
            ] as const;

            for (const [previous, next, parameter, value] of choices) {
                const oldChoice = panel.getByRole('button', { name: previous, pressed: true });
                const newChoice = panel.getByRole('button', { name: next, pressed: false });
                runtime.audioWrites.length = 0;
                fireEvent.click(newChoice);

                await waitFor(() => expect(newChoice).toHaveAttribute('aria-pressed', 'true'));
                expect(oldChoice).toHaveAttribute('aria-pressed', 'false');
                expect(runtime.audioWrites.filter(([, , key]) => key === parameter)).toEqual([
                    ['track-1', device_id, parameter, value],
                ]);
                expect(runtime.rawParameterValues('track-1', device_id)[parameter]).toBe(value);
            }

            expect(getGrinderState(device_id).patch).toMatchObject({
                cabIrId: '1x12-combo',
                cabType: 'parametric',
                routingMode: 'dual-amp',
            });
            expect(getGrinderState(otherDeviceId).patch).toEqual(otherPatch);
        });

        describe('speaker field and microphone knobs', () => {
            const outputs = spy<typeof grinderParamBridgeDependencies>();

            beforeEach(() => {
                outputs.updateDeviceParam.mockClear();
                injectDependencies(beginMicDrag, {
                    ...grinderParamBridgeDependencies,
                    updateDeviceParam: outputs.updateDeviceParam,
                    updateDevicePatch: outputs.updateDevicePatch,
                    persistDeviceParam: outputs.persistDeviceParam,
                });
                setProjectTracks(cabTracks());
                grinderStore.set({
                    [device_id]: { patch: { ...DEFAULT_PATCH, uiSection: 'cab' }, basePatch: DEFAULT_PATCH },
                    [otherDeviceId]: { patch: otherPatch, basePatch: DEFAULT_PATCH },
                });
            });

            afterEach(() => {
                batchOverride.fn = null;
                Container.clear();
            });

            it('omits a disabled second microphone and keeps the first available', () => {
                setProjectTracks([grinderTrack({ mic2Enabled: 0 })]);
                const { field } = fieldFixture();
                expect(within(field).queryByText('2')).not.toBeInTheDocument();
                expect(within(field).getByText('1')).toBeVisible();
            });

            function fieldFixture() {
                batchOverride.fn = batch;
                batch.mockClear();
                render(<GrinderPanel deviceId={device_id} />);
                const field = screen.getByLabelText('Speaker field preview');
                vi.spyOn(field, 'getBoundingClientRect').mockReturnValue(new DOMRect(10, 20, 100, 200));
                const capture = vi.fn();
                Object.defineProperty(field, 'setPointerCapture', { value: capture });
                return { field, capture };
            }

            it.each([1, 2])('moves only mic %i and groups the two axes for undo', (mic) => {
                const { field, capture } = fieldFixture();
                const handle = within(field).getByText(String(mic));
                fireEvent.pointerDown(handle, { pointerId: 7, button: 0 });
                expect(capture).toHaveBeenCalledWith(7);
                fireEvent.pointerMove(field, { pointerId: 8, clientX: 15, clientY: 20 });
                expect(outputs.updateDeviceParam).not.toHaveBeenCalled();
                fireEvent.pointerMove(field, { pointerId: 7, clientX: 80, clientY: 100 });
                expect(handle.parentElement).toHaveStyle({ left: '70%', top: '40%' });
                const x = `mic${mic}PositionX`;
                const y = `mic${mic}PositionY`;
                expect(outputs.updateDeviceParam.mock.calls).toEqual([
                    ['track-1', device_id, x, 0.7],
                    ['track-1', device_id, y, 0.4],
                ]);
                expect(batch).not.toHaveBeenCalled();
                fireEvent.pointerUp(field, { pointerId: 7, clientX: 140, clientY: 10 });
                expect(batch).toHaveBeenCalledExactlyOnceWith(
                    [
                        {
                            type: 'setDeviceParameter',
                            payload: expect.objectContaining({
                                deviceId: device_id,
                                paramId: x,
                                value: 1,
                                expectedDeviceIds: [device_id],
                                expectedTrackFrozen: false,
                            }),
                        },
                        {
                            type: 'setDeviceParameter',
                            payload: expect.objectContaining({ deviceId: device_id, paramId: y, value: 0 }),
                        },
                    ],
                    expect.objectContaining({ groupId: expect.any(String), source: 'manual' })
                );
                fireEvent.pointerMove(field, { pointerId: 7, clientX: 50, clientY: 30 });
                expect(outputs.updateDeviceParam.mock.calls.slice(2)).toEqual([
                    ['track-1', device_id, x, 1],
                    ['track-1', device_id, y, 0],
                ]);
                expect(getGrinderState(otherDeviceId).patch).toEqual(otherPatch);
            });

            it('leaves a frozen track untouched before pointer capture', () => {
                const track = grinderTrack({ mic2Enabled: 1 });
                track.frozen = true;
                setProjectTracks([track]);
                const { field, capture } = fieldFixture();
                fireEvent.pointerDown(within(field).getByText('2'), { pointerId: 7, button: 0 });
                fireEvent.pointerMove(field, { pointerId: 7, clientX: 80, clientY: 100 });
                fireEvent.pointerUp(field, { pointerId: 7, clientX: 80, clientY: 100 });
                expect(capture).not.toHaveBeenCalled();
                expect(outputs.updateDeviceParam).not.toHaveBeenCalled();
                expect(batch).not.toHaveBeenCalled();
            });

            it('restores the preview if the field collapses before release', () => {
                const { field, capture } = fieldFixture();
                const handle = within(field).getByText('2');
                fireEvent.pointerDown(handle, { pointerId: 7, button: 0 });
                expect(capture).toHaveBeenCalledWith(7);
                fireEvent.pointerMove(field, { pointerId: 7, clientX: 80, clientY: 100 });
                expect(handle.parentElement).toHaveStyle({ left: '70%', top: '40%' });
                vi.mocked(field.getBoundingClientRect).mockReturnValue(new DOMRect());
                fireEvent.pointerUp(field, { pointerId: 7, clientX: 80, clientY: 100 });
                expect(batch).not.toHaveBeenCalled();
                expect(outputs.updateDeviceParam.mock.calls.slice(-2)).toEqual([
                    ['track-1', device_id, 'mic2PositionX', 0.62],
                    ['track-1', device_id, 'mic2PositionY', 0.73],
                ]);
                expect(handle.parentElement).toHaveStyle({ left: '62%', top: '73%' });
            });

            it.each(['freeze', 'chain'])('stops writing after a track %s change', (change) => {
                const { field } = fieldFixture();
                fireEvent.pointerDown(within(field).getByText('2'), { pointerId: 7, button: 0 });
                const track = grinderTrack({ mic2Enabled: 1, mic2PositionX: 0.62, mic2PositionY: 0.73 });
                if (change === 'freeze') {
                    track.frozen = true;
                } else {
                    track.devices.push({ id: 'next', name: 'EQ', type: 'eq', bypassed: false, parameterValues: {} });
                }
                act(() => setProjectTracks([track]));
                fireEvent.pointerMove(field, { pointerId: 7, clientX: 80, clientY: 100 });
                fireEvent.pointerUp(field, { pointerId: 7, clientX: 80, clientY: 100 });
                expect(outputs.updateDeviceParam).not.toHaveBeenCalled();
                expect(batch).not.toHaveBeenCalled();
            });

            it('restores the selected microphone on cancellation without a commit', () => {
                const { field } = fieldFixture();
                const handle = within(field).getByText('2');
                fireEvent.pointerDown(handle, { pointerId: 7, button: 0 });
                fireEvent.pointerMove(field, { pointerId: 7, clientX: 80, clientY: 100 });
                fireEvent.pointerCancel(field, { pointerId: 7 });
                fireEvent.pointerUp(field, { pointerId: 7, clientX: 60, clientY: 80 });
                expect(batch).not.toHaveBeenCalled();
                expect(outputs.updateDeviceParam.mock.calls.slice(-2)).toEqual([
                    ['track-1', device_id, 'mic2PositionX', 0.62],
                    ['track-1', device_id, 'mic2PositionY', 0.73],
                ]);
                expect(handle.parentElement).toHaveStyle({ left: '62%', top: '73%' });
            });
        });

        it('routes each microphone knob to its own position or distance parameter', async ({ onTestFinished }) => {
            grinderStore.set({
                [device_id]: { patch: { ...DEFAULT_PATCH, uiSection: 'cab' }, basePatch: DEFAULT_PATCH },
                [otherDeviceId]: { patch: otherPatch, basePatch: DEFAULT_PATCH },
            });
            const runtime = await mountCommandRuntime(cabTracks(), onTestFinished);

            render(<GrinderPanel deviceId={device_id} />);
            const panel = within(screen.getByRole('region', { name: 'Grinder controls' }));
            const controls = [
                ['Mic 1 horizontal position', 'ArrowRight', 'mic1PositionX', 0.25],
                ['Mic 1 vertical position', 'ArrowLeft', 'mic1PositionY', 0.37],
                ['Mic 1 distance', 'ArrowRight', 'mic1Distance', 0.47],
                ['Mic 2 horizontal position', 'ArrowLeft', 'mic2PositionX', 0.61],
                ['Mic 2 vertical position', 'ArrowRight', 'mic2PositionY', 0.74],
                ['Mic 2 distance', 'ArrowLeft', 'mic2Distance', 0.86],
            ] as const;

            for (const [name, key, parameter, value] of controls) {
                const knob = panel.getByRole('slider', { name });
                fireEvent.keyDown(knob, { key });
                fireEvent.keyUp(knob, { key });
                expect(knob).toHaveAttribute('aria-valuenow', String(value));
                await waitFor(() => expect(runtime.rawParameterValues('track-1', device_id)[parameter]).toBe(value));
            }

            expect(runtime.audioWrites).toEqual(
                controls.flatMap(([, , parameter, value]) => [
                    ['track-1', device_id, parameter, value],
                    ['track-1', device_id, parameter, value],
                ])
            );
            expect(getGrinderState(otherDeviceId).patch).toEqual(otherPatch);
        });
    });

    it('should display the shared compressor threshold default in the drive section', () => {
        grinderStore.set({
            [device_id]: {
                patch: {
                    ...DEFAULT_PATCH,
                    uiSection: 'drive',
                    prePedals: [],
                },
                basePatch: DEFAULT_PATCH,
            },
        });

        render(<GrinderPanel deviceId={device_id} />);

        // The drive deck falls back to the shared default threshold (-24 dB), matching
        // what the audio sync sends to the worklet.
        expect(screen.getByText('-24.0 dB')).toBeInTheDocument();
    });

    it('should show snapshot recall controls when the patch contains stored snapshots', () => {
        grinderStore.set({
            [device_id]: {
                patch: {
                    ...DEFAULT_PATCH,
                    snapshots: [
                        { id: 'clean', name: 'Clean', paramOverrides: { gain: 3 }, bypassStates: { od1: false } },
                        { id: 'drive', name: 'Drive', paramOverrides: { gain: 7 }, bypassStates: { od1: true } },
                    ],
                    activeSnapshot: 1,
                    gain: 7,
                    prePedals: [{ id: 'od1', type: 'overdrive', enabled: true, params: {} }],
                },
                basePatch: {
                    ...DEFAULT_PATCH,
                    prePedals: [{ id: 'od1', type: 'overdrive', enabled: false, params: {} }],
                },
            },
        });

        render(<GrinderPanel deviceId={device_id} />);

        expect(screen.getByText('Snapshots')).toBeInTheDocument();
        const snapshots_section = screen.getByText('Snapshots').parentElement;

        expect(snapshots_section).not.toBeNull();
        expect(within(snapshots_section as HTMLElement).getByRole('button', { name: 'Clean' })).toBeInTheDocument();
        expect(within(snapshots_section as HTMLElement).getByRole('button', { name: 'Drive' })).toHaveAttribute(
            'aria-pressed',
            'true'
        );
    });

    it('reflects Live Rig recall after real project parameter persistence and hydration', async ({
        onTestFinished,
    }) => {
        const runtime = await mountCommandRuntime([grinderTrack({})], onTestFinished);

        render(<GrinderPanel deviceId={device_id} />);
        fireEvent.change(screen.getByLabelText('Search Grinder presets'), { target: { value: 'Live Rig' } });
        fireEvent.click(screen.getByRole('button', { name: /Live Rig.*Performance/i }));
        await waitFor(() => expect(getGrinderState(device_id).patch.gain).toBe(6));
        function evidence() {
            const state = getGrinderState(device_id);
            return {
                stored: runtime.rawParameterValues('track-1', device_id),
                patch: { gain: state.patch.gain, pre: state.patch.prePedals, post: state.patch.postPedals },
                base: { gain: state.basePatch.gain, pre: state.basePatch.prePedals, post: state.basePatch.postPedals },
            };
        }
        const before = evidence();
        expect(before.stored).toMatchObject({ gain: 6, gateEnabled: 1, gateThreshold: -50, preCompressorEnabled: 1 });
        expect(before.stored).not.toHaveProperty('preOverdriveEnabled');
        expect(before.stored).not.toHaveProperty('postOverdriveEnabled');
        expect(before.base.pre.map((pedal) => pedal.id)).toEqual(['comp1', 'od1']);
        expect(before.base.post).toEqual([]);
        const section = screen.getByText('Snapshots').parentElement;
        if (!section) {
            throw new Error('Missing snapshot controls');
        }
        const clean = within(section).getByRole('button', { name: /^Clean$/ });
        const drive = within(section).getByRole('button', { name: /^Drive$/ });
        expect(clean).toHaveAttribute('aria-pressed', 'false');
        expect(drive).toHaveAttribute('aria-pressed', 'false');
        fireEvent.click(drive);
        await waitFor(() => expect(drive).toHaveAttribute('aria-pressed', 'true'));
        const after = evidence();
        expect(after.stored).toMatchObject({ gain: 7, preOverdriveEnabled: 1 });
        expect(after.patch.pre.find((pedal) => pedal.id === 'od1')?.enabled).toBe(true);
        expect(after.base).toEqual(before.base);
        fireEvent.click(clean);
        await waitFor(() => expect(clean).toHaveAttribute('aria-pressed', 'true'));
        expect(evidence().stored).toMatchObject({ gain: 3, preOverdriveEnabled: 0 });
        await executeAppAction({
            type: 'setDeviceParameter',
            payload: { deviceId: device_id, paramId: 'postOverdriveEnabled', value: 1 },
        });
        await waitFor(() =>
            expect(getGrinderState(device_id).patch.postPedals.find((pedal) => pedal.id === 'od1')?.enabled).toBe(true)
        );
        expect(clean).toHaveAttribute('aria-pressed', 'true');
        await executeAppAction({
            type: 'setDeviceParameter',
            payload: { deviceId: device_id, paramId: 'preOverdriveEnabled', value: 1 },
        });
        await waitFor(() => expect(clean).toHaveAttribute('aria-pressed', 'false'));
        expect(drive).toHaveAttribute('aria-pressed', 'false');
    });

    it('shows a snapshot selected only while Live Rig controls match it', async ({ onTestFinished }) => {
        const liveRig = GRINDER_PRESETS.find((preset) => preset.id === 'gr-live-rig');
        if (!liveRig) {
            throw new Error('Missing Live Rig preset');
        }
        grinderStore.set({ [device_id]: { patch: liveRig.patch, basePatch: liveRig.patch } });
        const runtime = await mountCommandRuntime([grinderTrack({ gain: 6, preOverdriveOrder: 1 })], onTestFinished);

        render(<GrinderPanel deviceId={device_id} />);
        const snapshotSection = screen.getByText('Snapshots').parentElement;
        if (!snapshotSection) {
            throw new Error('Missing snapshot controls');
        }
        const clean = within(snapshotSection).getByRole('button', { name: /^Clean$/ });
        const drive = within(snapshotSection).getByRole('button', { name: /^Drive$/ });
        expect(clean).toHaveAttribute('aria-pressed', 'false');
        expect(drive).toHaveAttribute('aria-pressed', 'false');
        fireEvent.click(drive);
        await waitFor(() => expect(drive).toHaveAttribute('aria-pressed', 'true'));
        expect(getGrinderState(device_id).patch.gain).toBe(7);
        expect(getGrinderState(device_id).patch.prePedals.find((pedal) => pedal.id === 'od1')?.enabled).toBe(true);
        fireEvent.click(clean);
        await waitFor(() => expect(clean).toHaveAttribute('aria-pressed', 'true'));
        expect(getGrinderState(device_id).patch.gain).toBe(3);
        expect(getGrinderState(device_id).patch.prePedals.find((pedal) => pedal.id === 'od1')?.enabled).toBe(false);
        act(() => setProjectTracks([grinderTrack({ gain: 7, preOverdriveOrder: 1, preOverdriveEnabled: 1 })]));
        await waitFor(() => expect(getGrinderState(device_id).patch.gain).toBe(7));
        expect(drive).toHaveAttribute('aria-pressed', 'true');
        act(() => setProjectTracks([grinderTrack({ gain: 6, preOverdriveOrder: 1 })]));
        await waitFor(() => expect(getGrinderState(device_id).patch.gain).toBe(6));
        expect(clean).toHaveAttribute('aria-pressed', 'false');
        expect(drive).toHaveAttribute('aria-pressed', 'false');
    });

    it('should disable the Import NAM trigger while the shared store reports an import in flight', () => {
        grinderNeuralLibraryStore.set({
            hydrated: true,
            loading: true,
            importing: true,
            error: null,
            restoreError: null,
            entries: [],
        });
        grinderStore.set({
            [device_id]: {
                patch: {
                    ...DEFAULT_PATCH,
                    uiSection: 'neural',
                    engineMode: 'capture',
                    neuralEnabled: true,
                },
                basePatch: DEFAULT_PATCH,
            },
        });

        const importing_view = render(<GrinderPanel deviceId={device_id} />);
        const importing_button = within(importing_view.container).getByRole('button', { name: 'Importing…' });
        expect(importing_button).toBeDisabled();
        importing_view.unmount();

        grinderNeuralLibraryStore.set({
            hydrated: true,
            loading: false,
            importing: false,
            error: null,
            restoreError: null,
            entries: [],
        });

        const idle_view = render(<GrinderPanel deviceId={device_id} />);
        expect(within(idle_view.container).getByRole('button', { name: 'Import NAM' })).toBeEnabled();
    });

    it('labels the Gain parameter knob with an accessible name', () => {
        // The GrinderKnob helper renders the label as a sibling span; the knob
        // itself must carry the name too (not fall back to the generic
        // "Parameter control"), so each param knob is addressable. The Gain knob
        // lives in the amp section.
        grinderStore.set({
            [device_id]: {
                patch: { ...DEFAULT_PATCH, uiSection: 'amp' },
                basePatch: DEFAULT_PATCH,
            },
        });
        render(<GrinderPanel deviceId={device_id} />);
        expect(screen.getByRole('slider', { name: 'Gain' })).toBeInTheDocument();
    });

    it('reconciles a mounted control when project truth changes or removes its value', async () => {
        grinderStore.set({
            [device_id]: {
                patch: { ...DEFAULT_PATCH, uiSection: 'amp', gain: 8 },
                basePatch: DEFAULT_PATCH,
            },
        });
        setProjectTracks([grinderTrack({ gain: 8 })]);

        render(<GrinderPanel deviceId={device_id} />);
        const gain = screen.getByRole('slider', { name: 'Gain' });
        expect(gain).toHaveAttribute('aria-valuenow', '8');

        act(() => {
            setProjectTracks([grinderTrack({ gain: 9 }, 'duplicate-a'), grinderTrack({ gain: 1 }, 'duplicate-b')]);
        });
        expect(gain).toHaveAttribute('aria-valuenow', '8');

        const nestedProjectValues = { cabIrSlot: 1, neuralModelSlot: 2, mic1PositionX: 0.8, preCompressorEnabled: 1 };
        act(() => {
            setProjectTracks([grinderTrack({ gain: 99, channel: 1.5, ...nestedProjectValues })]);
        });
        await waitFor(() => expect(gain).toHaveAttribute('aria-valuenow', '10'));
        expect(grinderStore.value?.[device_id]?.patch).toMatchObject({
            channel: 1,
            cabIrId: '2x12-open',
            neuralModelId: 'vintage-stack-c',
            mic1: { positionX: 0.8 },
            prePedals: [{ type: 'compressor', enabled: true }],
        });

        act(() => setProjectTracks([grinderTrack({})]));
        await waitFor(() => expect(gain).toHaveAttribute('aria-valuenow', String(DEFAULT_PATCH.gain)));
    });

    it('shows the current preset and loaded amp in Presets', () => {
        grinderStore.set({
            [device_id]: {
                patch: { ...DEFAULT_PATCH, uiSection: 'browse', name: 'My Rig', ampModel: 'ac30-tb' },
                basePatch: DEFAULT_PATCH,
            },
        });
        render(<GrinderPanel deviceId={device_id} />);
        expect(screen.getByText('Current preset: My Rig · AC30 Top Boost')).toBeVisible();
    });

    it('keeps preset search and filters when switching to the amp lineup', () => {
        render(<GrinderPanel deviceId={device_id} />);
        const search = screen.getByRole('searchbox', { name: 'Search Grinder presets' });
        fireEvent.change(search, { target: { value: 'rectifier heavy' } });
        const browser = within(screen.getByRole('complementary', { name: 'Grinder presets' }));
        expect(browser.getByRole('button', { name: /Rectifier Heavy/ })).toBeInTheDocument();
        expect(browser.queryByRole('button', { name: /Sparkle Clean/ })).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Amp' }));
        expect(screen.getByRole('button', { name: /Custom/ })).toBeInTheDocument();
        expect(screen.getByRole('searchbox', { name: 'Search Grinder presets' })).toBe(search);
        fireEvent.click(screen.getByRole('button', { name: 'Presets' }));
        expect(search).toHaveValue('rectifier heavy');
        expect(browser.getByRole('button', { name: /Rectifier Heavy/ })).toBeInTheDocument();
    });

    it('hydrates imported NAM model identity when the neural library finishes restoring after mount', async () => {
        const entry = parseGrinderNamFile({
            file_name: 'Studio Crunch.nam',
            file_text: JSON.stringify({
                architecture: 'Linear',
                version: '0.5.4',
                sample_rate: 48_000,
                config: { receptive_field: 2, bias: false },
                weights: [0.25, -0.5],
            }),
        });
        const importedParams = {
            neuralEnabled: 1,
            engineMode: 1,
            neuralModelMode: 1,
            ...Object.fromEntries(grinderNeuralProfileParams(entry.profile)),
        };
        grinderNeuralLibraryStore.set({
            hydrated: false,
            loading: true,
            importing: false,
            error: null,
            restoreError: null,
            entries: [],
        });
        setProjectTracks([grinderTrack(importedParams)]);

        render(<GrinderPanel deviceId={device_id} />);
        expect(getGrinderState(device_id).patch.neuralModelProfile?.model).toBeNull();

        act(() => {
            grinderNeuralLibraryStore.set({
                hydrated: true,
                loading: false,
                importing: false,
                error: null,
                restoreError: null,
                entries: [entry],
            });
        });

        await waitFor(() => {
            expect(getGrinderState(device_id).patch.neuralModelName).toBe(entry.name);
            expect(getGrinderState(device_id).patch.neuralModelProfile?.model).not.toBeNull();
        });
    });

    it('runs the neural-library restore effect before project hydration on mount', async () => {
        grinderNeuralLibraryStore.set({
            hydrated: false,
            loading: false,
            importing: false,
            error: null,
            restoreError: null,
            entries: [],
        });
        setProjectTracks([grinderTrack({ gain: 8 })]);

        let gainWhenRestoreRan: number | undefined;
        vi.mocked(restoreGrinderNeuralLibrary).mockImplementationOnce(async () => {
            gainWhenRestoreRan = getGrinderState(device_id).patch.gain;
        });

        render(<GrinderPanel deviceId={device_id} />);

        await waitFor(() => expect(getGrinderState(device_id).patch.gain).toBe(8));
        expect(gainWhenRestoreRan).toBe(DEFAULT_PATCH.gain);
    });
});
