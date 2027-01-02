import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, it, expect, beforeEach, vi } from 'vitest';

import { Container } from '#/infra/di/Container';

import { createGrandBouleStore, resetGrandBouleStores } from '../../../stores/grandBouleStore';
import { setGrandBouleEventBus, type GrandBouleEventBus } from '../../../useCases/grandBouleEventBus';
import { GrandBoulePanel } from '../GrandBoulePanel';

// Render with the typed default so the panel mounts (and its subscription
// effect runs) without depending on the global useStore blob. The subscription
// writes the *real* per-device store, which each test reads directly.
vi.mock('#/infra/store/useStore', () => ({
    useStore: vi.fn((_store, defaultValue) => defaultValue),
}));

// The panel's engine boundary. By default it represents the disconnected
// handle that the real resolver returns for an unrendered track.
const pedalWrites = vi.hoisted(() => ({
    setSustain: vi.fn(),
    setSostenuto: vi.fn(),
    setUnaCorda: vi.fn(),
    allNotesOff: vi.fn(),
    startPreviewNote: vi.fn<(input: { midiNote: number; velocity: number }) => (() => void) | undefined>(),
    ready: false,
}));

vi.mock('../../../useCases/resolveGrandBouleEngine', () => ({
    resolveGrandBouleEngine: () => ({
        noteOn: () => {},
        startPreviewNote: pedalWrites.startPreviewNote,
        noteOnMidi2: () => {},
        noteOff: () => {},
        setParam: () => {},
        setMorphParameters: () => {},
        setCalibration: () => {},
        setSustain: pedalWrites.setSustain,
        setUnaCorda: pedalWrites.setUnaCorda,
        setSostenuto: pedalWrites.setSostenuto,
        setTemperament: () => {},
        allNotesOff: pedalWrites.allNotesOff,
        isReady: () => pedalWrites.ready,
        getAnalyserNode: () => null,
        sampleRate: () => 48_000,
    }),
}));

/**
 * Behavioural tests for the panel's MIDI pedal-CC subscription.
 *
 * #2: pedal values arrive as `number | boolean` and must be narrowed at runtime
 *     and clamped through the pedal use cases — never `as`-cast straight into
 *     the store.
 * #3: the subscription must re-bind when the `deviceId` prop changes so a
 *     re-keyed panel writes the new device's store, not the stale one.
 */

type TestBusEvents = {
    'midi.noteOn': import('#/modules/MIDI/events').MidiNoteOnPayload;
    'midi.noteOff': import('#/modules/MIDI/events').MidiNoteOffPayload;
    'midi.pedalCc': import('#/modules/MIDI/events').MidiPedalCcPayload;
};

type TestBusHandler<TEventName extends keyof TestBusEvents> = (
    payload: TestBusEvents[TEventName]
) => void | Promise<void>;

type TestBusHandlerSets = {
    [K in keyof TestBusEvents]: Set<TestBusHandler<K>>;
};

function createHandlerSets(): TestBusHandlerSets {
    return {
        'midi.noteOn': new Set<TestBusHandler<'midi.noteOn'>>(),
        'midi.noteOff': new Set<TestBusHandler<'midi.noteOff'>>(),
        'midi.pedalCc': new Set<TestBusHandler<'midi.pedalCc'>>(),
    };
}

let handlers = createHandlerSets();

function clearHandlers(): void {
    handlers = createHandlerSets();
}

const testEventBus: GrandBouleEventBus = {
    async emit<TEventName extends keyof TestBusEvents>(
        event: TEventName,
        payload: TestBusEvents[TEventName]
    ): Promise<void> {
        const eventHandlers = handlers[event];
        await Promise.all([...eventHandlers].map((handler) => Promise.resolve(handler(payload))));
    },
    on<TEventName extends keyof TestBusEvents>(event: TEventName, handler: TestBusHandler<TEventName>): () => void {
        const eventHandlers = handlers[event];
        eventHandlers.add(handler);
        return () => {
            eventHandlers.delete(handler);
        };
    },
};

describe('GrandBoulePanel MIDI pedal subscription', () => {
    beforeEach(() => {
        Container.clear();
        clearHandlers();
        setGrandBouleEventBus(testEventBus);
        resetGrandBouleStores();
        pedalWrites.setSustain.mockClear();
        pedalWrites.setSostenuto.mockClear();
        pedalWrites.setUnaCorda.mockClear();
        pedalWrites.allNotesOff.mockClear();
        pedalWrites.startPreviewNote.mockReset();
        pedalWrites.ready = false;
    });

    it('starts empty and keeps collecting velocity samples while Controller is hidden', async () => {
        const deviceId = 'panel-midi-A';
        render(<GrandBoulePanel deviceId={deviceId} />);
        const controller = screen.getByRole('tab', { name: 'Controller' });
        const piano = screen.getByRole('tab', { name: 'Piano' });

        fireEvent.click(controller);
        expect(
            screen.getByRole('img', {
                name: 'Velocity played against velocity sent to the piano, no notes recorded yet',
            })
        ).toBeVisible();
        expect(screen.getByText('Play notes to calibrate')).toBeVisible();
        expect(screen.getByText('No note yet')).toBeVisible();

        fireEvent.click(piano);
        await act(() => testEventBus.emit('midi.noteOn', { deviceId, midiNote: 60, velocity: 0.4 }));
        expect(
            screen.queryByRole('img', { name: /Velocity played against velocity sent to the piano/ })
        ).not.toBeInTheDocument();
        fireEvent.click(controller);
        expect(controller).toHaveAttribute('aria-selected', 'true');
        expect(screen.getByRole('slider', { name: 'Velocity curve' })).toBeVisible();
        expect(
            screen.getByRole('img', {
                name: 'Velocity played against velocity sent to the piano, with the last 1 note',
            })
        ).toBeVisible();

        fireEvent.click(piano);
        await act(() => testEventBus.emit('midi.noteOn', { deviceId, midiNote: 61, velocity: 0.4 }));
        await act(() => testEventBus.emit('midi.noteOn', { deviceId, midiNote: 62, velocity: 0.8 }));
        fireEvent.click(controller);
        expect(
            screen.getByRole('img', {
                name: 'Velocity played against velocity sent to the piano, with the last 3 notes',
            })
        ).toBeVisible();
    });

    it.each(['blur', 'lostpointercapture'] as const)('releases the preview and reopens silent after %s', (event) => {
        const release = vi.fn();
        pedalWrites.ready = true;
        pedalWrites.startPreviewNote.mockReturnValue(release);
        render(<GrandBoulePanel deviceId="panel-midi-A" />);
        const svg = screen.getByRole('img', { name: 'Ring time of all 88 keys. Click a key to hear it.' });
        vi.spyOn(svg, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 640, 584));
        fireEvent.pointerDown(svg, { pointerId: 1, clientX: 35, clientY: 51 });
        expect(screen.getByRole('status')).toHaveTextContent('Playing');
        if (event === 'blur') {
            fireEvent.blur(window);
        } else {
            fireEvent(svg, new PointerEvent(event, { bubbles: true, pointerId: 1 }));
        }
        expect(release).toHaveBeenCalledOnce();
        fireEvent.click(screen.getByRole('button', { name: 'Spectrum' }));
        expect(svg).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Strings' }));
        expect(screen.getByRole('status')).toHaveTextContent('No notes playing');
        fireEvent.pointerUp(window, { pointerId: 1 });
        expect(release).toHaveBeenCalledOnce();
    });

    it('silences the engine and clears both note sources when Panic is activated during a held preview', async () => {
        const deviceId = 'panel-midi-A';
        const release = vi.fn();
        pedalWrites.ready = true;
        pedalWrites.startPreviewNote.mockReturnValue(release);
        render(<GrandBoulePanel deviceId={deviceId} />);

        const svg = screen.getByRole('img', { name: 'Ring time of all 88 keys. Click a key to hear it.' });
        vi.spyOn(svg, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 640, 584));
        fireEvent.pointerDown(svg, { pointerId: 1, clientX: 35, clientY: 51 });
        expect(pedalWrites.startPreviewNote).toHaveBeenCalledExactlyOnceWith({ midiNote: 23, velocity: 0.8 });
        await act(() => testEventBus.emit('midi.noteOn', { deviceId, midiNote: 60, velocity: 0.5 }));
        const status = screen.getByRole('status');
        expect(status).toHaveTextContent('Playing B0, C4');

        fireEvent.click(screen.getByRole('button', { name: 'Panic' }));
        expect(pedalWrites.allNotesOff).toHaveBeenCalledOnce();
        expect(status).toHaveTextContent('No notes playing');
        expect(release).not.toHaveBeenCalled();

        fireEvent.pointerUp(svg, { pointerId: 1 });
        expect(release).toHaveBeenCalledOnce();
        expect(status).toHaveTextContent('No notes playing');
    });

    it('keeps an external held key lit when the same preview is released', async () => {
        const release = vi.fn();
        pedalWrites.ready = true;
        pedalWrites.startPreviewNote.mockReturnValue(release);
        render(<GrandBoulePanel deviceId="panel-midi-A" />);
        const svg = screen.getByRole('img', { name: 'Ring time of all 88 keys. Click a key to hear it.' });
        vi.spyOn(svg, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 640, 584));
        fireEvent.pointerDown(svg, { pointerId: 1, clientX: 35, clientY: 51 });
        const note = pedalWrites.startPreviewNote.mock.calls[0]?.[0].midiNote;
        if (note === undefined) {
            throw new Error('preview did not start');
        }
        await act(async () => {
            await testEventBus.emit('midi.noteOn', { deviceId: 'panel-midi-A', midiNote: note, velocity: 0.5 });
        });
        fireEvent.pointerUp(svg, { pointerId: 1 });
        expect(release).toHaveBeenCalledOnce();
        expect(screen.getByRole('status')).toHaveTextContent('Playing');
        await act(async () => {
            await testEventBus.emit('midi.noteOff', { deviceId: 'panel-midi-A', midiNote: note });
        });
        expect(screen.getByRole('status')).toHaveTextContent('No notes playing');
    });

    it('coerces a boolean CC64 value to a clamped numeric sustain position (#2)', async () => {
        const deviceId = 'panel-midi-A';
        render(<GrandBoulePanel deviceId={deviceId} />);
        const store = createGrandBouleStore(deviceId);

        await testEventBus.emit('midi.pedalCc', { deviceId, cc: 64, value: true });

        // A boolean true is mapped to the fully-engaged numeric position, not
        // written as the boolean itself.
        expect(store.value?.pedals.sustain).toBe(1);
        expect(typeof store.value?.pedals.sustain).toBe('number');
    });

    it('coerces a numeric CC66 value to a boolean sostenuto state (#2)', async () => {
        const deviceId = 'panel-midi-B';
        render(<GrandBoulePanel deviceId={deviceId} />);
        const store = createGrandBouleStore(deviceId);

        await testEventBus.emit('midi.pedalCc', { deviceId, cc: 66, value: 1 });

        expect(store.value?.pedals.sostenuto).toBe(true);
        expect(typeof store.value?.pedals.sostenuto).toBe('boolean');
    });

    it('writes una corda (CC67) as a boolean from a numeric value (#2)', async () => {
        const deviceId = 'panel-midi-C';
        render(<GrandBoulePanel deviceId={deviceId} />);
        const store = createGrandBouleStore(deviceId);

        await testEventBus.emit('midi.pedalCc', { deviceId, cc: 67, value: 0 });
        expect(store.value?.pedals.unaCorda).toBe(false);

        await testEventBus.emit('midi.pedalCc', { deviceId, cc: 67, value: 1 });
        expect(store.value?.pedals.unaCorda).toBe(true);
    });

    it('echoes a physical pedal into the store alone, writing no body a second time', async () => {
        // `routePedalToBodies` already delivered this movement to both the Web
        // Audio node and the engine body. The panel's echo exists to keep its
        // own readout honest; writing the handle again would re-send the
        // identical value and queue a second native controller message for
        // every pedal movement the panel is open for.
        const deviceId = 'panel-midi-echo';
        render(<GrandBoulePanel deviceId={deviceId} />);
        const store = createGrandBouleStore(deviceId);

        await testEventBus.emit('midi.pedalCc', { deviceId, cc: 64, value: 1 });
        await testEventBus.emit('midi.pedalCc', { deviceId, cc: 66, value: 1 });
        await testEventBus.emit('midi.pedalCc', { deviceId, cc: 67, value: 1 });

        expect(store.value?.pedals).toEqual({ sustain: 1, sostenuto: true, unaCorda: true });
        expect(pedalWrites.setSustain).not.toHaveBeenCalled();
        expect(pedalWrites.setSostenuto).not.toHaveBeenCalled();
        expect(pedalWrites.setUnaCorda).not.toHaveBeenCalled();
    });

    it('re-subscribes to the new device when the deviceId prop changes (#3)', async () => {
        const deviceA = 'panel-midi-old';
        const deviceB = 'panel-midi-new';
        const { rerender } = render(<GrandBoulePanel deviceId={deviceA} />);

        rerender(<GrandBoulePanel deviceId={deviceB} />);

        const storeA = createGrandBouleStore(deviceA);
        const storeB = createGrandBouleStore(deviceB);

        await testEventBus.emit('midi.pedalCc', { deviceId: deviceB, cc: 64, value: 0.5 });

        // The new device's store is updated; the old device's is untouched.
        expect(storeB.value?.pedals.sustain).toBe(0.5);
        expect(storeA.value?.pedals.sustain).toBe(0);
    });
});
