import { act, render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';

import { timelineGestureCancelerRef } from '../../../stores/timelineGestureCancelerRef';
import { TimelineMinimap } from '../TimelineMinimap';

const timelineMinimapUseCaseMocks = vi.hoisted(() => ({
    setTimelineMinimapScrollX: vi.fn(),
    setTimelineMinimapAutoScroll: vi.fn(),
}));

const transportStoreMock = vi.hoisted(() => ({
    value: { isPlaying: false },
}));

const storeOverrides = vi.hoisted(() => ({
    values: new Map<unknown, unknown>(),
}));

const meterMapStoreMock = vi.hoisted(() => ({ value: { changes: [] } }));
const markerStoreMock = vi.hoisted(() => ({
    value: { markers: [], sections: [] },
    subscribe: () => () => undefined,
    set: () => undefined,
}));
const timelineViewStoreMock = vi.hoisted(() => ({
    value: { scrollX: 0, scrollY: 0, pixelsPerBeat: 12, autoScrollEnabled: true },
    subscribe: () => () => undefined,
    set: () => undefined,
}));

// Mock external dependencies
vi.mock('#/infra/store/useStore', () => ({
    useStore: vi.fn((store, defaultValue) =>
        storeOverrides.values.has(store) ? storeOverrides.values.get(store) : defaultValue
    ),
}));

vi.mock('#/modules/Transport/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/stores')>()),
    transportStore: transportStoreMock,
    timeSignatureMapStore: meterMapStoreMock,
}));

const trackStoreMock = vi.hoisted(() => ({
    value: { tracks: [] as { clips: { endBeat: number }[] }[], selectedTrackId: null },
    subscribe: () => () => undefined,
    set: () => undefined,
}));

vi.mock('../../../stores/trackStore', () => ({
    trackStore: trackStoreMock,
}));

vi.mock('../../../stores/markerStore', () => ({
    markerStore: markerStoreMock,
    defaultMarkerStoreState: { markers: [], sections: [] },
}));

vi.mock('../../../stores/timelineViewStore', () => ({
    timelineViewStore: timelineViewStoreMock,
    setScrollY: vi.fn(),
    setScrollX: vi.fn(),
    setAutoScroll: vi.fn(),
}));

vi.mock('../../../useCases/setTimelineMinimapScrollX', () => ({
    setTimelineMinimapScrollX: timelineMinimapUseCaseMocks.setTimelineMinimapScrollX,
}));

vi.mock('../../../useCases/setTimelineMinimapAutoScroll', () => ({
    setTimelineMinimapAutoScroll: timelineMinimapUseCaseMocks.setTimelineMinimapAutoScroll,
}));

vi.mock('../TimelineChromeSurface', () => ({
    TimelineChromeSurface: ({ children, ...props }: any) => <div {...props}>{children}</div>,
}));

// Track mock ResizeObserver
const observeMock = vi.fn();
const disconnectMock = vi.fn();
const unobserveMock = vi.fn();

let resizeCallback: (() => void) | null = null;

class MockResizeObserver {
    constructor(callback: ResizeObserverCallback) {
        resizeCallback = () => callback([], this);
    }
    observe = observeMock;
    disconnect = disconnectMock;
    unobserve = unobserveMock;
}

const POINTER = { pointerId: 1, isPrimary: true, button: 0, buttons: 1 };
const press = (target: Element, clientX: number, init: PointerEventInit = {}) =>
    fireEvent.pointerDown(target, { ...POINTER, clientX, ...init });
const dragTo = (target: Element, clientX: number, init: PointerEventInit = {}) =>
    fireEvent.pointerMove(target, { ...POINTER, clientX, ...init });

const renderWithTooltip = (ui: React.ReactElement) => {
    return render(<TooltipProvider>{ui}</TooltipProvider>);
};

describe('TimelineMinimap', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        transportStoreMock.value = { isPlaying: false };
        timelineViewStoreMock.value = { scrollX: 0, scrollY: 0, pixelsPerBeat: 12, autoScrollEnabled: true };
        trackStoreMock.value = { tracks: [], selectedTrackId: null };
        storeOverrides.values.clear();
        global.ResizeObserver = MockResizeObserver;
        // jsdom has no pointer capture.
        Element.prototype.setPointerCapture = vi.fn();
        Element.prototype.hasPointerCapture = () => false;
    });

    it('should render without crashing', () => {
        const { container } = renderWithTooltip(<TimelineMinimap />);
        expect(container.firstChild).toBeTruthy();
    });

    it('should render canvas element', () => {
        const { container } = renderWithTooltip(<TimelineMinimap />);
        const canvas = container.querySelector('canvas');
        expect(canvas).toBeInTheDocument();
    });

    it('should have correct accessibility attributes', () => {
        renderWithTooltip(<TimelineMinimap />);
        const slider = screen.getByRole('slider');
        expect(slider).toHaveAttribute(
            'aria-label',
            'Timeline minimap — drag the viewport to scroll, click to jump, or use arrow keys'
        );
        expect(slider).toHaveAttribute('aria-valuemin', '0');
        // 256 beats with 16 in view: the start can reach beat 240.
        expect(slider).toHaveAttribute('aria-valuemax', '240');
        expect(slider).toHaveAttribute('aria-valuenow', '0');
        // An unmeasured timeline shows the 16-beat fallback: bars 1 to 4 in 4/4.
        expect(slider).toHaveAttribute('aria-valuetext', 'Bars 1 to 4');
    });

    it('describes every valid section in musical order, including offscreen and dense labels', () => {
        storeOverrides.values.set(markerStoreMock, {
            markers: [],
            sections: [
                { id: 'outro', name: 'Outro', startBeat: 160, endBeat: 240, color: '#778899' },
                { id: 'tiny', name: 'Tiny', startBeat: 16, endBeat: 16.25, color: '#778899' },
                { id: 'intro', name: 'Intro', startBeat: 0, endBeat: 16, color: '#778899' },
                { id: 'empty', name: 'Empty', startBeat: 8, endBeat: 8, color: '#778899' },
            ],
        });
        storeOverrides.values.set(timelineViewStoreMock, {
            scrollX: 2000,
            scrollY: 0,
            pixelsPerBeat: 12,
            autoScrollEnabled: true,
        });
        const { container } = renderWithTooltip(<TimelineMinimap height={18} />);
        const slider = screen.getByRole('slider');

        expect(slider).toHaveAccessibleDescription(
            'Sections: Intro, start 1.1.1, end 5.1.1. Tiny, start 5.1.1, end 5.1.2. Outro, start 41.1.1, end 61.1.1.'
        );
        const description = document.getElementById(slider.getAttribute('aria-describedby') ?? '');
        expect(description).toHaveClass('sr-only');
        expect(slider).not.toContainElement(description);
        expect(container.firstElementChild).toBe(slider);
    });

    it('describes an empty section set without inventing landmarks', () => {
        renderWithTooltip(<TimelineMinimap />);

        expect(screen.getByRole('slider')).toHaveAccessibleDescription('No sections.');
    });

    it('formats section bounds through the current meter map and transport defaults', () => {
        storeOverrides.values.set(markerStoreMock, {
            markers: [],
            sections: [{ id: 'bridge', name: 'Bridge', startBeat: 11, endBeat: 14, color: '#778899' }],
        });
        const view = renderWithTooltip(<TimelineMinimap />);
        const slider = screen.getByRole('slider');
        expect(slider).toHaveAccessibleDescription('Sections: Bridge, start 3.4.1, end 4.3.1.');

        storeOverrides.values.set(meterMapStoreMock, {
            changes: [{ id: 'three-four', beat: 8, numerator: 3, denominator: 4 }],
        });
        view.rerender(
            <TooltipProvider>
                <TimelineMinimap />
            </TooltipProvider>
        );
        expect(slider).toHaveAccessibleDescription('Sections: Bridge, start 4.1.1, end 5.1.1.');

        storeOverrides.values.set(meterMapStoreMock, { changes: [] });
        storeOverrides.values.set(transportStoreMock, { timeSignatureNumerator: 3, timeSignatureDenominator: 4 });
        view.rerender(
            <TooltipProvider>
                <TimelineMinimap />
            </TooltipProvider>
        );
        expect(slider).toHaveAccessibleDescription('Sections: Bridge, start 4.3.1, end 5.3.1.');
    });

    describe('scrolled far past the minimum project span', () => {
        const scrollTo = (beat: number, meter?: { numerator: number; denominator: number }) => {
            storeOverrides.values.set(timelineViewStoreMock, {
                scrollX: beat * 12,
                scrollY: 0,
                pixelsPerBeat: 12,
                autoScrollEnabled: true,
            });
            if (meter) {
                storeOverrides.values.set(transportStoreMock, {
                    timeSignatureNumerator: meter.numerator,
                    timeSignatureDenominator: meter.denominator,
                });
            }
        };

        // At 12 px/beat, 12 px of timeline width shows one beat; the readout names the
        // timeline's span, so the timeline is measured at the same width as the minimap.
        const measureMinimap = (visibleBeats = 20) => {
            const view = storeOverrides.values.get(timelineViewStoreMock) as object;
            storeOverrides.values.set(timelineViewStoreMock, { ...view, viewportWidth: visibleBeats * 12 });
            vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
                new DOMRect(0, 0, visibleBeats * 12, 28)
            );
            act(() => resizeCallback?.());
        };

        it('keeps the value inside the range, clamped to the scroll range the strip stands for', () => {
            scrollTo(1000);
            renderWithTooltip(<TimelineMinimap />);
            const slider = screen.getByRole('slider');
            const max = Number(slider.getAttribute('aria-valuemax'));
            expect(max).toBe(240);
            expect(Number(slider.getAttribute('aria-valuenow'))).toBe(max);
        });

        it('reports the scroll start beat while it lies inside the span', () => {
            scrollTo(40);
            renderWithTooltip(<TimelineMinimap />);
            expect(screen.getByRole('slider')).toHaveAttribute('aria-valuenow', '40');
        });

        it.each([
            {
                name: '4/4 range ending on a bar line stops in the bar before it',
                from: 1000,
                beats: 20,
                text: 'Bars 251 to 255',
            },
            {
                name: '4/4 range ending mid-bar names the bar it ends in',
                from: 1002,
                beats: 20,
                text: 'Bars 251 to 256',
            },
            { name: '4/4 range from the start ending on a bar line', from: 0, beats: 16, text: 'Bars 1 to 4' },
            { name: '4/4 range shorter than a bar stays in its bar', from: 1000, beats: 2, text: 'Bars 251 to 251' },
        ])('names the visible bars: $name', ({ from, beats, text }) => {
            scrollTo(from);
            renderWithTooltip(<TimelineMinimap />);
            measureMinimap(beats);
            expect(screen.getByRole('slider')).toHaveAttribute('aria-valuetext', text);
        });

        it('names the visible bars through a 3/4 meter, ending on a bar line', () => {
            scrollTo(1000, { numerator: 3, denominator: 4 });
            renderWithTooltip(<TimelineMinimap />);
            measureMinimap();
            expect(screen.getByRole('slider')).toHaveAttribute('aria-valuetext', 'Bars 334 to 340');
        });

        it('draws the slider range up to the last clip end past the 256-beat floor, without headroom', () => {
            storeOverrides.values.set(trackStoreMock, {
                tracks: [{ clips: [{ endBeat: 400 }] }],
                selectedTrackId: null,
            });
            scrollTo(1000);
            renderWithTooltip(<TimelineMinimap />);
            const slider = screen.getByRole('slider');
            expect(slider).toHaveAttribute('aria-valuemax', '384');
            expect(slider).toHaveAttribute('aria-valuenow', '384');
        });

        it('takes the range from the scroll extent, not from a section past it', () => {
            storeOverrides.values.set(markerStoreMock, {
                markers: [],
                sections: [{ id: 'outro', name: 'Outro', startBeat: 160, endBeat: 500, color: '#778899' }],
            });
            renderWithTooltip(<TimelineMinimap />);

            expect(screen.getByRole('slider')).toHaveAttribute('aria-valuemax', '240');
        });

        it('reports a range of zero when the whole song is in view', () => {
            scrollTo(0);
            const view = storeOverrides.values.get(timelineViewStoreMock) as object;
            storeOverrides.values.set(timelineViewStoreMock, { ...view, viewportWidth: 4000 });
            renderWithTooltip(<TimelineMinimap />);
            const slider = screen.getByRole('slider');
            expect(slider).toHaveAttribute('aria-valuemax', '0');
            expect(slider).toHaveAttribute('aria-valuenow', '0');
        });
    });

    it('is keyboard-focusable so screen-reader users can reach the slider', () => {
        renderWithTooltip(<TimelineMinimap />);
        expect(screen.getByRole('slider')).toHaveAttribute('tabindex', '0');
    });

    it('should have pointer cursor', () => {
        const { container } = renderWithTooltip(<TimelineMinimap />);
        expect(container.firstChild).toHaveClass('cursor-pointer');
    });

    it('should handle pointer down for viewport dragging', () => {
        const { container } = renderWithTooltip(<TimelineMinimap />);
        const minimap = container.firstChild as HTMLElement;

        // A press inside the frame holds it, so the move that follows is what scrolls.
        vi.spyOn(minimap, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 200, 28));
        press(minimap, 10);
        expect(timelineMinimapUseCaseMocks.setTimelineMinimapScrollX).not.toHaveBeenCalled();
        dragTo(minimap, 100);
        expect(timelineMinimapUseCaseMocks.setTimelineMinimapScrollX).toHaveBeenCalledOnce();
        expect(timelineMinimapUseCaseMocks.setTimelineMinimapScrollX.mock.lastCall?.[0]).toBeCloseTo(1382.4, 6);
    });

    it('should route outside-viewport click jumps through the minimap scroll use case', () => {
        renderWithTooltip(<TimelineMinimap />);
        const slider = screen.getByRole('slider');
        vi.spyOn(slider, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 200, 28));

        press(slider, 100);

        expect(timelineMinimapUseCaseMocks.setTimelineMinimapScrollX).toHaveBeenCalledTimes(1);
        const firstScrollCall = timelineMinimapUseCaseMocks.setTimelineMinimapScrollX.mock.calls[0];
        if (!firstScrollCall) {
            throw new Error('expected setTimelineMinimapScrollX to have been called');
        }
        const [scrollX] = firstScrollCall;
        // Unmeasured timeline shows 16 beats: click at beat 100 / (200 / 256) = 128, centred to beat 120 = 1440 px.
        expect(scrollX).toBeCloseTo(1440, 6);
    });

    it('should route viewport drags through the minimap scroll use case', () => {
        renderWithTooltip(<TimelineMinimap />);
        const slider = screen.getByRole('slider');
        vi.spyOn(slider, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 200, 28));

        press(slider, 10);
        dragTo(slider, 100);

        expect(timelineMinimapUseCaseMocks.setTimelineMinimapScrollX).toHaveBeenCalledTimes(1);
        const firstScrollCall = timelineMinimapUseCaseMocks.setTimelineMinimapScrollX.mock.calls[0];
        if (!firstScrollCall) {
            throw new Error('expected setTimelineMinimapScrollX to have been called');
        }
        const [scrollX] = firstScrollCall;
        // The frame is 12.5px wide at beat 0: grabbed 10px in, dragged to 100px, its left edge is at 90px.
        expect(scrollX).toBeCloseTo(1382.4, 6);
    });

    it.each([
        { name: 'zoom', pixelsPerBeat: 24, endBeat: 0, expected: 2764.8 },
        { name: 'song length', pixelsPerBeat: 12, endBeat: 512, expected: (90 / 188) * 5952 },
    ])('reads the $name from the stores on each move of a drag', ({ pixelsPerBeat, endBeat, expected }) => {
        renderWithTooltip(<TimelineMinimap />);
        const slider = screen.getByRole('slider');
        vi.spyOn(slider, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 200, 28));
        press(slider, 10);

        timelineViewStoreMock.value = { ...timelineViewStoreMock.value, pixelsPerBeat };
        trackStoreMock.value = { tracks: [{ clips: [{ endBeat }] }], selectedTrackId: null };
        dragTo(slider, 100);

        expect(timelineMinimapUseCaseMocks.setTimelineMinimapScrollX.mock.lastCall?.[0]).toBeCloseTo(expected, 6);
    });

    it('should render with the compact height a stored 28 shows as', () => {
        const { container } = renderWithTooltip(<TimelineMinimap />);
        expect(container.firstChild).toHaveStyle({ height: '18px' });
    });

    it('points at the timeline column it scrolls', () => {
        renderWithTooltip(<TimelineMinimap controlsId="timeline-column" />);
        expect(screen.getByRole('slider')).toHaveAttribute('aria-controls', 'timeline-column');
    });

    it('shows its bright outline for keyboard focus only, drawn inside the strip', () => {
        renderWithTooltip(<TimelineMinimap />);
        const slider = screen.getByRole('slider');
        const outline = slider.querySelector('[data-testid="timeline-minimap-focus-outline"]');

        expect(slider).toHaveClass('group', 'outline-none');
        expect(outline).toHaveClass('hidden', 'group-focus-visible:block', 'ring-inset');
        expect(outline).toHaveAttribute('aria-hidden', 'true');
    });

    it.each(['altKey', 'ctrlKey', 'metaKey', 'shiftKey'] as const)('leaves a key held with %s alone', (modifier) => {
        transportStoreMock.value = { isPlaying: true };
        renderWithTooltip(<TimelineMinimap />);
        const event = new KeyboardEvent('keydown', {
            key: 'ArrowRight',
            [modifier]: true,
            bubbles: true,
            cancelable: true,
        });

        screen.getByRole('slider').dispatchEvent(event);

        expect(event.defaultPrevented).toBe(false);
        expect(timelineMinimapUseCaseMocks.setTimelineMinimapScrollX).not.toHaveBeenCalled();
        expect(timelineMinimapUseCaseMocks.setTimelineMinimapAutoScroll).not.toHaveBeenCalled();
    });

    describe('a click near an end, then a drag', () => {
        // A 400px strip over 256 beats at 12px/beat with 20 beats in view: the frame is 31.25px wide.
        const pressStrip = (scrollX: number, clientX: number) => {
            const view = { scrollX, scrollY: 0, pixelsPerBeat: 12, autoScrollEnabled: true, viewportWidth: 240 };
            storeOverrides.values.set(timelineViewStoreMock, view);
            timelineViewStoreMock.value = view;
            renderWithTooltip(<TimelineMinimap />);
            const slider = screen.getByRole('slider');
            vi.spyOn(slider, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 18));
            press(slider, clientX);
            return slider;
        };
        const lastScrollX = () => timelineMinimapUseCaseMocks.setTimelineMinimapScrollX.mock.calls.at(-1)?.[0];

        it('starts the drag from the clamped place at the start', () => {
            const slider = pressStrip(1200, 2);
            expect(lastScrollX()).toBe(0);

            dragTo(slider, 102);

            // 100px of a 400px strip is 64 beats at 12px.
            expect(lastScrollX()).toBeCloseTo(768, 6);
        });

        it('starts the drag from the clamped place at the end', () => {
            const slider = pressStrip(0, 398);
            expect(lastScrollX()).toBeCloseTo(2832, 6);

            dragTo(slider, 298);

            expect(lastScrollX()).toBeCloseTo(2064, 6);
        });
    });

    it('should handle ResizeObserver', () => {
        renderWithTooltip(<TimelineMinimap />);
        expect(observeMock).toHaveBeenCalled();
    });

    it('scrolls the viewport right on ArrowRight and left on ArrowLeft (finding #94)', () => {
        renderWithTooltip(<TimelineMinimap />);
        const slider = screen.getByRole('slider');

        // scrollX=0, pixelsPerBeat=12, step=4 beats => 48px
        fireEvent.keyDown(slider, { key: 'ArrowRight' });
        expect(timelineMinimapUseCaseMocks.setTimelineMinimapScrollX).toHaveBeenLastCalledWith(48);

        fireEvent.keyDown(slider, { key: 'ArrowLeft' });
        expect(timelineMinimapUseCaseMocks.setTimelineMinimapScrollX).toHaveBeenLastCalledWith(-48);

        fireEvent.keyDown(slider, { key: 'Home' });
        expect(timelineMinimapUseCaseMocks.setTimelineMinimapScrollX).toHaveBeenLastCalledWith(0);
    });

    describe('highlight sized by the visible timeline span, not the minimap width', () => {
        // Minimap 400 px wide over the 256-beat scroll range (1.5625 px per beat); the
        // timeline shows 240 px at 12 px/beat = 20 beats, so the highlight is 31.25 px.
        const MINIMAP_WIDTH = 400;
        const setTimelineView = (viewportWidth: number) => {
            const view = { scrollX: 0, scrollY: 0, pixelsPerBeat: 12, autoScrollEnabled: true, viewportWidth };
            storeOverrides.values.set(timelineViewStoreMock, view);
            timelineViewStoreMock.value = view;
        };
        const renderMeasured = () => {
            vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
                new DOMRect(0, 0, MINIMAP_WIDTH, 28)
            );
            renderWithTooltip(<TimelineMinimap />);
            act(() => resizeCallback?.());
            return screen.getByRole('slider');
        };

        it('names the bars of the timeline span in the readout', () => {
            setTimelineView(1600);
            // 1600 px at 12 px/beat is 133.3 beats, ending in bar 34; the 400 px minimap would say bar 9.
            expect(renderMeasured()).toHaveAttribute('aria-valuetext', 'Bars 1 to 34');
        });

        it('treats a click just inside the timeline-span highlight as a drag grab', () => {
            setTimelineView(240);
            const slider = renderMeasured();

            press(slider, 30);

            expect(timelineMinimapUseCaseMocks.setTimelineMinimapScrollX).not.toHaveBeenCalled();

            // Grabbed 30px in and dragged 100px on: 100 of the 368.75px of travel over 2832px of scroll.
            dragTo(slider, 130);
            expect(timelineMinimapUseCaseMocks.setTimelineMinimapScrollX).toHaveBeenCalledOnce();
            expect(timelineMinimapUseCaseMocks.setTimelineMinimapScrollX.mock.lastCall?.[0]).toBeCloseTo(768, 6);
        });

        it('treats a click just beyond the timeline-span highlight as a jump', () => {
            setTimelineView(240);
            const slider = renderMeasured();

            press(slider, 40);

            // Centred on beat 25.6 with a 20-beat span: (25.6 - 10) beats at 12 px/beat.
            expect(timelineMinimapUseCaseMocks.setTimelineMinimapScrollX).toHaveBeenCalledTimes(1);
            expect(timelineMinimapUseCaseMocks.setTimelineMinimapScrollX.mock.calls[0]?.[0]).toBeCloseTo(187.2, 6);
        });

        it('falls back to 16 beats for the highlight before the timeline is measured', () => {
            setTimelineView(0);
            const slider = renderMeasured();

            // 16 beats * 1.5625 = 25 px: 24 is inside, 30 is a jump.
            press(slider, 24);
            expect(timelineMinimapUseCaseMocks.setTimelineMinimapScrollX).not.toHaveBeenCalled();
            fireEvent.pointerUp(slider, { ...POINTER, buttons: 0 });
            press(slider, 30);
            expect(timelineMinimapUseCaseMocks.setTimelineMinimapScrollX).toHaveBeenCalledTimes(1);
        });
    });

    describe('paging by the visible timeline span', () => {
        const setTimelineView = (scrollX: number, viewportWidth: number) => {
            const view = { scrollX, scrollY: 0, pixelsPerBeat: 12, autoScrollEnabled: true, viewportWidth };
            storeOverrides.values.set(timelineViewStoreMock, view);
            timelineViewStoreMock.value = view;
        };

        // The minimap canvas is deliberately wider than the visible timeline so a
        // page computed from the minimap width would differ from the timeline span.
        const measureMinimapCanvas = (width: number) => {
            vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, width, 28));
            act(() => resizeCallback?.());
        };

        it('moves PageDown by the visible timeline width, not the minimap width', () => {
            measureMinimapCanvas(900);
            setTimelineView(0, 600);
            renderWithTooltip(<TimelineMinimap />);

            fireEvent.keyDown(screen.getByRole('slider'), { key: 'PageDown' });

            expect(timelineMinimapUseCaseMocks.setTimelineMinimapScrollX).toHaveBeenLastCalledWith(600);
        });

        it('moves PageUp by the visible timeline width, not the minimap width', () => {
            measureMinimapCanvas(900);
            setTimelineView(1200, 600);
            renderWithTooltip(<TimelineMinimap />);

            fireEvent.keyDown(screen.getByRole('slider'), { key: 'PageUp' });

            expect(timelineMinimapUseCaseMocks.setTimelineMinimapScrollX).toHaveBeenLastCalledWith(600);
        });

        it('uses the viewport width the store holds at key time, not the width at mount', () => {
            measureMinimapCanvas(900);
            setTimelineView(0, 600);
            renderWithTooltip(<TimelineMinimap />);
            const slider = screen.getByRole('slider');

            fireEvent.keyDown(slider, { key: 'PageDown' });
            expect(timelineMinimapUseCaseMocks.setTimelineMinimapScrollX).toHaveBeenLastCalledWith(600);

            setTimelineView(0, 1000);
            fireEvent.keyDown(slider, { key: 'PageDown' });
            expect(timelineMinimapUseCaseMocks.setTimelineMinimapScrollX).toHaveBeenLastCalledWith(1000);
        });

        it('falls back to 16 beats when the timeline viewport has not been measured', () => {
            measureMinimapCanvas(900);
            setTimelineView(0, 0);
            renderWithTooltip(<TimelineMinimap />);

            fireEvent.keyDown(screen.getByRole('slider'), { key: 'PageDown' });

            expect(timelineMinimapUseCaseMocks.setTimelineMinimapScrollX).toHaveBeenLastCalledWith(16 * 12);
        });
    });

    it.each(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home'])(
        'stops propagation and prevents default when %s is pressed so global transport shortcuts are not triggered',
        (key) => {
            renderWithTooltip(<TimelineMinimap />);
            const slider = screen.getByRole('slider');
            const windowListener = vi.fn();
            window.addEventListener('keydown', windowListener);
            try {
                const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
                const preventDefaultSpy = vi.spyOn(event, 'preventDefault');
                const stopPropagationSpy = vi.spyOn(event, 'stopPropagation');
                slider.dispatchEvent(event);

                expect(preventDefaultSpy).toHaveBeenCalled();
                expect(stopPropagationSpy).toHaveBeenCalled();
                expect(windowListener).not.toHaveBeenCalled();
                if (key === 'Home') {
                    expect(timelineMinimapUseCaseMocks.setTimelineMinimapScrollX).toHaveBeenCalledWith(0);
                }
            } finally {
                window.removeEventListener('keydown', windowListener);
            }
        }
    );

    it.each(['Tab', 'Shift', 'Control', 'Meta', 'Alt', 'Escape', 'a'])(
        'leaves %s and Follow untouched during playback',
        (key) => {
            transportStoreMock.value = { isPlaying: true };
            renderWithTooltip(<TimelineMinimap />);
            const slider = screen.getByRole('slider');
            const windowListener = vi.fn();
            window.addEventListener('keydown', windowListener);
            try {
                const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
                slider.dispatchEvent(event);

                expect(timelineMinimapUseCaseMocks.setTimelineMinimapScrollX).not.toHaveBeenCalled();
                expect(timelineMinimapUseCaseMocks.setTimelineMinimapAutoScroll).not.toHaveBeenCalled();
                expect(event.defaultPrevented).toBe(false);
                expect(windowListener).toHaveBeenCalledOnce();
            } finally {
                window.removeEventListener('keydown', windowListener);
            }
        }
    );

    it.each([true, false])('moves End to the advertised maximum while playing is %s', (isPlaying) => {
        transportStoreMock.value = { isPlaying };
        const scrolledView = { scrollX: 70, scrollY: 0, pixelsPerBeat: 7, autoScrollEnabled: true };
        storeOverrides.values.set(timelineViewStoreMock, scrolledView);
        timelineViewStoreMock.value = scrolledView;
        const longSong = { tracks: [{ clips: [{ endBeat: 300 }] }], selectedTrackId: null };
        storeOverrides.values.set(trackStoreMock, longSong);
        trackStoreMock.value = longSong;
        renderWithTooltip(<TimelineMinimap />);
        const slider = screen.getByRole('slider');
        // 300 beats with 16 in view: the start can reach beat 284.
        expect(slider).toHaveAttribute('aria-valuemax', '284');
        const windowListener = vi.fn();
        window.addEventListener('keydown', windowListener);
        try {
            const event = new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true });
            slider.dispatchEvent(event);

            expect(timelineMinimapUseCaseMocks.setTimelineMinimapScrollX).toHaveBeenCalledExactlyOnceWith(284 * 7);
            if (isPlaying) {
                expect(timelineMinimapUseCaseMocks.setTimelineMinimapAutoScroll).toHaveBeenCalledExactlyOnceWith(false);
            } else {
                expect(timelineMinimapUseCaseMocks.setTimelineMinimapAutoScroll).not.toHaveBeenCalled();
            }
            expect(event.defaultPrevented).toBe(true);
            expect(windowListener).not.toHaveBeenCalled();
        } finally {
            window.removeEventListener('keydown', windowListener);
        }
    });

    it('should route playback auto-scroll disabling through the minimap auto-scroll use case', () => {
        transportStoreMock.value = { isPlaying: true };
        renderWithTooltip(<TimelineMinimap />);
        const slider = screen.getByRole('slider');

        fireEvent.keyDown(slider, { key: 'ArrowRight' });

        expect(timelineMinimapUseCaseMocks.setTimelineMinimapAutoScroll).toHaveBeenCalledTimes(1);
        expect(timelineMinimapUseCaseMocks.setTimelineMinimapAutoScroll).toHaveBeenCalledWith(false);
    });

    it('should route pointer playback auto-scroll disabling through the minimap auto-scroll use case', () => {
        transportStoreMock.value = { isPlaying: true };
        renderWithTooltip(<TimelineMinimap />);
        const slider = screen.getByRole('slider');
        vi.spyOn(slider, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 200, 28));

        press(slider, 10);

        expect(timelineMinimapUseCaseMocks.setTimelineMinimapAutoScroll).toHaveBeenCalledTimes(1);
        expect(timelineMinimapUseCaseMocks.setTimelineMinimapAutoScroll).toHaveBeenCalledWith(false);
    });

    it('detaches global drag listeners when unmounted mid-drag (no leak)', () => {
        const { unmount } = renderWithTooltip(<TimelineMinimap />);
        const slider = screen.getByRole('slider');
        vi.spyOn(slider, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 200, 28));
        press(slider, 10);
        dragTo(slider, 60);
        expect(timelineMinimapUseCaseMocks.setTimelineMinimapScrollX).toHaveBeenCalledOnce();
        timelineMinimapUseCaseMocks.setTimelineMinimapScrollX.mockClear();
        const removed = vi.spyOn(window, 'removeEventListener');

        unmount();

        // The drag was live until the strip left, so a later move must not scroll, wherever it is heard.
        dragTo(slider, 100);
        fireEvent.pointerMove(document, { ...POINTER, clientX: 100 });
        fireEvent.pointerMove(window, { ...POINTER, clientX: 100 });
        expect(timelineMinimapUseCaseMocks.setTimelineMinimapScrollX).not.toHaveBeenCalled();
        // And the Escape and blur that would end it are taken off the window.
        expect(removed.mock.calls.map(([type]) => type)).toEqual(expect.arrayContaining(['keydown', 'blur']));
    });

    describe('a pointer on the strip', () => {
        const scrollX = () => timelineMinimapUseCaseMocks.setTimelineMinimapScrollX;
        const release = (target: Element) => fireEvent.pointerUp(target, { ...POINTER, buttons: 0 });
        const escape = () => new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
        /** A 200px strip over the default song: the frame is 12.5px wide at beat 0. */
        const renderStrip = () => {
            const view = renderWithTooltip(<TimelineMinimap />);
            const slider = screen.getByRole('slider');
            vi.spyOn(slider, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 200, 28));
            return { slider, unmount: view.unmount };
        };

        it('jumps to a press outside the frame and holds it from there', () => {
            const { slider } = renderStrip();

            press(slider, 100);
            expect(scrollX().mock.lastCall?.[0]).toBeCloseTo(1440, 6);
            dragTo(slider, 110);

            // Ten pixels on from where it landed, of 187.5px of travel over 2880px of scroll.
            expect(scrollX().mock.lastCall?.[0]).toBeCloseTo(((93.75 + 10) / 187.5) * 2880, 6);
        });

        it('switches Follow off when pressed during playback', () => {
            transportStoreMock.value = { isPlaying: true };
            const { slider } = renderStrip();

            press(slider, 10);

            expect(timelineMinimapUseCaseMocks.setTimelineMinimapAutoScroll).toHaveBeenCalledExactlyOnceWith(false);
        });

        it('keeps the browser from panning, so a finger or pen drags it too', () => {
            expect(renderStrip().slider).toHaveClass('touch-none');
        });

        it('captures the pointer, so the release reaches the strip from anywhere', () => {
            const { slider } = renderStrip();
            const capture = vi.fn();
            slider.setPointerCapture = capture;

            press(slider, 10, { pointerId: 7 });

            expect(capture).toHaveBeenCalledExactlyOnceWith(7);
        });

        it.each([
            { name: 'the button is released', end: (slider: Element) => release(slider) },
            { name: 'the pointer is cancelled', end: (slider: Element) => fireEvent.pointerCancel(slider, POINTER) },
            { name: 'the capture is lost', end: (slider: Element) => fireEvent.lostPointerCapture(slider, POINTER) },
            { name: 'the window loses focus', end: () => fireEvent.blur(window) },
            { name: 'Escape is pressed', end: () => window.dispatchEvent(escape()) },
            {
                name: 'the page is hidden',
                end: () => {
                    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
                    fireEvent(document, new Event('visibilitychange'));
                },
            },
            {
                name: 'another surface cancels timeline gestures',
                end: () => {
                    for (const cancel of [...timelineGestureCancelerRef.current]) {
                        cancel();
                    }
                },
            },
        ])('ends its drag when $name, and leaves the view where it is', ({ end }) => {
            const { slider } = renderStrip();
            press(slider, 10);
            dragTo(slider, 60);
            expect(scrollX()).toHaveBeenCalledOnce();

            act(() => {
                end(slider);
            });
            dragTo(slider, 100);

            expect(scrollX()).toHaveBeenCalledOnce();
        });

        it('claims the Escape that ends a drag, so that it closes nothing besides', () => {
            const { slider } = renderStrip();
            const behind = vi.fn();
            window.addEventListener('keydown', behind);
            try {
                press(slider, 10);
                const event = escape();
                act(() => {
                    window.dispatchEvent(event);
                });

                expect(event.defaultPrevented).toBe(true);
                expect(behind).not.toHaveBeenCalled();
            } finally {
                window.removeEventListener('keydown', behind);
            }
        });

        it('lets go of the window when it unmounts mid-drag', () => {
            const cancelers = timelineGestureCancelerRef.current.size;
            const { slider, unmount } = renderStrip();
            press(slider, 10);
            expect(timelineGestureCancelerRef.current.size).toBe(cancelers + 1);
            const removed = vi.spyOn(window, 'removeEventListener');

            unmount();

            expect(removed.mock.calls.map(([type]) => type)).toEqual(expect.arrayContaining(['keydown', 'blur']));
            expect(timelineGestureCancelerRef.current.size).toBe(cancelers);
        });

        it('ends on a move that reports the primary button gone', () => {
            const { slider } = renderStrip();
            press(slider, 10);

            dragTo(slider, 60, { buttons: 2 });
            dragTo(slider, 100);

            expect(scrollX()).not.toHaveBeenCalled();
        });

        it('holds on when the canvas inside gives up the capture a finger gave it', () => {
            const { slider } = renderStrip();
            const canvas = slider.querySelector('canvas');
            if (!canvas) {
                throw new Error('expected the strip to hold a canvas');
            }
            press(slider, 10);

            fireEvent.lostPointerCapture(canvas, POINTER);
            dragTo(slider, 100);

            expect(scrollX()).toHaveBeenCalledOnce();
        });

        it.each([
            { name: 'a secondary button', init: { button: 2, buttons: 2 } },
            { name: 'a second contact', init: { pointerId: 2, isPrimary: false } },
        ])('starts nothing on $name', ({ init }) => {
            const { slider } = renderStrip();

            press(slider, 100, init);
            dragTo(slider, 150, init);

            expect(scrollX()).not.toHaveBeenCalled();
        });

        it('ignores a second pointer while one is dragging', () => {
            const { slider } = renderStrip();
            press(slider, 10);

            press(slider, 150, { pointerId: 2 });
            dragTo(slider, 150, { pointerId: 2 });
            fireEvent.pointerUp(slider, { ...POINTER, pointerId: 2 });
            expect(scrollX()).not.toHaveBeenCalled();
            dragTo(slider, 100);

            expect(scrollX()).toHaveBeenCalledOnce();
        });
    });
});
