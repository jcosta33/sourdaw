import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { automationStore, type AutomationLane } from '#/modules/Automation/stores';
import { setTrackHeight, TRACK_HEIGHT_VALUES } from '#/modules/Preferences/useCases';

import { createTrack, type Track } from '../../../models/Track';
import { defaultTimelineEditingState, timelineEditingStore } from '../../../stores/timelineEditingStore';
import { setTimelineTrackHeightPreview, timelineViewStore } from '../../../stores/timelineViewStore';
import { trackStore } from '../../../stores/trackStore';
import { TimelineVScrollbar } from '../TimelineVScrollbar';

const VIEWPORT_HEIGHT = 400;
const BAR_NAME = 'Scroll timeline vertically';

/** Tracks of 100px each, so their number gives the height of the content. */
const makeTracks = (count: number): Track[] =>
    Array.from({ length: count }, (_, index) => {
        const id = `track-${String(index)}`;
        const track = createTrack({
            id,
            kind: 'audio',
            name: id,
            initialDeviceId: `${id}-device`,
            initialAlternativeId: `${id}-alternative`,
        });
        return { ...track, height: 100 };
    });

const lane: AutomationLane = {
    id: 'pan',
    trackId: 'track-0',
    parameterId: 'pan',
    parameterName: 'Pan',
    points: [],
    objects: [],
    visible: true,
    enabled: true,
    collapsed: false,
    minValue: -1,
    maxValue: 1,
};

const showContent = (trackCount: number, scrollY = 0, viewportHeight = VIEWPORT_HEIGHT): void => {
    trackStore.set({ tracks: makeTracks(trackCount), selectedTrackId: null });
    timelineViewStore.set({ scrollX: 0, scrollY, pixelsPerBeat: 12, autoScrollEnabled: true, viewportHeight });
};

const canvas = document.createElement('canvas');
Object.defineProperty(canvas, 'clientHeight', { configurable: true, value: VIEWPORT_HEIGHT });

const renderBar = () => render(<TimelineVScrollbar controlsId="surface" canvasRef={{ current: canvas }} />);

const readThumb = (): HTMLElement => screen.getByRole('scrollbar', { name: BAR_NAME });

const capture = vi.fn();
const scrollY = (): number | undefined => timelineViewStore.value?.scrollY;

/** The thumb, ready to be dragged: jsdom captures no pointer. */
const grabbableThumb = (): HTMLElement => {
    const thumb = readThumb();
    Object.defineProperty(thumb, 'setPointerCapture', { configurable: true, value: capture });
    return thumb;
};

const nextFrame = (): void => {
    act(() => {
        vi.advanceTimersToNextFrame();
    });
};

describe('TimelineVScrollbar', () => {
    beforeEach(() => {
        configureAutomergeStoragePort(null);
        automationStore.set({ lanes: [] });
        timelineEditingStore.set(defaultTimelineEditingState);
        capture.mockClear();
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
        setTrackHeight('normal');
    });

    it.each([
        { name: 'the content fits', tracks: 4, viewportHeight: VIEWPORT_HEIGHT },
        { name: 'no height is measured yet', tracks: 20, viewportHeight: 0 },
    ])('draws nothing while $name', ({ tracks, viewportHeight }) => {
        showContent(tracks, 0, viewportHeight);

        const { container } = renderBar();

        expect(container).toBeEmptyDOMElement();
    });

    it('sizes and places its thumb by the offset, in a strip that lets presses through', () => {
        showContent(20, 800);
        renderBar();
        const thumb = readThumb();

        // 400px of 2000px in view: an 80px thumb, halfway through its 320px of travel.
        expect(thumb).toHaveStyle({ height: '80px', top: '160px' });
        expect(thumb).toHaveAttribute('aria-orientation', 'vertical');
        expect(thumb).toHaveAttribute('aria-controls', 'surface');
        expect(thumb).toHaveAttribute('aria-valuemin', '0');
        expect(thumb).toHaveAttribute('aria-valuemax', '1600');
        expect(thumb).toHaveAttribute('aria-valuenow', '800');
        expect(thumb).toHaveClass('pointer-events-auto');
        expect(screen.getByTestId('timeline-vertical-scrollbar')).toHaveClass(
            'pointer-events-none',
            'absolute',
            'inset-y-0',
            'right-0',
            'w-2.5'
        );
    });

    it('fills its thumb with the shared scrollbar colour', () => {
        showContent(20);
        renderBar();

        expect(readThumb()).toHaveClass('bg-scrollbar-thumb');
        expect(readThumb()).not.toHaveClass('daw-scrollbar-thumb');
    });

    it('keeps its thumb at least 40px high', () => {
        showContent(100);
        renderBar();

        expect(readThumb()).toHaveStyle({ height: '40px' });
    });

    it('follows the tracks, the automation lanes, the editing state, the height mode and a resize preview', () => {
        showContent(20);
        renderBar();
        const max = (): string | null => readThumb().getAttribute('aria-valuemax');

        act(() => trackStore.set({ tracks: makeTracks(10), selectedTrackId: null }));
        expect(max()).toBe('600');

        act(() => automationStore.set({ lanes: [lane] }));
        expect(max()).toBe('600');
        act(() => timelineEditingStore.set({ ...defaultTimelineEditingState, automationVisibility: 'overlay' }));
        expect(max()).toBe('640');

        act(() => setTimelineTrackHeightPreview('track-1', 160));
        expect(max()).toBe('700');
        act(() => setTimelineTrackHeightPreview('track-1', null));

        act(() => setTrackHeight('compact'));
        const scale = TRACK_HEIGHT_VALUES.compact / TRACK_HEIGHT_VALUES.normal;
        expect(max()).toBe(String(Math.round(1000 * scale + 40 - VIEWPORT_HEIGHT)));
    });

    it('drags its thumb through the offsets, with one write a frame, until the release', () => {
        showContent(20, 800);
        renderBar();
        const thumb = grabbableThumb();

        fireEvent.pointerDown(thumb, { button: 0, clientY: 100, pointerId: 3 });
        fireEvent.pointerMove(thumb, { clientY: 116, pointerId: 3 });
        fireEvent.pointerMove(thumb, { clientY: 132, pointerId: 3 });
        expect(capture).toHaveBeenCalledExactlyOnceWith(3);
        expect(scrollY()).toBe(800);

        nextFrame();
        // 32px of 320px of travel is a tenth of the 1600px range.
        expect(scrollY()).toBe(960);

        fireEvent.pointerUp(thumb, { pointerId: 3 });
        fireEvent.pointerMove(thumb, { clientY: 180, pointerId: 3 });
        nextFrame();
        expect(scrollY()).toBe(960);
    });

    it.each(['pointerUp', 'pointerCancel', 'lostPointerCapture'] as const)(
        'writes where the pointer was and follows it no further after %s',
        (ending) => {
            showContent(20, 800);
            renderBar();
            const thumb = grabbableThumb();
            fireEvent.pointerDown(thumb, { button: 0, clientY: 100, pointerId: 4 });
            fireEvent.pointerMove(thumb, { clientY: 132, pointerId: 4 });

            fireEvent[ending](thumb, { pointerId: 4 });
            expect(scrollY()).toBe(960);

            fireEvent.pointerMove(thumb, { clientY: 180, pointerId: 4 });
            nextFrame();
            expect(scrollY()).toBe(960);
        }
    );

    it('stops following the pointer when it unmounts in mid-drag', () => {
        showContent(20, 800);
        const { unmount } = renderBar();
        const thumb = grabbableThumb();
        fireEvent.pointerDown(thumb, { button: 0, clientY: 100, pointerId: 5 });

        unmount();
        fireEvent.pointerMove(thumb, { clientY: 180, pointerId: 5 });
        nextFrame();

        expect(scrollY()).toBe(800);
    });

    it('starts no drag for a secondary button and takes no focus on a press', () => {
        showContent(20, 800);
        renderBar();
        const thumb = grabbableThumb();

        fireEvent.pointerDown(thumb, { button: 2, clientY: 100, pointerId: 6 });

        expect(capture).not.toHaveBeenCalled();
        expect(fireEvent.mouseDown(thumb)).toBe(false);
    });

    it.each([
        { key: 'ArrowUp', offset: 760 },
        { key: 'ArrowDown', offset: 840 },
        { key: 'PageUp', offset: 400 },
        { key: 'PageDown', offset: 1200 },
        { key: 'Home', offset: 0 },
        { key: 'End', offset: 1600 },
    ])('scrolls to $offset on $key and keeps the key', ({ key, offset }) => {
        showContent(20, 800);
        renderBar();
        const reached = vi.fn();
        window.addEventListener('keydown', reached);

        const isLeftToTheBrowser = fireEvent.keyDown(readThumb(), { key });
        window.removeEventListener('keydown', reached);

        expect(scrollY()).toBe(offset);
        expect(isLeftToTheBrowser).toBe(false);
        expect(reached).not.toHaveBeenCalled();
    });

    it.each([
        { name: 'Ctrl+ArrowDown', init: { key: 'ArrowDown', ctrlKey: true } },
        { name: 'Meta+ArrowUp', init: { key: 'ArrowUp', metaKey: true } },
        { name: 'Alt+PageDown', init: { key: 'PageDown', altKey: true } },
        { name: 'Shift+End', init: { key: 'End', shiftKey: true } },
        { name: 'Space', init: { key: ' ' } },
        { name: 'a letter', init: { key: 's' } },
    ])('leaves $name to the shortcuts', ({ init }) => {
        showContent(20, 800);
        renderBar();
        const reached = vi.fn();
        window.addEventListener('keydown', reached);

        const isLeftToTheBrowser = fireEvent.keyDown(readThumb(), init);
        window.removeEventListener('keydown', reached);

        expect(scrollY()).toBe(800);
        expect(isLeftToTheBrowser).toBe(true);
        expect(reached).toHaveBeenCalledOnce();
    });

    it.each([
        { name: 'hands the canvas the focus its thumb held', holdsFocus: true },
        { name: 'leaves the focus where it is once its thumb let it go', holdsFocus: false },
    ])('$name when the content comes to fit', ({ holdsFocus }) => {
        showContent(20);
        const elsewhere = document.createElement('button');
        canvas.tabIndex = 0;
        document.body.append(canvas, elsewhere);
        renderBar();
        act(() => readThumb().focus());
        if (!holdsFocus) {
            act(() => elsewhere.focus());
        }

        act(() => trackStore.set({ tracks: makeTracks(4), selectedTrackId: null }));

        expect(screen.queryByRole('scrollbar')).toBeNull();
        expect(document.activeElement).toBe(holdsFocus ? canvas : elsewhere);
        canvas.remove();
        elsewhere.remove();
    });

    it('scrolls and zooms under the wheel as the canvas does', () => {
        showContent(20, 800);
        renderBar();

        fireEvent.wheel(readThumb(), { deltaY: 50 });
        expect(scrollY()).toBe(850);

        fireEvent.wheel(readThumb(), { deltaY: -100, ctrlKey: true });
        expect(timelineViewStore.value?.pixelsPerBeat).toBe(12.5);
        expect(scrollY()).toBe(850);
    });
});
