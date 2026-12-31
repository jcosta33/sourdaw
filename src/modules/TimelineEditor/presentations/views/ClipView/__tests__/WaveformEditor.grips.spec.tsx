import { Profiler } from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { __resetWarpStatesForTest, type Clip, setWarpState, trackStore } from '#/modules/Arrangement/stores';
import {
    addManualWarpMarker,
    commitWarpMarkerBeatDrag,
    getClipEndLimit,
    normalizeTrack,
    removeWarpMarker,
} from '#/modules/Arrangement/useCases';
import { getCachedAudioBuffer, getCachedAudioBufferWaveformPeaks } from '#/modules/AudioEngine/useCases';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';

import { WaveformEditor } from '../WaveformEditor';

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    addManualWarpMarker: vi.fn(),
    commitWarpMarkerBeatDrag: vi.fn(() => Promise.resolve()),
    getClipEndLimit: vi.fn(),
    removeWarpMarker: vi.fn(),
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    getCachedAudioBuffer: vi.fn(),
    getCachedAudioBufferWaveformPeaks: vi.fn(),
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

const original_pixel_ratio = Object.getOwnPropertyDescriptor(window, 'devicePixelRatio');

const restore = (target: object, key: string, descriptor: PropertyDescriptor | undefined): void => {
    if (descriptor) {
        Object.defineProperty(target, key, descriptor);
        return;
    }
    Reflect.deleteProperty(target, key);
};

const fillRect = vi.fn();
const lineTo = vi.fn();
let glyphWidth = 6;

const stubCanvas = (): void => {
    const context = new Proxy(
        {},
        {
            get: (_target, property) => {
                if (property === 'fillRect') {
                    return fillRect;
                }
                if (property === 'lineTo') {
                    return lineTo;
                }
                if (property === 'measureText') {
                    return (text: string) => ({ width: text.length * glyphWidth });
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

const warpAt = (enabled: boolean, warpedBeats: number[]): void => {
    setWarpState('clip-a', {
        enabled,
        markers: warpedBeats.map((warpedBeat, index) => ({
            id: `m${index + 1}`,
            originalBeat: warpedBeat,
            warpedBeat,
        })),
        stretchMode: 'repitch',
        originalTempo: null,
    });
};

/** The box a grip takes presses in: left, top, width, height. */
const pressBox = (name: string): string[] => {
    const { left, top, width, height } = grip(name).style;
    return [left, top, width, height];
};

const sentPayloads = (): unknown[] => vi.mocked(executeUserAppAction).mock.calls.map(([action]) => action.payload);

/** Gives the box the view is clipped to a size and a left edge, both of which jsdom leaves at zero. */
const placeView = (anyGrip: HTMLElement, left: number, width: number): void => {
    const view = anyGrip.parentElement?.parentElement as HTMLElement;
    vi.spyOn(view, 'getBoundingClientRect').mockReturnValue({
        x: left,
        y: 0,
        top: 0,
        left,
        right: left + width,
        bottom: 219,
        width,
        height: 219,
        toJSON: () => ({}),
    });
};

/** Reads an element's clip path as a browser would with the view at `offset`: true when nothing is left. */
const emptiedAt = (element: HTMLElement, offset: number): boolean => {
    const path = element.style.clipPath.replaceAll('var(--beat-layer-offset)', `${offset}px`);
    const spans = /max\((-?[\d.]+)px - (-?[\d.]+)px, (-?[\d.]+)px - (-?[\d.]+)px\)/.exec(path);
    if (!spans) {
        throw new Error(`Not a clip path that follows the view: ${element.style.clipPath}`);
    }
    const [, from, less, other, otherLess] = spans.map(Number);
    const past = Math.max((from as number) - (less as number), (other as number) - (otherLess as number));
    if (path.includes('0.01px - max(')) {
        return 0.01 - past > 0;
    }
    return past + 0.01 > 0;
};

/** A grip and a warp marker at beat 4 of the clip, each with where a press lands on it. */
const MENU_PRESSES = [
    { pressed: 'a grip', find: () => grip('Fade in length'), x: 5 * BEAT, y: FADE_Y },
    { pressed: 'a marker', find: () => screen.getByLabelText('Waveform editor'), x: 8 * BEAT, y: 60 },
];

describe('WaveformEditor grips', () => {
    let platform: { mockRestore: () => void } | undefined;

    beforeEach(() => {
        vi.clearAllMocks();
        glyphWidth = 6;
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
        // A silent recording, so the wave stays on its middle line, clear of the lines a case looks for.
        vi.mocked(getCachedAudioBufferWaveformPeaks).mockImplementation(({ numBins }) => new Float32Array(numBins));
    });

    afterEach(() => {
        platform?.mockRestore();
        restore(HTMLCanvasElement.prototype, 'getContext', original_get_context);
        restore(HTMLElement.prototype, 'clientWidth', original_client_width);
        restore(HTMLElement.prototype, 'clientHeight', original_client_height);
        restore(window, 'devicePixelRatio', original_pixel_ratio);
        Reflect.deleteProperty(HTMLElement.prototype, 'setPointerCapture');
        Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
        Reflect.deleteProperty(document, 'fonts');
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        transportStore.set(defaultTransportState);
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
        // The label "Fade in 2 beats" runs from 247.5 to 341.5 in a view 400 wide.
        const row = screen.getByTestId('waveform-grip-tip-row');
        expect(row.style.clipPath).toBe(
            'inset(clamp(-40px, (0.01px - max(var(--beat-layer-offset) - 247.5px, ' +
                '-58.5px - var(--beat-layer-offset))) * 100000, 100%))'
        );
        expect(emptiedAt(row, 0)).toBe(true);
        expect(emptiedAt(row, 247)).toBe(true);
        expect(emptiedAt(row, 248)).toBe(false);
        expect(emptiedAt(row, -59)).toBe(false);

        fireEvent.pointerMove(labelled, { clientX: 4 * BEAT, clientY: FADE_Y, pointerId: POINTER });
        expect(screen.getByTestId('waveform-grip-tip')).toHaveTextContent('0 beats');
        expect(screen.getByTestId('waveform-grip-tip-row').style.clipPath).toBe('');
        fireEvent.pointerCancel(labelled, { pointerId: POINTER });

        // Two beats long: the two labels would touch, so neither is drawn.
        storeClip({ ...clip, endBeat: 6, fadeInBeats: 0.25, fadeOutBeats: 1 });
        dragTo('Fade in length', 4.25 * BEAT, 5 * BEAT, FADE_Y);
        expect(screen.getByTestId('waveform-grip-tip')).toHaveTextContent('1 beat');
    });

    const TRIM_START = { type: 'trimClipStart', edge: 'newStartBeat' };
    const TRIM_END = { type: 'trimClipEnd', edge: 'newEndBeat' };

    it.each([
        ['Clip start', 'Home', 0, TRIM_START],
        ['Clip start', 'End', 11.1, TRIM_START],
        ['Clip start', 'ArrowRight', 4.25, TRIM_START],
        ['Clip end', 'Home', 5.1, TRIM_END],
        ['Clip end', 'End', 14, TRIM_END],
        ['Clip end', 'ArrowRight', 12.35, TRIM_END],
    ])('takes %s of a clip off the grid to its value for %s', (name, key, expected, trim) => {
        vi.mocked(getClipEndLimit).mockReturnValue(14);
        renderClip({ startBeat: 4.1, endBeat: 12.1 });

        fireEvent.keyDown(grip(name), { key });

        const payload = { clipId: 'clip-a', [trim.edge]: expect.closeTo(expected) };
        expect(executeUserAppAction).toHaveBeenCalledWith({ type: trim.type, payload });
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

    it('renders a grip drag again only once it reaches the next step', () => {
        storeClip(audioClip());
        const onRender = vi.fn();
        render(
            <Profiler id="waveform" onRender={onRender}>
                <WaveformEditor clipId="clip-a" audioBufferId="buf-a" />
            </Profiler>
        );
        const element = grip('Clip start');
        fireEvent.pointerDown(element, { clientX: 4 * BEAT, clientY: EDGE_Y, pointerId: POINTER });
        const moveTo = (clientX: number): void => {
            fireEvent.pointerMove(element, { clientX, clientY: EDGE_Y, pointerId: POINTER });
        };
        onRender.mockClear();

        moveTo(5 * BEAT);
        moveTo(5 * BEAT + 1);
        expect(onRender).toHaveBeenCalledTimes(1);

        moveTo(5.25 * BEAT);
        expect(onRender).toHaveBeenCalledTimes(2);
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
        // The edge grip keeps to its drawn box, so its margin lies over none of the marker's reach.
        expect(pressBox('Clip start')).toEqual(['160px', '84px', '4px', '22px']);

        fireEvent.pointerDown(canvas, { clientX: 4 * BEAT, clientY: 22, pointerId: POINTER });
        fireEvent.pointerMove(canvas, { clientX: 5 * BEAT, clientY: 22, pointerId: POINTER });
        fireEvent.pointerUp(canvas, { pointerId: POINTER });

        expect(commitWarpMarkerBeatDrag).toHaveBeenCalledWith({ clipId: 'clip-a', markerId: 'm1', warpedBeat: 1 });
    });

    it('takes no marker press while a grip is dragged', () => {
        warpAt(true, [4]);
        renderClip();
        const canvas = screen.getByLabelText('Waveform editor');

        const element = dragTo('Fade in length', 5 * BEAT, 6 * BEAT, FADE_Y);
        fireEvent.pointerDown(canvas, { clientX: 8 * BEAT, clientY: 60, pointerId: 8 });
        fireEvent.pointerMove(canvas, { clientX: 9 * BEAT, clientY: 60, pointerId: 8 });
        fireEvent.pointerUp(canvas, { pointerId: 8 });
        release(element);

        expect(commitWarpMarkerBeatDrag).not.toHaveBeenCalled();
        expect(sentPayloads()).toEqual([expect.objectContaining({ fadeInBeats: 2 })]);
    });

    it('takes no grip press while a marker is dragged', () => {
        warpAt(true, [4]);
        renderClip();
        const canvas = screen.getByLabelText('Waveform editor');

        fireEvent.pointerDown(canvas, { clientX: 8 * BEAT, clientY: 60, pointerId: 8 });
        fireEvent.pointerMove(canvas, { clientX: 9 * BEAT, clientY: 60, pointerId: 8 });
        release(dragTo('Fade in length', 5 * BEAT, 6 * BEAT, FADE_Y));
        fireEvent.pointerUp(canvas, { pointerId: 8 });

        expect(executeUserAppAction).not.toHaveBeenCalled();
        expect(commitWarpMarkerBeatDrag).toHaveBeenCalledTimes(1);
    });

    it('leaves a marker drag to its own pointer', () => {
        warpAt(true, [4]);
        renderClip();
        const canvas = screen.getByLabelText('Waveform editor');
        const other = { clientX: 2 * BEAT, clientY: 60, pointerId: 9 };

        fireEvent.pointerDown(canvas, { clientX: 8 * BEAT, clientY: 60, pointerId: 8 });
        fireEvent.pointerMove(canvas, { clientX: 9 * BEAT, clientY: 60, pointerId: 8 });
        fireEvent.pointerMove(canvas, other);
        fireEvent.pointerCancel(canvas, other);
        fireEvent.lostPointerCapture(canvas, other);
        fireEvent.pointerUp(canvas, other);
        expect(commitWarpMarkerBeatDrag).not.toHaveBeenCalled();
        // Its press beside every marker takes nothing over, and the drag still follows back to where it began.
        fireEvent.pointerDown(canvas, other);
        fireEvent.pointerMove(canvas, { clientX: 8 * BEAT, clientY: 60, pointerId: 8 });
        // The last movement before the release is another pointer's, which moves nothing.
        fireEvent.pointerMove(canvas, other);
        fireEvent.pointerUp(canvas, { pointerId: 8 });

        expect(commitWarpMarkerBeatDrag).toHaveBeenCalledExactlyOnceWith({
            clipId: 'clip-a',
            markerId: 'm1',
            warpedBeat: 4,
        });
    });

    it('opens no menu and lets no second button take the focus while a grip is dragged', () => {
        renderClip();
        const canvas = screen.getByLabelText('Waveform editor');
        const element = dragTo('Fade in length', 5 * BEAT, 6 * BEAT, FADE_Y);
        const right = { button: 2, pointerId: 9, clientX: 2 * BEAT, clientY: 60 };

        for (const target of [canvas, grip('Clip end')]) {
            expect(fireEvent.pointerDown(target, right)).toBe(false);
            expect(fireEvent.contextMenu(target, right)).toBe(false);
        }
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        release(element);

        expect(sentPayloads()).toEqual([expect.objectContaining({ fadeInBeats: 2 })]);
    });

    it('opens no menu and lets no second button take the focus while a marker is dragged', () => {
        warpAt(true, [4]);
        renderClip();
        const canvas = screen.getByLabelText('Waveform editor');
        fireEvent.pointerDown(canvas, { clientX: 8 * BEAT, clientY: 60, pointerId: 8 });
        fireEvent.pointerMove(canvas, { clientX: 9 * BEAT, clientY: 60, pointerId: 8 });
        const right = { button: 2, pointerId: 9, clientX: 2 * BEAT, clientY: 60 };

        for (const target of [canvas, grip('Clip end')]) {
            expect(fireEvent.pointerDown(target, right)).toBe(false);
            expect(fireEvent.contextMenu(target, right)).toBe(false);
        }
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        fireEvent.pointerUp(canvas, { pointerId: 8 });

        expect(commitWarpMarkerBeatDrag).toHaveBeenCalledTimes(1);
    });

    it.each(MENU_PRESSES)('opens the menu on a macOS Ctrl+left press on $pressed, starting no drag', (row) => {
        const { x, y } = row;
        platform = vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue('MacIntel');
        warpAt(true, [4]);
        renderClip();
        const target = row.find();
        const press = { button: 0, ctrlKey: true, clientX: x, clientY: y, pointerId: POINTER };

        fireEvent.pointerDown(target, press);
        fireEvent.contextMenu(target, press);
        fireEvent.pointerMove(target, { ...press, clientX: x + BEAT });
        fireEvent.pointerUp(target, press);

        expect(screen.getByRole('menu')).toBeInTheDocument();
        expect(document.documentElement).not.toHaveAttribute('data-drag-gesture-active');
        expect(executeUserAppAction).not.toHaveBeenCalled();
        expect(commitWarpMarkerBeatDrag).not.toHaveBeenCalled();
    });

    it.each(MENU_PRESSES)('opens the menu on a long press on $pressed and gives the drag up', (row) => {
        const { x, y } = row;
        warpAt(true, [4]);
        renderClip();
        const target = row.find();
        const press = { clientX: x, clientY: y, pointerId: POINTER };

        fireEvent.pointerDown(target, press);
        fireEvent.contextMenu(target, press);

        expect(screen.getByRole('menu')).toBeInTheDocument();
        expect(document.documentElement).not.toHaveAttribute('data-drag-gesture-active');
        fireEvent.pointerMove(target, { ...press, clientX: x + BEAT });
        fireEvent.pointerUp(target, press);
        expect(executeUserAppAction).not.toHaveBeenCalled();
        expect(commitWarpMarkerBeatDrag).not.toHaveBeenCalled();
    });

    it('drags with Ctrl held where Ctrl+left is no right press', () => {
        platform = vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue('Win32');
        renderClip();
        const element = grip('Fade in length');
        const press = { button: 0, ctrlKey: true, clientX: 5 * BEAT, clientY: FADE_Y, pointerId: POINTER };

        fireEvent.pointerDown(element, press);
        fireEvent.pointerMove(element, { ...press, clientX: 6 * BEAT });
        release(element);

        expect(sentPayloads()).toEqual([expect.objectContaining({ fadeInBeats: 2 })]);
    });

    it('adds and removes no marker on a double-click while a grip is dragged', () => {
        warpAt(true, [4]);
        renderClip();
        const canvas = screen.getByLabelText('Waveform editor');
        const element = dragTo('Fade in length', 5 * BEAT, 6 * BEAT, FADE_Y);

        fireEvent.doubleClick(canvas, { clientX: 6 * BEAT, clientY: 60 });
        fireEvent.doubleClick(canvas, { clientX: 8 * BEAT, clientY: 60 });
        release(element);

        expect(addManualWarpMarker).not.toHaveBeenCalled();
        expect(removeWarpMarker).not.toHaveBeenCalled();
    });

    it('adds and removes no marker on a double-click while a marker is dragged', () => {
        warpAt(true, [4]);
        renderClip();
        const canvas = screen.getByLabelText('Waveform editor');
        const beside = { clientX: 6 * BEAT, clientY: 60, pointerId: 9 };
        fireEvent.pointerDown(canvas, { clientX: 8 * BEAT, clientY: 60, pointerId: 8 });

        // The second pointer's own press starts the double-click test afresh.
        fireEvent.pointerDown(canvas, beside);
        fireEvent.doubleClick(canvas, beside);
        fireEvent.doubleClick(canvas, { clientX: 8 * BEAT, clientY: 60 });
        expect(addManualWarpMarker).not.toHaveBeenCalled();
        expect(removeWarpMarker).not.toHaveBeenCalled();

        fireEvent.pointerUp(canvas, { pointerId: 8 });
        fireEvent.doubleClick(canvas, beside);
        expect(addManualWarpMarker).toHaveBeenCalledTimes(1);
    });

    it('leaves a fade square at full level when a fade of no length has an end gain left', () => {
        renderClip({ fadeInBeats: 0, fadeInEndGain: 0.5, fadeOutBeats: 0, fadeOutStartGain: 0.25 });

        expect(pressBox('Fade in length')[1]).toBe('21.9px');
        expect(pressBox('Fade out length')[1]).toBe('21.9px');
    });

    it('takes the square pressed where two stand on one beat at different levels', () => {
        renderClip({ fadeInBeats: 8, fadeInEndGain: 0.5 });

        release(dragTo('Fade out length', 12 * BEAT, 11 * BEAT, FADE_Y));

        expect(sentPayloads()).toEqual([expect.objectContaining({ fadeInBeats: 8, fadeOutBeats: 1 })]);
    });

    it('ends a drag whose grips are taken away, without an edit', () => {
        renderClip();
        const buffer = getCachedAudioBuffer({ bufferId: 'buf-a' });
        dragTo('Fade in length', 5 * BEAT, 6 * BEAT, FADE_Y);

        // The cache announces nothing, so a tempo change is what has the editor read it again.
        vi.mocked(getCachedAudioBuffer).mockReturnValue(null);
        act(() => transportStore.set({ ...defaultTransportState, tempo: 90 }));
        expect(screen.queryByRole('slider', { name: 'Fade in length' })).not.toBeInTheDocument();
        expect(document.documentElement).not.toHaveAttribute('data-drag-gesture-active');
        expect(fireEvent.keyDown(document.body, { key: 'Escape' })).toBe(true);
        vi.mocked(getCachedAudioBuffer).mockReturnValue(buffer);
        act(() => transportStore.set(defaultTransportState));
        release(grip('Fade in length'));
        expect(executeUserAppAction).not.toHaveBeenCalled();

        release(dragTo('Fade in length', 5 * BEAT, 7 * BEAT, FADE_Y));
        expect(sentPayloads()).toEqual([expect.objectContaining({ fadeInBeats: 3 })]);
    });

    it('takes a press in a margin around each drawn grip', () => {
        renderClip();

        expect(pressBox('Clip start')).toEqual(['152px', '76px', '20px', '38px']);
        expect(pressBox('Fade in length')).toEqual(['188.5px', '21.9px', '23px', '23px']);
        const drawn = grip('Clip start').firstElementChild as HTMLElement;
        expect(drawn).toHaveStyle({ left: '8px', top: '8px', width: '4px', height: '22px' });
    });

    it('gives the margin up to a warp marker at either edge or beside a fade square', () => {
        warpAt(true, [0, 1.25, 8]);
        renderClip();

        expect(pressBox('Clip start')).toEqual(['160px', '84px', '4px', '22px']);
        expect(pressBox('Clip end')).toEqual(['476px', '84px', '4px', '22px']);
        expect(pressBox('Fade in length')).toEqual(['196.5px', '29.9px', '7px', '7px']);

        act(() => warpAt(true, [0]));
        expect(pressBox('Clip end')).toEqual(['468px', '76px', '20px', '38px']);
        act(() => warpAt(false, [0, 1.25, 8]));

        expect(pressBox('Clip start')).toEqual(['152px', '76px', '20px', '38px']);
        expect(pressBox('Fade in length')).toEqual(['188.5px', '21.9px', '23px', '23px']);
    });

    it('takes no press on the focus ring, which reaches a pixel past a grip without its margin', () => {
        warpAt(true, [0]);
        renderClip();

        const ring = grip('Clip start').firstElementChild?.firstElementChild;

        expect(ring).toHaveClass('-inset-px', 'pointer-events-none');
    });

    it('holds a released edge inside a range that closed in during the drag', () => {
        const clip = renderClip();

        const element = dragTo('Clip end', 12 * BEAT, 6 * BEAT, EDGE_Y);
        storeClip({ ...clip, startBeat: 8 });
        release(element);

        expect(sentPayloads()).toEqual([{ clipId: 'clip-a', newEndBeat: 9 }]);
    });

    it('holds a released fade to half of a clip shortened during the drag', () => {
        const clip = renderClip();

        const element = dragTo('Fade in length', 5 * BEAT, 8 * BEAT, FADE_Y);
        storeClip({ ...clip, endBeat: 8 });
        release(element);

        expect(sentPayloads()).toEqual([expect.objectContaining({ fadeInBeats: 2 })]);
    });

    it('leaves a drag alone when another pointer presses, cancels or loses capture', () => {
        renderClip();

        const element = dragTo('Fade in length', 5 * BEAT, 6 * BEAT, FADE_Y);
        fireEvent.pointerCancel(element, { pointerId: 8 });
        fireEvent.lostPointerCapture(element, { pointerId: 8 });
        const other = grip('Clip end');
        fireEvent.pointerDown(other, { clientX: 12 * BEAT, clientY: EDGE_Y, pointerId: 8 });
        fireEvent.pointerUp(other, { pointerId: 8 });
        release(element);

        expect(sentPayloads()).toEqual([expect.objectContaining({ fadeInBeats: 2 })]);
    });

    it('lengthens the fade out as its square is drawn back from the end', () => {
        renderClip();

        release(dragTo('Fade out length', 12 * BEAT, 10 * BEAT, FADE_Y));

        expect(sentPayloads()).toEqual([expect.objectContaining({ fadeInBeats: 1, fadeOutBeats: 2 })]);
    });

    it.each([
        { toX: 7 * BEAT, taken: 'Fade in length', sent: { fadeInBeats: 3, fadeOutBeats: 4 } },
        { toX: 9 * BEAT, taken: 'Fade out length', sent: { fadeInBeats: 4, fadeOutBeats: 3 } },
    ])('takes $taken from squares on one spot by the way the pointer first goes', ({ toX, taken, sent }) => {
        renderClip({ fadeInBeats: 4, fadeOutBeats: 4 });

        const element = dragTo('Fade out length', 8 * BEAT, toX, FADE_Y);
        expect(grip(taken)).toHaveFocus();
        release(element);

        expect(sentPayloads()).toEqual([expect.objectContaining(sent)]);
    });

    it('ends a drag for good once its value changed elsewhere, even when the value comes back', () => {
        const clip = renderClip();

        const element = dragTo('Fade in length', 5 * BEAT, 6 * BEAT, FADE_Y);
        storeClip({ ...clip, fadeInBeats: 3 });
        expect(document.documentElement).not.toHaveAttribute('data-drag-gesture-active');
        storeClip(clip);
        release(element);

        expect(executeUserAppAction).not.toHaveBeenCalled();
        expect(grip('Fade in length')).toHaveAttribute('aria-valuenow', '1');
    });

    it('lets go of Escape when the dragged clip goes', () => {
        renderClip();
        dragTo('Fade in length', 5 * BEAT, 6 * BEAT, FADE_Y);
        expect(document.documentElement).toHaveAttribute('data-drag-gesture-active');

        act(() => trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] }));

        expect(document.documentElement).not.toHaveAttribute('data-drag-gesture-active');
    });

    it('asks for the clip end limit again when the tempo changes', () => {
        vi.mocked(getClipEndLimit).mockReturnValue(20);
        renderClip();
        expect(grip('Clip end')).toHaveAttribute('aria-valuemax', '20');
        vi.mocked(getClipEndLimit).mockReturnValue(14);

        act(() => transportStore.set({ ...defaultTransportState, tempo: 90 }));

        expect(grip('Clip end')).toHaveAttribute('aria-valuemax', '14');
    });

    it('closes the right-click menu on a press on a grip', () => {
        renderClip();
        fireEvent.contextMenu(screen.getByLabelText('Waveform editor'), { clientX: 32, clientY: 48 });
        expect(screen.getByRole('menu')).toBeInTheDocument();

        release(dragTo('Clip start', 4 * BEAT, 4 * BEAT, EDGE_Y));

        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });

    /** As a right press on a grip does: the grip takes the focus, which the closing menu will hand back. */
    const openMenuOnGrip = (name: string): void => {
        act(() => grip(name).focus());
        fireEvent.contextMenu(grip(name));
        expect(screen.getByRole('menu')).toBeInTheDocument();
    };

    it("drags a grip pressed while another grip's menu is open, and focuses it", () => {
        renderClip();
        openMenuOnGrip('Fade in length');

        const element = dragTo('Clip start', 4 * BEAT, 5 * BEAT, EDGE_Y);
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        expect(grip('Clip start')).toHaveFocus();
        release(element);

        expect(sentPayloads()).toEqual([{ clipId: 'clip-a', newStartBeat: 5 }]);
        expect(grip('Clip start')).toHaveFocus();
    });

    it("leaves the keys to a grip pressed and released while another grip's menu is open", () => {
        renderClip();
        openMenuOnGrip('Fade in length');

        const element = dragTo('Clip start', 4 * BEAT, 4 * BEAT, EDGE_Y);
        expect(grip('Clip start')).toHaveFocus();
        release(element);
        expect(executeUserAppAction).not.toHaveBeenCalled();
        expect(grip('Clip start')).toHaveFocus();
        fireEvent.keyDown(document.activeElement ?? document.body, { key: 'ArrowRight' });

        expect(sentPayloads()).toEqual([{ clipId: 'clip-a', newStartBeat: 4.25 }]);
    });

    it("keeps focus on a grip whose press Escape ends while another grip's menu closes", () => {
        renderClip();
        openMenuOnGrip('Fade in length');

        const element = dragTo('Clip start', 4 * BEAT, 4 * BEAT, EDGE_Y);
        fireEvent.keyDown(element, { key: 'Escape' });
        release(element);

        expect(grip('Clip start')).toHaveFocus();
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it.each([
        ['before any movement', 4 * BEAT],
        ['during a moved drag', 5 * BEAT],
    ])('gives a drag up when the window loses focus %s', (_name, toX) => {
        renderClip();
        const element = dragTo('Clip start', 4 * BEAT, toX, EDGE_Y);

        fireEvent.blur(window);
        // The pointer comes back and goes on, its release never seen.
        fireEvent.pointerMove(element, { clientX: 6 * BEAT, clientY: EDGE_Y, pointerId: POINTER });
        release(element);

        expect(screen.queryByTestId('waveform-edge-line')).not.toBeInTheDocument();
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    /** Picks up the marker heard on beat 8 where it stands at `fromX`, and draws it one beat later. */
    const dragMarkerFrom = (fromX: number): HTMLElement => {
        const canvas = screen.getByLabelText('Waveform editor');
        fireEvent.pointerDown(canvas, { clientX: fromX, clientY: 60, pointerId: 8 });
        fireEvent.pointerMove(canvas, { clientX: fromX + BEAT, clientY: 60, pointerId: 8 });
        return canvas;
    };

    it('gives a marker drag up when the window loses focus, and takes the next one', () => {
        warpAt(true, [4]);
        renderClip();
        const layer = grip('Clip start').parentElement as HTMLElement;
        const canvas = dragMarkerFrom(8 * BEAT);
        expect(layer.style.transform).toBe('translateX(40px)');

        fireEvent.blur(window);

        expect(document.documentElement).not.toHaveAttribute('data-drag-gesture-active');
        expect(layer.style.transform).toBe('translateX(0px)');
        fireEvent.pointerUp(canvas, { pointerId: 8 });
        expect(commitWarpMarkerBeatDrag).not.toHaveBeenCalled();
        // A preview left behind would have this drag start a beat further on.
        fireEvent.pointerUp(dragMarkerFrom(8 * BEAT), { pointerId: 8 });
        expect(commitWarpMarkerBeatDrag).toHaveBeenCalledExactlyOnceWith({
            clipId: 'clip-a',
            markerId: 'm1',
            warpedBeat: 5,
        });
    });

    it('leaves a released marker drag alone when the window loses focus', () => {
        // The store has not answered, so the released preview is still what is drawn.
        vi.mocked(commitWarpMarkerBeatDrag).mockReturnValueOnce(new Promise(() => {}));
        warpAt(true, [4]);
        renderClip();
        fireEvent.pointerUp(dragMarkerFrom(8 * BEAT), { pointerId: 8 });

        fireEvent.blur(window);

        // The view stayed where the release left it, a beat before the song's start.
        fireEvent.pointerUp(dragMarkerFrom(9 * BEAT), { pointerId: 8 });
        expect(commitWarpMarkerBeatDrag).toHaveBeenLastCalledWith({ clipId: 'clip-a', markerId: 'm1', warpedBeat: 6 });
    });

    it('starts no drag until the pointer has moved 4px', () => {
        renderClip();

        const element = dragTo('Clip start', 4 * BEAT, 4 * BEAT + 3, EDGE_Y);
        expect(screen.queryByTestId('waveform-edge-line')).not.toBeInTheDocument();
        fireEvent.pointerMove(element, { clientX: 4 * BEAT + 4, clientY: EDGE_Y, pointerId: POINTER });

        expect(screen.getByTestId('waveform-edge-line')).toBeInTheDocument();
    });

    it.each([
        ['lost capture', (element: HTMLElement) => fireEvent.lostPointerCapture(element, { pointerId: POINTER })],
        ['blur', (element: HTMLElement) => act(() => element.blur())],
    ])('gives a drag up on %s', (_name, giveUp) => {
        renderClip();
        const element = dragTo('Fade in length', 5 * BEAT, 6 * BEAT, FADE_Y);

        giveUp(element);
        release(element);

        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('gives a drag up when the editor turns to another clip, also after turning back', () => {
        const track = normalizeTrack({
            id: 'track-a',
            name: 'Track',
            kind: 'audio',
            clips: [audioClip(), audioClip({ id: 'clip-b', startBeat: 20, endBeat: 28 })],
        });
        act(() => trackStore.set({ tracks: [track], selectedTrackId: null, ghostClips: [] }));
        const { rerender } = render(<WaveformEditor clipId="clip-a" audioBufferId="buf-a" />);
        dragTo('Fade in length', 5 * BEAT, 6 * BEAT, FADE_Y);

        rerender(<WaveformEditor clipId="clip-b" audioBufferId="buf-a" />);
        rerender(<WaveformEditor clipId="clip-a" audioBufferId="buf-a" />);
        release(grip('Fade in length'));

        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('takes no drag from the right button', () => {
        renderClip();
        const element = grip('Clip start');

        fireEvent.pointerDown(element, { clientX: 4 * BEAT, clientY: EDGE_Y, pointerId: POINTER, button: 2 });
        fireEvent.pointerMove(element, { clientX: 6 * BEAT, clientY: EDGE_Y, pointerId: POINTER });
        release(element);

        expect(screen.queryByTestId('waveform-edge-line')).not.toBeInTheDocument();
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('takes the grip nearest the press where two overlap', () => {
        renderClip({ endBeat: 6, fadeInBeats: 0.25, fadeOutBeats: 1.5 });

        const element = dragTo('Fade out length', 4.25 * BEAT, 4.75 * BEAT, FADE_Y);
        expect(grip('Fade in length')).toHaveFocus();
        release(element);

        expect(sentPayloads()).toEqual([expect.objectContaining({ fadeInBeats: 0.75, fadeOutBeats: 1.5 })]);
    });

    it('draws the fade line to the dragged length before the release', () => {
        renderClip();
        // A full gain stands 61.6 above the wave's middle at 95.
        expect(lineTo).toHaveBeenCalledWith(5 * BEAT, expect.closeTo(33.4));
        lineTo.mockClear();

        dragTo('Fade in length', 5 * BEAT, 6 * BEAT, FADE_Y);

        expect(lineTo).toHaveBeenCalledWith(6 * BEAT, expect.closeTo(33.4));
    });

    it('draws the wave with the dragged fade before the release', () => {
        vi.mocked(getCachedAudioBufferWaveformPeaks).mockImplementation(({ numBins }) =>
            new Float32Array(numBins).fill(1)
        );
        renderClip();
        // Three quarters of a full peak: the gain half a beat before the end of a two beat fade.
        const faded = expect.closeTo(48.8);
        expect(lineTo).not.toHaveBeenCalledWith(5.5 * BEAT, faded);

        dragTo('Fade in length', 5 * BEAT, 6 * BEAT, FADE_Y);

        expect(lineTo).toHaveBeenCalledWith(5.5 * BEAT, faded);
    });

    it('moves the grips with the view while a marker drag shifts it', () => {
        setWarpState('clip-a', {
            enabled: true,
            markers: [{ id: 'm1', originalBeat: 0, warpedBeat: 0 }],
            stretchMode: 'phase-vocoder',
            originalTempo: 120,
        });
        renderClip({ startBeat: 16, endBeat: 20 });
        const layer = grip('Clip start').parentElement as HTMLElement;
        const canvas = screen.getByLabelText('Waveform editor');
        expect(layer.style.transform).toBe('translateX(-480px)');

        fireEvent.pointerDown(canvas, { clientX: 4 * BEAT, clientY: 60, pointerId: POINTER });
        fireEvent.pointerMove(canvas, { clientX: 6 * BEAT, clientY: 60, pointerId: POINTER });

        expect(layer.style.transform).toBe('translateX(-400px)');
    });

    it('keeps a grip within half a device pixel of its canvas line at pixel ratio 2', () => {
        Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 2 });
        renderClip({ startBeat: 5.31, endBeat: 13.31 });
        const element = grip('Clip start');
        const layer = element.parentElement as HTMLElement;

        const shift = Number(/translateX\((.+)px\)/.exec(layer.style.transform)?.[1]);
        const gripX = Number.parseFloat(element.style.left) + 8 + shift;
        const lines = fillRect.mock.calls.filter(([, y, , height]) => y === 18 && height === 201);

        // 1.31 beats of 40px is 52.4px, held to the half pixel.
        expect(shift).toBe(-52.5);
        expect(lines.some(([x]) => Math.abs((x as number) - gripX) <= 0.25)).toBe(true);
    });

    it('scrolls a grip into view once its key edit moves it, and not for a pointer drag', () => {
        const scrollIntoView = vi.fn();
        Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: scrollIntoView });
        const clip = renderClip();

        fireEvent.keyDown(grip('Clip end'), { key: 'ArrowRight' });
        expect(scrollIntoView).not.toHaveBeenCalled();
        storeClip({ ...clip, endBeat: 12.25 });

        expect(scrollIntoView).toHaveBeenCalledExactlyOnceWith({ block: 'nearest', inline: 'nearest' });
        expect(scrollIntoView.mock.contexts[0]).toBe(grip('Clip end'));
        release(dragTo('Clip end', 12 * BEAT, 14 * BEAT, EDGE_Y));
        expect(scrollIntoView).toHaveBeenCalledTimes(1);
    });

    it('draws the focus ring outside the halo, which stays as it is on focus', () => {
        renderClip();

        const shape = grip('Clip start').firstElementChild as HTMLElement;

        expect(shape).toHaveClass('outline-1', 'outline-[var(--color-piano-roll-row)]');
        expect(shape.className).not.toContain('group-focus-visible');
        expect(shape.firstElementChild).toHaveClass('-inset-px', 'group-focus-visible:outline-ring');
    });

    it('names system colours for shape, halo and ring under forced colours', () => {
        renderClip();

        const shape = grip('Clip start').firstElementChild as HTMLElement;

        expect(shape).toHaveClass(
            'forced-colors:forced-color-adjust-none',
            'forced-colors:bg-[CanvasText]',
            'forced-colors:outline-[Canvas]'
        );
        expect(shape.firstElementChild).toHaveClass('forced-colors:group-focus-visible:outline-[Highlight]');
    });

    it.each([
        { name: 'Clip start', clip: {}, fromX: 4 * BEAT, toX: 4.5 * BEAT, left: '188px', besideLeft: false },
        { name: 'Clip end', clip: {}, fromX: 12 * BEAT, toX: 11 * BEAT, left: '432px', besideLeft: true },
        // Held at its limit in the left half of the view, with the pointer far into the right half.
        {
            name: 'Clip start',
            clip: { startBeat: 2, endBeat: 4 },
            fromX: 2 * BEAT,
            toX: 10 * BEAT,
            left: '128px',
            besideLeft: false,
        },
    ])('stands the $name tip beside the grip, towards the middle of the view', (drag) => {
        renderClip(drag.clip);
        // Wide enough to hold both edge grips of the eight beat clip.
        placeView(grip(drag.name), 0, 560);

        dragTo(drag.name, drag.fromX, drag.toX, EDGE_Y);

        const tip = screen.getByTestId('waveform-grip-tip');
        const room = screen.getByTestId('waveform-grip-tip-room');
        expect(room.style.flexBasis).toBe(`calc(${drag.left} - var(--beat-layer-offset))`);
        let holder = screen.getByTestId('waveform-grip-tip-row');
        if (drag.besideLeft) {
            holder = room;
        }
        expect(tip.parentElement).toBe(holder);
    });

    it('keeps the tip in a row as wide as the view and standing where the view stands', async () => {
        renderClip();
        const scroller = screen.getByLabelText('Waveform editor').parentElement?.parentElement as HTMLElement;
        const layer = grip('Clip end').parentElement as HTMLElement;

        // The end goes to 560px, past the 400px view.
        dragTo('Clip end', 12 * BEAT, 14 * BEAT, EDGE_Y);

        const row = screen.getByTestId('waveform-grip-tip-row');
        const room = screen.getByTestId('waveform-grip-tip-room');
        expect(row.style.width).toBe('400px');
        expect(row.style.left).toBe('var(--beat-layer-offset)');
        expect(room.style.flexBasis).toBe('calc(552px - var(--beat-layer-offset))');
        expect(room).toContainElement(screen.getByTestId('waveform-grip-tip'));
        expect(layer.style.getPropertyValue('--beat-layer-offset')).toBe('0px');

        Object.defineProperty(scroller, 'scrollLeft', { configurable: true, writable: true, value: 40 });
        fireEvent.scroll(scroller);

        await waitFor(() => expect(layer.style.getPropertyValue('--beat-layer-offset')).toBe('40px'));
    });

    it('takes a grip and its margin away only once its drawn box is wholly outside the view', () => {
        renderClip();

        // The start grip's box runs from 160 to 164; the view is 400 wide.
        const element = grip('Clip start');

        expect(element.style.clipPath).toBe(
            'inset(clamp(-40px, (max(var(--beat-layer-offset) - 164px, ' +
                '-240px - var(--beat-layer-offset)) + 0.01px) * 100000, 100%))'
        );
        expect(emptiedAt(element, 163)).toBe(false);
        expect(emptiedAt(element, 164)).toBe(true);
        expect(emptiedAt(element, -239)).toBe(false);
        expect(emptiedAt(element, -240)).toBe(true);
    });

    it('gives a press to no grip that is outside the view, however near', () => {
        renderClip();
        placeView(grip('Fade in length'), 170, 400);

        // Nearest to the start grip, which the view has left behind.
        release(dragTo('Fade in length', 170, 170 + BEAT, EDGE_Y));

        expect(sentPayloads()).toEqual([expect.objectContaining({ fadeInBeats: 2 })]);
    });

    it('stands a fade square on the end of its line when a split left that end short', () => {
        renderClip({ fadeInBeats: 2, fadeInEndGain: 0.5, fadeOutBeats: 1, fadeOutStartGain: 0.25 });
        // Past the 8px margin, to the middle of the 7px square.
        const centre = (name: string): number => Number.parseFloat(grip(name).style.top) + 8 + 3.5;

        // The wave's middle is 95 down and a full gain stands 61.6 above it.
        expect(centre('Fade in length')).toBeCloseTo(64.2);
        expect(centre('Fade out length')).toBeCloseTo(79.6);
        expect(lineTo).toHaveBeenCalledWith(6 * BEAT, expect.closeTo(64.2));
    });

    it('holds a fade square at song beat 0 whole', () => {
        renderClip({ startBeat: 0, endBeat: 8, fadeInBeats: 0 });

        expect(grip('Fade in length').style.left).toBe('-8px');
    });

    it('places the fade out label by its right edge', () => {
        renderClip({ endBeat: 20, fadeOutBeats: 3 });

        const label = screen.getByText('Fade out 3 beats');

        expect(label.style.left).toBe('672.5px');
        expect(label).toHaveClass('-translate-x-full');
    });

    it('measures the labels again once a font has loaded', () => {
        const loaded: (() => void)[] = [];
        Object.defineProperty(document, 'fonts', {
            configurable: true,
            value: {
                status: 'loaded',
                ready: Promise.resolve(),
                addEventListener: (_type: string, listener: () => void) => loaded.push(listener),
                removeEventListener: vi.fn(),
            },
        });
        renderClip({ fadeOutBeats: 1 });
        expect(screen.getByText('Fade in 1 beat')).toBeInTheDocument();
        glyphWidth = 12;

        act(() => {
            for (const listener of loaded) {
                listener();
            }
        });

        expect(screen.queryByText('Fade in 1 beat')).not.toBeInTheDocument();
    });

    it('offers no grips for a clip that is not there', () => {
        render(<WaveformEditor clipId="gone" audioBufferId="buf-a" />);

        expect(screen.queryByRole('slider', { name: 'Clip start' })).not.toBeInTheDocument();
    });

    it('offers no grips for a clip without audio', () => {
        vi.mocked(getCachedAudioBuffer).mockReturnValue(null);

        renderClip();

        expect(screen.queryByRole('slider', { name: 'Clip start' })).not.toBeInTheDocument();
    });
});
