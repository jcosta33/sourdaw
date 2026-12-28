import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import { type MidiNoteOffPayload, type MidiNoteOnPayload, type MidiPedalCcPayload } from '#/modules/MIDI/events';

import { createGrandBouleStore, resetGrandBouleStores } from '../../../stores/grandBouleStore';
import { setGrandBouleEventBus } from '../../../useCases/grandBouleEventBus';
import { initGrandBouleSubscribers } from '../../../useCases/grandBouleSubscriber';
import { GrandBoulePanel } from '../GrandBoulePanel';

const projectTrackState = vi.hoisted(() => ({
    current: null as null | {
        tracks: { id: string; devices: { id: string; parameterValues: Record<string, number> }[] }[];
        selectedTrackId: string | null;
        ghostClips: never[];
    },
}));

const runtime = vi.hoisted(() => ({
    nodes: [] as { deviceId: string; grandBouleControls: unknown }[],
    read: vi.fn(),
}));

vi.mock('#/infra/store/useStore', () => ({
    useStore: vi.fn((store: { value?: unknown }, defaultValue: unknown) => {
        if (
            projectTrackState.current !== null &&
            defaultValue !== null &&
            typeof defaultValue === 'object' &&
            'tracks' in defaultValue
        ) {
            return projectTrackState.current;
        }
        return store.value ?? defaultValue;
    }),
}));

// Non-spread listing of defaultTrackState and trackStore — GrandBoulePanel imports both; helpers.ts and commitGrandBouleDeviceState.ts import trackStore for Mix knob commits.
vi.mock('#/modules/Arrangement/stores', () => ({
    defaultTrackState: { tracks: [], selectedTrackId: null, ghostClips: [] },
    trackStore: {
        get value() {
            return projectTrackState.current;
        },
    },
}));

// The panel fixture supplies parameter laws and engine lookup without a live project transaction.
vi.mock('#/modules/Arrangement/useCases', () => ({
    captureDevicePatchCommitValidation: () => null,
    clampDeviceParameterValue: ({ value }: { value: number }) => value,
    getAllTracks: () => [],
    quantiseDeviceParameterValue: ({ value }: { value: number }) => value,
}));

// The strip seam holds only the runtime nodes each case installs; native writes remain observable
// through the existing panel tests without constructing an audio engine.
vi.mock('#/modules/AudioEngine/useCases', () => ({
    ensureTrackStrip: () => ({ deviceNodes: runtime.nodes, analyserNode: null }),
    getTrackStrip: () => {
        runtime.read();
        return { deviceNodes: runtime.nodes, analyserNode: null };
    },
    getAudioSampleRate: () => 44100,
    sendNativeLiveMidiControl: async () => true,
    isDeviceCarriedByNativeSession: () => false,
    startNativeGrandBoulePreviewNote: () => undefined,
    writeNativeBuiltinParameters: () => {},
}));

const hydrateGrandBouleConfigFromProject = vi.hoisted(() => vi.fn());

vi.mock('../../../useCases/hydrateGrandBouleConfigFromProject', () => ({ hydrateGrandBouleConfigFromProject }));

const executeAppAction = vi.hoisted(() =>
    vi.fn((action: { type: string; payload: { deviceId: string; paramId: string; value: number } }): Promise<void> => {
        const state = projectTrackState.current;
        if (state === null || action.type !== 'setDeviceParameter') {
            return Promise.resolve();
        }
        projectTrackState.current = {
            ...state,
            tracks: state.tracks.map((track) => ({
                ...track,
                devices: track.devices.map((device) =>
                    device.id === action.payload.deviceId
                        ? {
                              ...device,
                              parameterValues: {
                                  ...device.parameterValues,
                                  [action.payload.paramId]: action.payload.value,
                              },
                          }
                        : device
                ),
            })),
        };
        return Promise.resolve();
    })
);

const executeUserAppAction = executeAppAction;

// Non-spread listing of the dispatchers — helpers.ts imports executeUserAppAction and
// commitGrandBouleDeviceState.ts imports executeAppAction, both bound to one mock that
// writes authoritative parameter truth for parameter and morph commits.
vi.mock('#/modules/Command/useCases', () => ({
    executeAppAction,
    executeUserAppAction: executeAppAction,
    describeAppActionRefusal: vi.fn(() => ''),
    isAppActionAdmissionRefusal: vi.fn(() => false),
    isAppActionConflictError: vi.fn(() => false),
    REDO_NOT_APPLIED: Symbol('REDO_NOT_APPLIED'),
    isAppActionCommittedError: vi.fn(() => false),
    pushUndoEntry: vi.fn(),
    resetActionReplayAuthority: vi.fn(),
    syncActionReplayMetadata: vi.fn(),
}));

const mockEventBus = {
    emit: vi.fn().mockResolvedValue(undefined),
    on: vi.fn(() => () => {}),
};

describe('GrandBoulePanel', () => {
    beforeEach(() => {
        Container.clear();
        setGrandBouleEventBus(mockEventBus);
        resetGrandBouleStores();
        projectTrackState.current = null;
        runtime.nodes = [];
        vi.clearAllMocks();
    });

    it('enters the Grand Boule controls from a button and scrolls only while the region is focused', () => {
        render(<GrandBoulePanel deviceId="dev-1" />);
        const controls = screen.getByRole('region', { name: 'Grand Boule controls' });
        Object.defineProperties(controls, {
            clientHeight: { value: 120 },
            scrollHeight: { value: 620 },
        });
        const entry = screen.getByRole('button', { name: 'Focus Grand Boule controls' });
        expect(controls).toHaveAttribute('tabindex', '-1');
        expect(controls).not.toContainElement(entry);
        entry.focus();
        expect(entry).toHaveFocus();
        // jsdom does not synthesize the native button click from Enter.
        fireEvent.click(entry, { detail: 0 });
        expect(controls).toHaveFocus();

        expect(fireEvent.keyDown(controls, { key: 'PageDown' })).toBe(false);
        expect(controls.scrollTop).toBe(120);
        fireEvent.keyDown(controls, { key: 'PageDown' });
        expect(controls.scrollTop).toBe(240);
        fireEvent.keyDown(controls, { key: 'PageUp' });
        expect(controls.scrollTop).toBe(120);

        const microphone = within(controls).getByRole('combobox', { name: 'Microphone position' });
        microphone.focus();
        expect(microphone).toHaveFocus();
        expect(fireEvent.keyDown(microphone, { key: 'End' })).toBe(true);
        expect(controls.scrollTop).toBe(120);

        entry.focus();
        fireEvent.click(entry, { detail: 0 });
        expect(controls).toHaveFocus();
        expect(controls.scrollTop).toBe(120);
        expect(fireEvent.keyDown(controls, { key: 'End', shiftKey: true })).toBe(true);
        expect(controls.scrollTop).toBe(120);
        fireEvent.keyDown(controls, { key: 'End' });
        expect(controls.scrollTop).toBe(500);
        fireEvent.keyDown(controls, { key: 'PageDown' });
        expect(controls.scrollTop).toBe(500);
        fireEvent.keyDown(controls, { key: 'Home' });
        expect(controls.scrollTop).toBe(0);
        fireEvent.keyDown(controls, { key: 'PageUp' });
        expect(controls.scrollTop).toBe(0);
    });

    it('renders the engine readiness tile as "idle" with no live engine', () => {
        render(<GrandBoulePanel deviceId="dev-1" />);
        expect(screen.getByText('idle')).toBeInTheDocument();
    });

    it('refreshes the first open panel when its addressed runtime becomes ready', async () => {
        const bus = createEventBus<{
            'audioDevice.loaded': { deviceId: string; deviceType: string };
            'audioDevice.removed': { deviceId: string; deviceType: string };
            'midi.noteOn': MidiNoteOnPayload;
            'midi.noteOff': MidiNoteOffPayload;
            'midi.pedalCc': MidiPedalCcPayload;
        }>();
        setGrandBouleEventBus(bus);
        const stopSubscriber = initGrandBouleSubscribers({ eventBus: bus, logger: { info: vi.fn() } });
        projectTrackState.current = {
            tracks: [{ id: 'track-1', devices: [{ id: 'dev-1', parameterValues: {} }] }],
            selectedTrackId: 'track-1',
            ghostClips: [],
        };
        const tracks = projectTrackState.current.tracks;
        const retirement = new AbortController();
        const releaseOriginal = vi.fn();
        const controls = {
            startPreviewNote: vi.fn<(note: number, velocity: number) => (() => void) | undefined>(
                () => releaseOriginal
            ),
            retirement: retirement.signal,
            ready: true,
            noteOn: vi.fn<(note: number, velocity: number) => void>(),
            noteOff: vi.fn<(note: number) => void>(),
            noteOnMidi2: vi.fn(),
            setParam: vi.fn(),
            setSustain: vi.fn(),
            setUnaCorda: vi.fn(),
            setSostenuto: vi.fn(),
            setTemperament: vi.fn(),
            allNotesOff: vi.fn(),
        };
        const view = render(<GrandBoulePanel deviceId="dev-1" />);
        fireEvent.click(screen.getByRole('button', { name: 'Piano keyboard' }));
        expect(screen.getByText('Click the piano keys to audition notes.')).toBeInTheDocument();
        expect(screen.getByText('WASM engine')).toBeInTheDocument();
        expect(screen.getByText('idle')).toBeInTheDocument();
        runtime.nodes = [{ deviceId: 'dev-1', grandBouleControls: controls }];
        await act(() => bus.emit('audioDevice.loaded', { deviceId: 'dev-1', deviceType: 'grand-boule' }));
        expect(screen.getByText('ready')).toBeInTheDocument();
        const canvas = screen.getByLabelText('Grand Boule interactive piano');
        vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 480));
        fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 100, clientY: 400 });
        fireEvent.pointerUp(canvas, { pointerId: 1 });
        expect(controls.startPreviewNote).toHaveBeenCalledExactlyOnceWith(23, 0.8);
        expect(releaseOriginal).toHaveBeenCalledOnce();
        expect(controls.noteOn).not.toHaveBeenCalled();
        expect(controls.noteOff).not.toHaveBeenCalled();
        const paramsBefore = controls.setParam.mock.calls.length;
        await act(() => bus.emit('audioDevice.loaded', { deviceId: 'other', deviceType: 'grand-boule' }));
        await act(() => bus.emit('audioDevice.loaded', { deviceId: 'dev-1', deviceType: 'other' }));
        await act(() => bus.emit('audioDevice.removed', { deviceId: 'dev-1', deviceType: 'grand-boule' }));
        expect(controls.setParam).toHaveBeenCalledTimes(paramsBefore);
        expect(screen.getByText('ready')).toBeInTheDocument();
        const replacementRetirement = new AbortController();
        const releaseReplacement = vi.fn();
        const replacement = {
            ...controls,
            startPreviewNote: vi.fn<(note: number, velocity: number) => (() => void) | undefined>(
                () => releaseReplacement
            ),
            retirement: replacementRetirement.signal,
            setParam: vi.fn(),
            noteOn: vi.fn<(note: number, velocity: number) => void>(),
            noteOff: vi.fn<(note: number) => void>(),
        };
        runtime.nodes = [{ deviceId: 'dev-1', grandBouleControls: replacement }];
        await act(() => bus.emit('audioDevice.loaded', { deviceId: 'dev-1', deviceType: 'grand-boule' }));
        expect(replacement.setParam).toHaveBeenCalled();
        fireEvent.pointerDown(canvas, { pointerId: 2, clientX: 220, clientY: 400 });
        fireEvent.pointerUp(canvas, { pointerId: 2 });
        expect(replacement.startPreviewNote).toHaveBeenCalledExactlyOnceWith(40, 0.8);
        expect(releaseReplacement).toHaveBeenCalledOnce();
        expect(releaseOriginal).toHaveBeenCalledOnce();
        expect(controls.startPreviewNote).toHaveBeenCalledOnce();
        expect(replacement.noteOn).not.toHaveBeenCalled();
        expect(replacement.noteOff).not.toHaveBeenCalled();
        act(() => retirement.abort()); // a retired old body must not invalidate its successor
        expect(screen.getByText('ready')).toBeInTheDocument();
        replacement.ready = false;
        act(() => replacementRetirement.abort());
        expect(screen.getByText('idle')).toBeInTheDocument();
        expect(projectTrackState.current.tracks).toBe(tracks);
        expect(executeAppAction).not.toHaveBeenCalled();
        view.unmount();
        const reopenedRetirement = new AbortController();
        runtime.nodes = [
            {
                deviceId: 'dev-1',
                grandBouleControls: { ...replacement, ready: true, retirement: reopenedRetirement.signal },
            },
        ];
        const reopened = render(<GrandBoulePanel deviceId="dev-1" />);
        expect(screen.getByText('ready')).toBeInTheDocument();
        reopened.unmount();
        runtime.read.mockClear();
        act(() => reopenedRetirement.abort());
        expect(runtime.read).not.toHaveBeenCalled();
        runtime.nodes = [
            {
                deviceId: 'dev-1',
                grandBouleControls: { ...replacement, ready: true, retirement: new AbortController().signal },
            },
        ];
        const switched = render(<GrandBoulePanel deviceId="dev-1" />);
        expect(screen.getByText('ready')).toBeInTheDocument();
        switched.rerender(<GrandBoulePanel deviceId="another-device" />);
        expect(screen.getByText('idle')).toBeInTheDocument();
        switched.unmount();
        runtime.read.mockClear();
        await act(() => bus.emit('audioDevice.loaded', { deviceId: 'dev-1', deviceType: 'grand-boule' }));
        expect(runtime.read).not.toHaveBeenCalled();
        stopSubscriber();
    });

    it('renders interactive control elements (buttons, knobs, or sliders)', () => {
        render(<GrandBoulePanel deviceId="dev-1" />);
        const interactive = screen.queryAllByRole('button').length + screen.queryAllByRole('slider').length;
        expect(interactive).toBeGreaterThan(0);
    });

    it('exposes the audible lid and microphone controls', () => {
        render(<GrandBoulePanel deviceId="dev-1" />);
        expect(screen.getByRole('slider', { name: 'Lid position' })).toHaveValue(1);
        expect(screen.getByRole('combobox', { name: 'Microphone position' })).toHaveValue('1');
    });

    it('routes the Lid keyboard change independently of the microphone', async () => {
        // The project store, hydration, dispatcher and audio-engine lookup are mocked in this fixture.
        projectTrackState.current = {
            tracks: [
                { id: 'track-1', devices: [{ id: 'dev-1', parameterValues: { lidPosition: 0.5, micPosition: 2 } }] },
            ],
            selectedTrackId: 'track-1',
            ghostClips: [],
        };
        const store = createGrandBouleStore('dev-1');
        const state = store.value;
        if (!state) {
            throw new Error('Expected a Grand Boule store');
        }
        store.set({ ...state, config: { ...state.config, lidPosition: 0.5, micPosition: 2 } });
        render(<GrandBoulePanel deviceId="dev-1" />);
        const lid = screen.getByRole('slider', { name: 'Lid position' });
        expect(screen.getByText('Radiation')).toBeVisible();
        expect(lid).toBeVisible();
        expect(lid).toHaveValue(0.5);
        expect(screen.getByRole('combobox', { name: 'Microphone position' })).toHaveValue('2');
        expect(lid).toHaveAttribute('aria-valuemin', '0');
        expect(lid).toHaveAttribute('aria-valuemax', '1');
        fireEvent.keyDown(lid, { key: 'Home' });
        await waitFor(() => {
            expect(executeUserAppAction).toHaveBeenCalledWith({
                type: 'setDeviceParameter',
                payload: { deviceId: 'dev-1', paramId: 'lidPosition', value: 0 },
            });
        });
        expect(projectTrackState.current.tracks[0]?.devices[0]?.parameterValues).toMatchObject({
            lidPosition: 0,
            micPosition: 2,
        });
        expect(screen.getByRole('combobox', { name: 'Microphone position' })).toHaveValue('2');
    });

    it('routes microphone changes through authoritative project truth into the device-owned config', async () => {
        projectTrackState.current = {
            tracks: [{ id: 'track-1', devices: [{ id: 'dev-1', parameterValues: { micPosition: 1 } }] }],
            selectedTrackId: 'track-1',
            ghostClips: [],
        };
        render(<GrandBoulePanel deviceId="dev-1" />);
        fireEvent.change(screen.getByRole('combobox', { name: 'Microphone position' }), {
            target: { value: '2' },
        });

        await waitFor(() => {
            expect(createGrandBouleStore('dev-1').value?.config.micPosition).toBe(2);
        });
        expect(projectTrackState.current.tracks[0]?.devices[0]?.parameterValues.micPosition).toBe(2);
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'setDeviceParameter',
            payload: { deviceId: 'dev-1', paramId: 'micPosition', value: 2 },
        });
    });

    it('rehydrates the controls when undo changes project parameter values', () => {
        projectTrackState.current = {
            tracks: [{ id: 'track-1', devices: [{ id: 'dev-1', parameterValues: { lidPosition: 0.25 } }] }],
            selectedTrackId: 'track-1',
            ghostClips: [],
        };
        const { rerender } = render(<GrandBoulePanel deviceId="dev-1" />);
        expect(hydrateGrandBouleConfigFromProject).toHaveBeenCalledOnce();
        hydrateGrandBouleConfigFromProject.mockClear();

        projectTrackState.current = {
            tracks: [{ id: 'track-1', devices: [{ id: 'dev-1', parameterValues: { lidPosition: 0.8 } }] }],
            selectedTrackId: 'track-1',
            ghostClips: [],
        };
        rerender(<GrandBoulePanel deviceId="dev-1" />);

        expect(hydrateGrandBouleConfigFromProject).toHaveBeenCalledWith('dev-1');
    });

    it('emits events through the event bus when rendered (wiring check)', () => {
        render(<GrandBoulePanel deviceId="dev-1" />);
        // The event bus is wired — at minimum it was registered.
        expect(mockEventBus.on).toHaveBeenCalled();
    });

    it('renders the panel for a different deviceId without error', () => {
        render(<GrandBoulePanel deviceId="grand-boule-2" />);
        expect(screen.getByText('idle')).toBeInTheDocument();
    });

    it('opens controls-first and mounts each optional visualization only when revealed', () => {
        render(<GrandBoulePanel deviceId="dev-1" />);

        const controls = within(screen.getByRole('region', { name: 'Grand Boule controls' }));
        const piano = controls.getByRole('button', { name: 'Piano keyboard' });
        const strings = controls.getByRole('button', { name: 'String activity' });
        const spectrum = controls.getByRole('button', { name: 'Spectrum history' });
        for (const button of [piano, strings, spectrum]) {
            expect(button).toHaveAttribute('aria-expanded', 'false');
        }
        expect(screen.queryByLabelText('Grand Boule interactive piano')).not.toBeInTheDocument();
        expect(screen.queryByLabelText('Grand Boule string vibration visualisation')).not.toBeInTheDocument();
        expect(screen.queryByLabelText('Grand Boule spectral waterfall')).not.toBeInTheDocument();
        expect(screen.queryByText('No track analyser is available.')).not.toBeInTheDocument();

        fireEvent.click(piano);
        expect(piano).toHaveAttribute('aria-expanded', 'true');
        expect(screen.getByText('Click the piano keys to audition notes.')).toBeVisible();
        expect(screen.getByLabelText('Grand Boule interactive piano')).toBeVisible();
        fireEvent.click(strings);
        expect(strings).toHaveAttribute('aria-expanded', 'true');
        expect(screen.getByText(/No notes are sounding/)).toBeVisible();
        expect(screen.getByLabelText('Grand Boule string vibration visualisation')).toBeVisible();
        fireEvent.click(spectrum);
        expect(spectrum).toHaveAttribute('aria-expanded', 'true');
        expect(screen.getByText('No track analyser is available.')).toBeVisible();

        fireEvent.click(piano);
        expect(piano).toHaveAttribute('aria-expanded', 'false');
        expect(screen.queryByLabelText('Grand Boule interactive piano')).not.toBeInTheDocument();
        expect(screen.getByLabelText('Grand Boule string vibration visualisation')).toBeVisible();
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('keeps the focusable piano disclosure open until the last preview pointer releases', () => {
        render(<GrandBoulePanel deviceId="dev-1" />);
        const piano = screen.getByRole('button', { name: 'Piano keyboard' });
        piano.focus();
        expect(piano).toHaveFocus();
        fireEvent.click(piano);

        const canvas = screen.getByLabelText('Grand Boule interactive piano');
        vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 480));
        fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 100, clientY: 400 });
        expect(piano).toHaveAttribute('aria-disabled', 'true');
        expect(piano).toHaveFocus();
        fireEvent.pointerDown(canvas, { pointerId: 2, clientX: 220, clientY: 400 });
        fireEvent.click(piano);
        expect(piano).toHaveAttribute('aria-expanded', 'true');
        expect(canvas).toBeVisible();

        fireEvent.pointerUp(canvas, { pointerId: 1 });
        expect(piano).toHaveAttribute('aria-disabled', 'true');
        fireEvent.click(piano);
        expect(canvas).toBeVisible();

        fireEvent.pointerCancel(window, { pointerId: 2 });
        expect(piano).not.toHaveAttribute('aria-disabled', 'true');
        fireEvent.click(piano);
        expect(piano).toHaveAttribute('aria-expanded', 'false');
        expect(canvas).not.toBeInTheDocument();
    });

    it.each(['blur', 'lostpointercapture'])(
        'makes the piano disclosure usable after %s without a pointer release',
        (interruption) => {
            render(<GrandBoulePanel deviceId="dev-1" />);
            const piano = screen.getByRole('button', { name: 'Piano keyboard' });
            fireEvent.click(piano);
            const canvas = screen.getByLabelText('Grand Boule interactive piano');
            vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 480));
            fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 100, clientY: 400 });
            expect(piano).toHaveAttribute('aria-disabled', 'true');

            if (interruption === 'blur') {
                fireEvent.blur(window);
            } else {
                fireEvent(canvas, new PointerEvent(interruption, { bubbles: true, pointerId: 1 }));
            }

            expect(piano).not.toHaveAttribute('aria-disabled', 'true');
            expect(canvas).toBeVisible();
            fireEvent.click(piano);
            expect(piano).toHaveAttribute('aria-expanded', 'false');
            expect(canvas).not.toBeInTheDocument();
        }
    );

    it('clears the disclosure lock when a different device takes over the panel', () => {
        const { rerender } = render(<GrandBoulePanel deviceId="dev-1" />);
        const piano = screen.getByRole('button', { name: 'Piano keyboard' });
        fireEvent.click(piano);
        const canvas = screen.getByLabelText('Grand Boule interactive piano');
        vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 480));
        fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 100, clientY: 400 });
        expect(piano).toHaveAttribute('aria-disabled', 'true');

        rerender(<GrandBoulePanel deviceId="dev-2" />);
        expect(canvas).not.toBeInTheDocument();
        expect(piano).not.toHaveAttribute('aria-disabled', 'true');
        fireEvent.click(piano);
        expect(piano).toHaveAttribute('aria-expanded', 'false');
    });

    it('switches named edit sections while keeping core controls and a held piano accessible', () => {
        render(<GrandBoulePanel deviceId="dev-1" />);

        const controls = within(screen.getByRole('region', { name: 'Grand Boule controls' }));
        const navigation = within(controls.getByRole('navigation', { name: 'Grand Boule sections' }));
        const performance = navigation.getByRole('button', { name: 'Performance', pressed: true });
        const sustain = controls.getByRole('slider', { name: 'Sustain' });
        expect(sustain).toBeVisible();
        expect(controls.getByRole('combobox', { name: 'Temperament' })).toHaveValue('0');
        expect(controls.queryByRole('group', { name: 'Model A' })).not.toBeInTheDocument();
        expect(controls.queryByRole('slider', { name: 'Velocity Curve' })).not.toBeInTheDocument();

        const piano = controls.getByRole('button', { name: 'Piano keyboard' });
        fireEvent.click(piano);
        const canvas = controls.getByLabelText('Grand Boule interactive piano');
        vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 480));
        fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 100, clientY: 400 });

        const morph = navigation.getByRole('button', { name: 'Morph', pressed: false });
        morph.focus();
        fireEvent.click(morph);
        expect(morph).toHaveFocus();
        expect(morph).toHaveAttribute('aria-pressed', 'true');
        expect(performance).toHaveAttribute('aria-pressed', 'false');
        expect(controls.getByRole('group', { name: 'Model A' })).toBeVisible();
        expect(controls.queryByRole('slider', { name: 'Sustain' })).not.toBeInTheDocument();
        expect(piano).toHaveAttribute('aria-disabled', 'true');
        expect(controls.getByLabelText('Grand Boule interactive piano')).toBe(canvas);
        expect(canvas).toBeVisible();
        const presets = within(controls.getByRole('group', { name: 'Grand Boule presets' }));
        expect(presets.getByRole('button', { name: 'Classic Miche', pressed: true })).toHaveAccessibleDescription();
        expect(controls.getByRole('slider', { name: 'Master' })).toBeVisible();
        expect(controls.getByRole('slider', { name: 'Curve' })).toBeVisible();
        expect(controls.getByRole('button', { name: 'Panic' })).toBeVisible();

        fireEvent.pointerUp(canvas, { pointerId: 1 });
        expect(piano).not.toHaveAttribute('aria-disabled', 'true');
        fireEvent.click(performance);
        expect(sustain).toBeVisible();
        expect(controls.queryByRole('group', { name: 'Model A' })).not.toBeInTheDocument();
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('sets the chosen historical temperament from the Performance section', () => {
        render(<GrandBoulePanel deviceId="dev-1" />);

        const temperament = screen.getByRole('combobox', { name: 'Temperament' });
        const vallotti = within(temperament).getByRole('option', { name: 'Vallotti' });
        fireEvent.change(temperament, { target: { value: vallotti.getAttribute('value') } });

        expect(createGrandBouleStore('dev-1').value?.temperament).toBe(3);
    });
});
