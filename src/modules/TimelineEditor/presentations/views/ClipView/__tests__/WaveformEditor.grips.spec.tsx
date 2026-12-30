import { Profiler } from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    __resetWarpStatesForTest,
    type Clip,
    normalizeTrack,
    setWarpState,
    trackStore,
} from '#/modules/Arrangement/stores';
import { commitWarpMarkerBeatDrag, getClipEndLimit } from '#/modules/Arrangement/useCases';
import { getCachedAudioBuffer } from '#/modules/AudioEngine/useCases';
import { executeUserAppAction } from '#/modules/Command/useCases';

import { WaveformEditor } from '../WaveformEditor';

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    commitWarpMarkerBeatDrag: vi.fn(() => Promise.resolve()),
    getClipEndLimit: vi.fn(),
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    getCachedAudioBuffer: vi.fn(),
    getCachedAudioBufferWaveformPeaks: vi.fn(() => null),
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: vi.fn(),
}));

const BEAT = 40;
// A 219 tall surface: fade squares are centred 33 down, edge grips 95 down.
const FADE_Y = 33;
const EDGE_Y = 95;
const POINTER = 7;

const original_get_context = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'getContext');
const original_client_width = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');
const original_client_height = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');

const restore = (target: object, key: string, descriptor: PropertyDescriptor | undefined): void => {
    if (descriptor) {
        Object.defineProperty(target, key, descriptor);
        return;
    }
    Reflect.deleteProperty(target, key);
};

const fillRect = vi.fn();

const stubCanvas = (): void => {
    const context = new Proxy(
        {},
        {
            get: (_target, property) => {
                if (property === 'fillRect') {
                    return fillRect;
                }
                if (property === 'measureText') {
                    return (text: string) => ({ width: text.length * 6 });
                }
                return vi.fn();
            },
            set: () => true,
        }
    );
    Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', { configurable: true, value: () => context });
};

const audioClip = (overrides: Partial<Clip> = {}): Clip => ({
    id: 'clip-a',
    trackId: 'track-a',
    name: 'Clip',
    type: 'audio',
    startBeat: 4,
    endBeat: 12,
    fadeInBeats: 1,
    fadeOutBeats: 0,
    gain: 1,
    color: '#5a9673',
    locked: false,
    muted: false,
    ...overrides,
});

const storeClip = (clip: Clip): void => {
    const track = normalizeTrack({ id: 'track-a', name: 'Track', kind: 'audio', clips: [clip] });
    act(() => {
        trackStore.set({ tracks: [track], selectedTrackId: null, ghostClips: [] });
    });
};

const renderClip = (overrides: Partial<Clip> = {}): Clip => {
    const clip = audioClip(overrides);
    storeClip(clip);
    render(<WaveformEditor clipId="clip-a" audioBufferId="buf-a" />);
    return clip;
};

const grip = (name: string): HTMLElement => screen.getByRole('slider', { name });

const dragTo = (name: string, fromX: number, toX: number, y: number): HTMLElement => {
    const element = grip(name);
    fireEvent.pointerDown(element, { clientX: fromX, clientY: y, pointerId: POINTER });
    fireEvent.pointerMove(element, { clientX: toX, clientY: y, pointerId: POINTER });
    return element;
};

const release = (element: HTMLElement): void => {
    fireEvent.pointerUp(element, { pointerId: POINTER });
};

describe('WaveformEditor grips', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        __resetWarpStatesForTest();
        stubCanvas();
        Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 400 });
        Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 219 });
        Object.defineProperty(HTMLElement.prototype, 'setPointerCapture', { configurable: true, value: vi.fn() });
        vi.mocked(getCachedAudioBuffer).mockReturnValue({
            numberOfChannels: 1,
            length: 480_000,
            sampleRate: 48_000,
            duration: 10,
            getChannelData: () => new Float32Array(480_000),
            copyFromChannel: () => {},
            copyToChannel: () => {},
        });
        vi.mocked(getClipEndLimit).mockReturnValue(null);
    });

    afterEach(() => {
        restore(HTMLCanvasElement.prototype, 'getContext', original_get_context);
        restore(HTMLElement.prototype, 'clientWidth', original_client_width);
        restore(HTMLElement.prototype, 'clientHeight', original_client_height);
        Reflect.deleteProperty(HTMLElement.prototype, 'setPointerCapture');
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        __resetWarpStatesForTest();
    });

    it('dispatches one fade edit on release, keeping the offset the square was grabbed at', () => {
        renderClip();

        const element = dragTo('Fade in length', 5 * BEAT + 3, 6 * BEAT + 3, FADE_Y);
        expect(screen.getByText('Fade in 2 beats')).toBeInTheDocument();
        expect(executeUserAppAction).not.toHaveBeenCalled();
        release(element);

        expect(executeUserAppAction).toHaveBeenCalledTimes(1);
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'setClipFade',
            payload: {
                clipId: 'clip-a',
                fadeInBeats: 2,
                fadeOutBeats: 0,
                expectedFadeInBeats: 1,
                expectedFadeOutBeats: 0,
            },
        });
    });

    it('makes no edit for a click, a drag back to where it began, Escape or a cancel', () => {
        renderClip();

        release(dragTo('Fade in length', 5 * BEAT, 5 * BEAT + 3, FADE_Y));
        const back = dragTo('Fade in length', 5 * BEAT, 6 * BEAT, FADE_Y);
        fireEvent.pointerMove(back, { clientX: 5 * BEAT + 1, clientY: FADE_Y, pointerId: POINTER });
        release(back);
        const escaped = dragTo('Fade in length', 5 * BEAT, 6 * BEAT, FADE_Y);
        fireEvent.keyDown(escaped, { key: 'Escape' });
        release(escaped);
        const cancelled = dragTo('Clip start', 4 * BEAT, 6 * BEAT, EDGE_Y);
        fireEvent.pointerCancel(cancelled, { pointerId: POINTER });
        release(cancelled);

        expect(executeUserAppAction).not.toHaveBeenCalled();
        expect(grip('Fade in length')).toHaveAttribute('aria-valuenow', '1');
        // No drag is left holding Escape.
        expect(document.documentElement).not.toHaveAttribute('data-drag-gesture-active');
    });

    it('lets a change made elsewhere during a drag win', () => {
        const clip = renderClip();

        const element = dragTo('Fade in length', 5 * BEAT, 6 * BEAT, FADE_Y);
        storeClip({ ...clip, fadeInBeats: 3 });
        expect(grip('Fade in length')).toHaveAttribute('aria-valuenow', '3');
        release(element);

        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('moves an edge as a line and trims once on release', () => {
        renderClip();

        const element = dragTo('Clip start', 4 * BEAT, 6 * BEAT, EDGE_Y);
        expect(screen.getByTestId('waveform-edge-line')).toHaveStyle({ left: '240px' });
        release(element);

        expect(executeUserAppAction).toHaveBeenCalledTimes(1);
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'trimClipStart',
            payload: { clipId: 'clip-a', newStartBeat: 6 },
        });
    });

    it.each([
        { edge: 'Clip start', fade: 'Fade in length', fromX: 4 * BEAT, toX: 6 * BEAT },
        { edge: 'Clip end', fade: 'Fade out length', fromX: 20 * BEAT, toX: 18 * BEAT },
    ])('leaves the fades and their labels in place while $edge is dragged', ({ edge, fade, fromX, toX }) => {
        renderClip({ endBeat: 20, fadeOutBeats: 3 });
        const edgeLeft = grip(edge).style.left;
        const fadeLeft = grip(fade).style.left;
        const fadeValue = grip(fade).getAttribute('aria-valuenow');
        const labelLefts = (): string[] => screen.getAllByText(/^Fade (in|out) /).map((label) => label.style.left);
        const before = labelLefts();

        dragTo(edge, fromX, toX, EDGE_Y);

        expect(grip(edge).style.left).not.toBe(edgeLeft);
        expect(grip(fade).style.left).toBe(fadeLeft);
        expect(grip(fade)).toHaveAttribute('aria-valuenow', fadeValue);
        expect(before).toHaveLength(2);
        expect(labelLefts()).toEqual(before);
    });

    it('shows a fade tip only while the dragged fade has no label', () => {
        const clip = renderClip();
        const labelled = dragTo('Fade in length', 5 * BEAT, 6 * BEAT, FADE_Y);
        expect(screen.queryByTestId('waveform-grip-tip')).not.toBeInTheDocument();

        fireEvent.pointerMove(labelled, { clientX: 4 * BEAT, clientY: FADE_Y, pointerId: POINTER });
        expect(screen.getByTestId('waveform-grip-tip')).toHaveTextContent('0 beats');
        fireEvent.pointerCancel(labelled, { pointerId: POINTER });

        // Two beats long: the two labels would touch, so neither is drawn.
        storeClip({ ...clip, endBeat: 6, fadeInBeats: 0.25, fadeOutBeats: 1 });
        dragTo('Fade in length', 4.25 * BEAT, 5 * BEAT, FADE_Y);
        expect(screen.getByTestId('waveform-grip-tip')).toHaveTextContent('1 beat');
    });

    it.each([
        ['Clip start', 'Home', 0],
        ['Clip start', 'End', 11.1],
        ['Clip start', 'ArrowRight', 4.25],
        ['Clip end', 'Home', 5.1],
        ['Clip end', 'End', 14],
        ['Clip end', 'ArrowRight', 12.35],
    ])('takes %s of a clip off the grid to its value for %s', (name, key, expected) => {
        vi.mocked(getClipEndLimit).mockReturnValue(14);
        renderClip({ startBeat: 4.1, endBeat: 12.1 });

        fireEvent.keyDown(grip(name), { key });

        let payload: object = { clipId: 'clip-a', newStartBeat: expect.closeTo(expected) };
        let type = 'trimClipStart';
        if (name === 'Clip end') {
            payload = { clipId: 'clip-a', newEndBeat: expect.closeTo(expected) };
            type = 'trimClipEnd';
        }
        expect(executeUserAppAction).toHaveBeenCalledWith({ type, payload });
    });

    it('steps a fade by a quarter beat, a whole beat with Shift, and up to half the clip', () => {
        renderClip();

        fireEvent.keyDown(grip('Fade in length'), { key: 'ArrowRight' });
        fireEvent.keyDown(grip('Fade in length'), { key: 'ArrowRight', shiftKey: true });
        fireEvent.keyDown(grip('Fade in length'), { key: 'End' });
        fireEvent.keyDown(grip('Fade out length'), { key: 'ArrowLeft' });

        const sent = vi.mocked(executeUserAppAction).mock.calls.map(([action]) => action.payload);
        expect(sent).toEqual([
            expect.objectContaining({ fadeInBeats: 1.25 }),
            expect.objectContaining({ fadeInBeats: 2 }),
            expect.objectContaining({ fadeInBeats: 4 }),
        ]);
    });

    it('names each grip in tab order and says its value', () => {
        renderClip();

        const names = ['Clip start', 'Fade in length', 'Fade out length', 'Clip end'];
        const grips = screen
            .getAllByRole('slider')
            .filter((element) => names.includes(element.getAttribute('aria-label') ?? ''));

        expect(grips.map((element) => element.getAttribute('aria-label'))).toEqual(names);
        expect(grips.map((element) => element.getAttribute('aria-valuetext'))).toEqual([
            'bar 2, beat 1',
            '1 beat',
            '0 beats',
            'bar 4, beat 1',
        ]);
    });

    it('labels the fades where there is room and leaves the labels out where they would touch', () => {
        const clip = renderClip({ endBeat: 20, fadeOutBeats: 3 });
        expect(screen.getByText('Fade in 1 beat')).toBeInTheDocument();
        expect(screen.getByText('Fade out 3 beats')).toBeInTheDocument();

        storeClip({ ...clip, endBeat: 6, fadeOutBeats: 0.25 });

        expect(screen.queryByText('Fade in 1 beat')).not.toBeInTheDocument();
        expect(screen.queryByText('Fade out 0.25 beats')).not.toBeInTheDocument();
    });

    it('stands a grip on the line the canvas draws for its edge at a fractional left edge', () => {
        renderClip({ startBeat: 5.3, endBeat: 13.3 });
        const element = grip('Clip start');
        const layer = element.parentElement as HTMLElement;

        const shift = Number(/translateX\((.+)px\)/.exec(layer.style.transform)?.[1]);
        const gripX = Number.parseFloat(element.style.left) + 8 + shift;
        const edge = fillRect.mock.calls.find(([, y, width, height]) => y === 18 && width === 1 && height === 201);

        expect(shift).toBeCloseTo(-52);
        expect(gripX).toBeCloseTo(edge?.[0] as number);
    });

    it('moves the grips with a scroll without a React render', async () => {
        storeClip(audioClip());
        const onRender = vi.fn();
        render(
            <Profiler id="waveform" onRender={onRender}>
                <WaveformEditor clipId="clip-a" audioBufferId="buf-a" />
            </Profiler>
        );
        const layer = grip('Clip start').parentElement as HTMLElement;
        const scroller = screen.getByLabelText('Waveform editor').parentElement?.parentElement as HTMLElement;
        Object.defineProperty(scroller, 'scrollLeft', { configurable: true, writable: true, value: 40 });
        onRender.mockClear();

        fireEvent.scroll(scroller);

        await waitFor(() => expect(layer.style.transform).toBe('translateX(-40px)'));
        expect(onRender).not.toHaveBeenCalled();
    });

    it('leaves a warp marker draggable beside a clip edge', () => {
        setWarpState('clip-a', {
            enabled: true,
            markers: [{ id: 'm1', originalBeat: 0, warpedBeat: 0 }],
            stretchMode: 'repitch',
            originalTempo: null,
        });
        renderClip();
        const canvas = screen.getByLabelText('Waveform editor');

        fireEvent.pointerDown(canvas, { clientX: 4 * BEAT, clientY: 22, pointerId: POINTER });
        fireEvent.pointerMove(canvas, { clientX: 5 * BEAT, clientY: 22, pointerId: POINTER });
        fireEvent.pointerUp(canvas, { pointerId: POINTER });

        expect(commitWarpMarkerBeatDrag).toHaveBeenCalledWith({ clipId: 'clip-a', markerId: 'm1', warpedBeat: 1 });
    });

    it('offers no grips for a clip without audio', () => {
        vi.mocked(getCachedAudioBuffer).mockReturnValue(null);

        renderClip();

        expect(screen.queryByRole('slider', { name: 'Clip start' })).not.toBeInTheDocument();
    });
});
