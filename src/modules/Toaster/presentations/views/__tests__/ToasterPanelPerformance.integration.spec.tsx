import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';

import { registerToasterDevice, resetToasterDeviceLifecycleState, toasterStore } from '../../../stores/toasterStore';
import { ToasterPanel } from '../ToasterPanel';

const DEVICE_ID = 'toaster-performance';

const engine = vi.hoisted(() => ({ noteOn: vi.fn<(padIndex: number, velocity: number) => void>() }));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    ensureTrackStrip: () => ({
        deviceNodes: [{ deviceId: DEVICE_ID, toasterControls: { noteOn: engine.noteOn } }],
    }),
    getAudioTime: () => Date.now() / 1000,
}));

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    getAllTracks: () => [{ id: 'toaster-track', devices: [{ id: DEVICE_ID, type: 'toaster' }] }],
}));

// A sixteenth at the default 120 BPM.
const REPEAT_MS = 125;

function renderPanel(): ReturnType<typeof render> {
    registerToasterDevice(DEVICE_ID);
    return render(<ToasterPanel deviceId={DEVICE_ID} />);
}

function pad(index: number): HTMLElement {
    return screen.getByTestId(`toaster-pad-${index}`);
}

function toggle(name: '16 Levels mode' | 'Note repeat mode'): void {
    fireEvent.click(screen.getByRole('button', { name }));
}

/** 16 Levels of the drum on pad 3, each level a velocity. */
function enterVelocityLevels(): void {
    fireEvent.click(pad(3));
    toggle('16 Levels mode');
    fireEvent.change(screen.getByRole('combobox', { name: '16 Levels target' }), { target: { value: 'velocity' } });
}

/** The notes that reach the engine while `ms` pass. */
function notesDuring(ms: number): Array<[number, number]> {
    engine.noteOn.mockClear();
    act(() => {
        vi.advanceTimersByTime(ms);
    });
    return [...engine.noteOn.mock.calls];
}

function notesFrom(action: () => void): Array<[number, number]> {
    engine.noteOn.mockClear();
    action();
    return [...engine.noteOn.mock.calls];
}

function reset(): void {
    toasterStore.set({});
    resetToasterDeviceLifecycleState();
    trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
}

describe('playing the Toaster pads', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        engine.noteOn.mockClear();
        reset();
    });

    afterEach(() => {
        cleanup();
        reset();
        vi.useRealTimers();
    });

    it("plays the chosen drum at a level's velocity in 16 Levels, and the pads' own drums after leaving", () => {
        renderPanel();
        enterVelocityLevels();

        expect(notesFrom(() => fireEvent.mouseDown(pad(7), { button: 0 }))).toEqual([[3, 64]]);
        fireEvent.mouseUp(pad(7), { button: 0 });
        toggle('16 Levels mode');

        expect(notesFrom(() => fireEvent.mouseDown(pad(7), { button: 0 }))).toEqual([[7, 100]]);
    });

    it('repeats a held pad until it is released, and until Repeat is switched off', () => {
        renderPanel();
        toggle('Note repeat mode');

        expect(notesFrom(() => fireEvent.mouseDown(pad(2), { button: 0 }))).toEqual([[2, 100]]);
        expect(notesDuring(2 * REPEAT_MS)).toEqual([
            [2, 100],
            [2, 100],
        ]);
        fireEvent.mouseUp(pad(2), { button: 0 });
        expect(notesDuring(2 * REPEAT_MS)).toEqual([]);

        fireEvent.mouseDown(pad(2), { button: 0 });
        toggle('Note repeat mode');
        expect(notesDuring(2 * REPEAT_MS)).toEqual([]);
    });

    it("repeats a held level as the chosen drum at that level's velocity", () => {
        renderPanel();
        enterVelocityLevels();
        toggle('Note repeat mode');

        expect(notesFrom(() => fireEvent.mouseDown(pad(7), { button: 0 }))).toEqual([[3, 64]]);
        expect(notesDuring(REPEAT_MS)).toEqual([[3, 64]]);
        fireEvent.mouseUp(pad(7), { button: 0 });
        expect(notesDuring(2 * REPEAT_MS)).toEqual([]);
    });

    it('ends a repeat held by key when the pad loses focus, and when the panel closes', () => {
        const view = renderPanel();
        toggle('Note repeat mode');

        fireEvent.keyDown(pad(2), { key: 'Enter' });
        expect(notesDuring(REPEAT_MS)).toEqual([[2, 100]]);
        fireEvent.blur(pad(2));
        expect(notesDuring(2 * REPEAT_MS)).toEqual([]);

        fireEvent.keyDown(pad(2), { key: 'Enter' });
        expect(notesDuring(REPEAT_MS)).toEqual([[2, 100]]);
        view.unmount();
        expect(notesDuring(2 * REPEAT_MS)).toEqual([]);
    });

    it("clears a struck pad's timer when the panel closes", () => {
        const view = renderPanel();
        const before = vi.getTimerCount();

        fireEvent.mouseDown(pad(2), { button: 0 });
        expect(vi.getTimerCount()).toBe(before + 1);
        view.unmount();

        // Nothing the panel started outlives it, the struck pad's timer included.
        expect(vi.getTimerCount()).toBe(0);
    });
});
