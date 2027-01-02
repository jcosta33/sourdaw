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

// Non-spread listing of defaultTrackState and trackStore — the panel imports both, and the mix-knob helpers read trackStore too.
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

// Non-spread listing of the dispatchers — the mix-knob helpers import executeUserAppAction
// and device-state commits import executeAppAction, binding both to one mock that writes
// authoritative parameter truth for parameter and morph commits.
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

        const temperament = within(controls).getByRole('combobox', { name: 'Temperament' });
        temperament.focus();
        expect(temperament).toHaveFocus();
        expect(fireEvent.keyDown(temperament, { key: 'End' })).toBe(true);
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

    it('renders the engine readiness tile as "Engine idle" with no live engine', () => {
        render(<GrandBoulePanel deviceId="dev-1" />);
        expect(screen.getByText('Engine idle')).toBeInTheDocument();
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
        const svg = screen.getByRole('img', { name: 'Ring time of all 88 keys. Click a key to hear it.' });
        expect(svg).toBeInTheDocument();
        expect(screen.getByText('Engine idle')).toBeInTheDocument();
        runtime.nodes = [{ deviceId: 'dev-1', grandBouleControls: controls }];
        await act(() => bus.emit('audioDevice.loaded', { deviceId: 'dev-1', deviceType: 'grand-boule' }));
        expect(screen.getByText('Engine ready')).toBeInTheDocument();
        vi.spyOn(svg, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 640, 584));
        fireEvent.pointerDown(svg, { pointerId: 1, clientX: 35, clientY: 51 });
        fireEvent.pointerUp(svg, { pointerId: 1 });
        expect(controls.startPreviewNote).toHaveBeenCalledExactlyOnceWith(23, 0.8);
        expect(screen.getByText('Last note, velocity 102')).toBeInTheDocument();
        expect(releaseOriginal).toHaveBeenCalledOnce();
        expect(controls.noteOn).not.toHaveBeenCalled();
        expect(controls.noteOff).not.toHaveBeenCalled();
        const paramsBefore = controls.setParam.mock.calls.length;
        await act(() => bus.emit('audioDevice.loaded', { deviceId: 'other', deviceType: 'grand-boule' }));
        await act(() => bus.emit('audioDevice.loaded', { deviceId: 'dev-1', deviceType: 'other' }));
        await act(() => bus.emit('audioDevice.removed', { deviceId: 'dev-1', deviceType: 'grand-boule' }));
        expect(controls.setParam).toHaveBeenCalledTimes(paramsBefore);
        expect(screen.getByText('Engine ready')).toBeInTheDocument();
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
        fireEvent.pointerDown(svg, { pointerId: 2, clientX: 35, clientY: 153 });
        fireEvent.pointerUp(svg, { pointerId: 2 });
        expect(replacement.startPreviewNote).toHaveBeenCalledExactlyOnceWith(40, 0.8);
        expect(releaseReplacement).toHaveBeenCalledOnce();
        expect(releaseOriginal).toHaveBeenCalledOnce();
        expect(controls.startPreviewNote).toHaveBeenCalledOnce();
        expect(replacement.noteOn).not.toHaveBeenCalled();
        expect(replacement.noteOff).not.toHaveBeenCalled();
        act(() => retirement.abort()); // a retired old body must not invalidate its successor
        expect(screen.getByText('Engine ready')).toBeInTheDocument();
        replacement.ready = false;
        act(() => replacementRetirement.abort());
        expect(screen.getByText('Engine idle')).toBeInTheDocument();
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
        expect(screen.getByText('Engine ready')).toBeInTheDocument();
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
        expect(screen.getByText('Engine ready')).toBeInTheDocument();
        switched.rerender(<GrandBoulePanel deviceId="another-device" />);
        expect(screen.getByText('Engine idle')).toBeInTheDocument();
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
        expect(screen.getByRole('slider', { name: 'Lid' })).toHaveValue(1);
        const microphone = screen.getByRole('radiogroup', { name: 'Microphone' });
        expect(within(microphone).getByRole('radio', { name: 'Player' })).toHaveAttribute('aria-checked', 'true');
    });

    it('routes microphone changes through authoritative project truth into the device-owned config', async () => {
        projectTrackState.current = {
            tracks: [{ id: 'track-1', devices: [{ id: 'dev-1', parameterValues: { micPosition: 1 } }] }],
            selectedTrackId: 'track-1',
            ghostClips: [],
        };
        render(<GrandBoulePanel deviceId="dev-1" />);
        const microphone = screen.getByRole('radiogroup', { name: 'Microphone' });
        fireEvent.click(within(microphone).getByRole('radio', { name: 'Room' }));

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
        expect(screen.getByText('Engine idle')).toBeInTheDocument();
    });

    it('renders the Strings screen by default and switches between Strings and Spectrum', () => {
        render(<GrandBoulePanel deviceId="dev-1" />);

        const controls = within(screen.getByRole('region', { name: 'Grand Boule controls' }));
        const stringsToggle = controls.getByRole('button', { name: 'Strings' });
        const spectrumToggle = controls.getByRole('button', { name: 'Spectrum' });
        expect(stringsToggle).toHaveAttribute('aria-pressed', 'true');
        expect(spectrumToggle).toHaveAttribute('aria-pressed', 'false');
        expect(controls.getByRole('img', { name: 'Ring time of all 88 keys. Click a key to hear it.' })).toBeVisible();
        expect(screen.queryByText('No track analyser is available.')).not.toBeInTheDocument();

        fireEvent.click(spectrumToggle);
        expect(spectrumToggle).toHaveAttribute('aria-pressed', 'true');
        expect(stringsToggle).toHaveAttribute('aria-pressed', 'false');
        expect(screen.getByText('No track analyser is available.')).toBeVisible();
        expect(
            screen.queryByRole('img', { name: 'Ring time of all 88 keys. Click a key to hear it.' })
        ).not.toBeInTheDocument();

        fireEvent.click(stringsToggle);
        expect(stringsToggle).toHaveAttribute('aria-pressed', 'true');
        expect(controls.getByRole('img', { name: 'Ring time of all 88 keys. Click a key to hear it.' })).toBeVisible();
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('tracks multiple preview pointers on the Strings screen until the last pointer releases', () => {
        const releaseA = vi.fn();
        const releaseB = vi.fn();
        const startPreviewNote = vi.fn().mockReturnValueOnce(releaseA).mockReturnValueOnce(releaseB);
        projectTrackState.current = {
            tracks: [{ id: 'track-1', devices: [{ id: 'dev-1', parameterValues: {} }] }],
            selectedTrackId: 'track-1',
            ghostClips: [],
        };
        runtime.nodes = [
            {
                deviceId: 'dev-1',
                grandBouleControls: {
                    ready: true,
                    retirement: new AbortController().signal,
                    startPreviewNote,
                    noteOn: vi.fn(),
                    noteOff: vi.fn(),
                    noteOnMidi2: vi.fn(),
                    setParam: vi.fn(),
                    setSustain: vi.fn(),
                    setUnaCorda: vi.fn(),
                    setSostenuto: vi.fn(),
                    setTemperament: vi.fn(),
                    allNotesOff: vi.fn(),
                },
            },
        ];
        render(<GrandBoulePanel deviceId="dev-1" />);

        const svg = screen.getByRole('img', { name: 'Ring time of all 88 keys. Click a key to hear it.' });
        vi.spyOn(svg, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 640, 584));
        fireEvent.pointerDown(svg, { pointerId: 1, clientX: 35, clientY: 51 });
        fireEvent.pointerDown(svg, { pointerId: 2, clientX: 35, clientY: 153 });
        expect(startPreviewNote).toHaveBeenCalledTimes(2);
        expect(screen.getByRole('status')).toHaveTextContent('Playing B0, E2');

        fireEvent.pointerUp(svg, { pointerId: 1 });
        expect(releaseA).toHaveBeenCalledOnce();
        expect(releaseB).not.toHaveBeenCalled();

        fireEvent.pointerCancel(window, { pointerId: 2 });
        expect(releaseB).toHaveBeenCalledOnce();
    });

    it.each(['blur', 'lostpointercapture'])(
        'releases a held Strings screen preview after %s without a pointer release',
        (interruption) => {
            const release = vi.fn();
            projectTrackState.current = {
                tracks: [{ id: 'track-1', devices: [{ id: 'dev-1', parameterValues: {} }] }],
                selectedTrackId: 'track-1',
                ghostClips: [],
            };
            runtime.nodes = [
                {
                    deviceId: 'dev-1',
                    grandBouleControls: {
                        ready: true,
                        retirement: new AbortController().signal,
                        startPreviewNote: vi.fn(() => release),
                        noteOn: vi.fn(),
                        noteOff: vi.fn(),
                        noteOnMidi2: vi.fn(),
                        setParam: vi.fn(),
                        setSustain: vi.fn(),
                        setUnaCorda: vi.fn(),
                        setSostenuto: vi.fn(),
                        setTemperament: vi.fn(),
                        allNotesOff: vi.fn(),
                    },
                },
            ];
            render(<GrandBoulePanel deviceId="dev-1" />);
            const svg = screen.getByRole('img', { name: 'Ring time of all 88 keys. Click a key to hear it.' });
            vi.spyOn(svg, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 640, 584));
            fireEvent.pointerDown(svg, { pointerId: 1, clientX: 35, clientY: 51 });

            if (interruption === 'blur') {
                fireEvent.blur(window);
            } else {
                fireEvent(svg, new PointerEvent(interruption, { bubbles: true, pointerId: 1 }));
            }

            expect(release).toHaveBeenCalledOnce();
        }
    );

    it('releases held preview and clears last note when a different device takes over the panel', () => {
        const release = vi.fn();
        projectTrackState.current = {
            tracks: [{ id: 'track-1', devices: [{ id: 'dev-1', parameterValues: {} }] }],
            selectedTrackId: 'track-1',
            ghostClips: [],
        };
        runtime.nodes = [
            {
                deviceId: 'dev-1',
                grandBouleControls: {
                    ready: true,
                    retirement: new AbortController().signal,
                    startPreviewNote: vi.fn(() => release),
                    noteOn: vi.fn(),
                    noteOff: vi.fn(),
                    noteOnMidi2: vi.fn(),
                    setParam: vi.fn(),
                    setSustain: vi.fn(),
                    setUnaCorda: vi.fn(),
                    setSostenuto: vi.fn(),
                    setTemperament: vi.fn(),
                    allNotesOff: vi.fn(),
                },
            },
        ];
        const { rerender } = render(<GrandBoulePanel deviceId="dev-1" />);
        const svg = screen.getByRole('img', { name: 'Ring time of all 88 keys. Click a key to hear it.' });
        vi.spyOn(svg, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 640, 584));
        fireEvent.pointerDown(svg, { pointerId: 1, clientX: 35, clientY: 51 });
        expect(screen.getByText('Last note, velocity 102')).toBeInTheDocument();

        rerender(<GrandBoulePanel deviceId="dev-2" />);
        expect(release).toHaveBeenCalledOnce();
        expect(screen.queryByText(/Last note, velocity/)).not.toBeInTheDocument();
    });

    it('switches named tabs while keeping header controls and the Strings screen mounted', () => {
        render(<GrandBoulePanel deviceId="dev-1" />);

        const controls = within(screen.getByRole('region', { name: 'Grand Boule controls' }));
        const tablist = within(controls.getByRole('tablist', { name: 'Grand Boule sections' }));
        const pianoTab = tablist.getByRole('tab', { name: 'Piano', selected: true });
        const controllerTab = tablist.getByRole('tab', { name: 'Controller', selected: false });
        const sustain = controls.getByRole('slider', { name: 'Sustain' });
        expect(sustain).toBeVisible();
        expect(controls.getByRole('combobox', { name: 'Temperament' })).toHaveValue('0');
        expect(controls.getByRole('radiogroup', { name: 'Piano A' })).toBeVisible();
        expect(controls.getByRole('slider', { name: 'Master' })).toBeVisible();
        expect(controls.getByRole('slider', { name: 'Curve' })).toBeVisible();
        expect(controls.getByRole('button', { name: 'Panic' })).toBeVisible();
        expect(controls.getByRole('group', { name: 'Preset' })).toHaveTextContent(/^Classic Miche$/);
        expect(controls.queryByRole('slider', { name: 'Velocity Curve' })).not.toBeInTheDocument();

        const svg = controls.getByRole('img', { name: 'Ring time of all 88 keys. Click a key to hear it.' });
        vi.spyOn(svg, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 640, 584));
        fireEvent.pointerDown(svg, { pointerId: 1, clientX: 35, clientY: 51 });

        controllerTab.focus();
        fireEvent.click(controllerTab);
        expect(controllerTab).toHaveFocus();
        expect(controllerTab).toHaveAttribute('aria-selected', 'true');
        expect(pianoTab).toHaveAttribute('aria-selected', 'false');
        expect(controls.getByRole('slider', { name: 'Velocity Curve' })).toBeVisible();
        expect(controls.queryByRole('slider', { name: 'Sustain' })).not.toBeInTheDocument();
        expect(svg).toBeInTheDocument();
        expect(svg).not.toBeVisible();
        expect(controls.getByRole('group', { name: 'Preset' })).toHaveTextContent(/^Classic Miche$/);
        expect(controls.getByRole('button', { name: 'Panic' })).toBeVisible();

        fireEvent.pointerUp(svg, { pointerId: 1 });
        fireEvent.click(pianoTab);
        expect(sustain).toBeVisible();
        expect(controls.getByRole('img', { name: 'Ring time of all 88 keys. Click a key to hear it.' })).toBe(svg);
        expect(svg).toBeVisible();
        expect(controls.queryByRole('slider', { name: 'Velocity Curve' })).not.toBeInTheDocument();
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
