import { act, render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';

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
    value: { tracks: [], selectedTrackId: null },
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

const renderWithTooltip = (ui: React.ReactElement) => {
    return render(<TooltipProvider>{ui}</TooltipProvider>);
};

describe('TimelineMinimap', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        transportStoreMock.value = { isPlaying: false };
        timelineViewStoreMock.value = { scrollX: 0, scrollY: 0, pixelsPerBeat: 12, autoScrollEnabled: true };
        storeOverrides.values.clear();
        global.ResizeObserver = MockResizeObserver;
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
        expect(slider).toHaveAttribute('aria-valuemax', '256');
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
            expect(max).toBe(256);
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
            expect(slider).toHaveAttribute('aria-valuemax', '400');
            expect(slider).toHaveAttribute('aria-valuenow', '400');
        });

        it('takes the range from the scroll extent, not from a section past it', () => {
            storeOverrides.values.set(markerStoreMock, {
                markers: [],
                sections: [{ id: 'outro', name: 'Outro', startBeat: 160, endBeat: 500, color: '#778899' }],
            });
            renderWithTooltip(<TimelineMinimap />);

            expect(screen.getByRole('slider')).toHaveAttribute('aria-valuemax', '256');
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

    it('should handle mouse down for viewport dragging', () => {
        const { container } = renderWithTooltip(<TimelineMinimap />);
        const minimap = container.firstChild as HTMLElement;
        fireEvent.mouseDown(minimap, { button: 0, clientX: 50 });
        expect(minimap).toBeInTheDocument();
    });

    it('should route outside-viewport click jumps through the minimap scroll use case', () => {
        renderWithTooltip(<TimelineMinimap />);
        const slider = screen.getByRole('slider');
        vi.spyOn(slider, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 200, 28));

        fireEvent.mouseDown(slider, { button: 0, clientX: 100 });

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

        fireEvent.mouseDown(slider, { button: 0, clientX: 10 });
        fireEvent.mouseMove(document, { clientX: 100 });

        expect(timelineMinimapUseCaseMocks.setTimelineMinimapScrollX).toHaveBeenCalledTimes(1);
        const firstScrollCall = timelineMinimapUseCaseMocks.setTimelineMinimapScrollX.mock.calls[0];
        if (!firstScrollCall) {
            throw new Error('expected setTimelineMinimapScrollX to have been called');
        }
        const [scrollX] = firstScrollCall;
        // The frame is 12.5px wide at beat 0: grabbed 10px in, dragged to 100px, its left edge is at 90px.
        expect(scrollX).toBeCloseTo(1382.4, 6);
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
        const press = (scrollX: number, clientX: number) => {
            const view = { scrollX, scrollY: 0, pixelsPerBeat: 12, autoScrollEnabled: true, viewportWidth: 240 };
            storeOverrides.values.set(timelineViewStoreMock, view);
            renderWithTooltip(<TimelineMinimap />);
            const slider = screen.getByRole('slider');
            vi.spyOn(slider, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 18));
            fireEvent.mouseDown(slider, { button: 0, clientX });
        };
        const lastScrollX = () => timelineMinimapUseCaseMocks.setTimelineMinimapScrollX.mock.calls.at(-1)?.[0];

        it('starts the drag from the clamped place at the start', () => {
            press(1200, 2);
            expect(lastScrollX()).toBe(0);

            fireEvent.mouseMove(document, { clientX: 102 });

            // 100px of a 400px strip is 64 beats at 12px.
            expect(lastScrollX()).toBeCloseTo(768, 6);
        });

        it('starts the drag from the clamped place at the end', () => {
            press(0, 398);
            expect(lastScrollX()).toBeCloseTo(2832, 6);

            fireEvent.mouseMove(document, { clientX: 298 });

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

            fireEvent.mouseDown(slider, { button: 0, clientX: 30 });

            expect(timelineMinimapUseCaseMocks.setTimelineMinimapScrollX).not.toHaveBeenCalled();
        });

        it('treats a click just beyond the timeline-span highlight as a jump', () => {
            setTimelineView(240);
            const slider = renderMeasured();

            fireEvent.mouseDown(slider, { button: 0, clientX: 40 });

            // Centred on beat 25.6 with a 20-beat span: (25.6 - 10) beats at 12 px/beat.
            expect(timelineMinimapUseCaseMocks.setTimelineMinimapScrollX).toHaveBeenCalledTimes(1);
            expect(timelineMinimapUseCaseMocks.setTimelineMinimapScrollX.mock.calls[0]?.[0]).toBeCloseTo(187.2, 6);
        });

        it('falls back to 16 beats for the highlight before the timeline is measured', () => {
            setTimelineView(0);
            const slider = renderMeasured();

            // 16 beats * 1.5625 = 25 px: 24 is inside, 30 is a jump.
            fireEvent.mouseDown(slider, { button: 0, clientX: 24 });
            expect(timelineMinimapUseCaseMocks.setTimelineMinimapScrollX).not.toHaveBeenCalled();
            fireEvent.mouseUp(document);
            fireEvent.mouseDown(slider, { button: 0, clientX: 30 });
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
        storeOverrides.values.set(trackStoreMock, {
            tracks: [{ clips: [{ endBeat: 300 }] }],
            selectedTrackId: null,
        });
        renderWithTooltip(<TimelineMinimap />);
        const slider = screen.getByRole('slider');
        expect(slider).toHaveAttribute('aria-valuemax', '300');
        const windowListener = vi.fn();
        window.addEventListener('keydown', windowListener);
        try {
            const event = new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true });
            slider.dispatchEvent(event);

            expect(timelineMinimapUseCaseMocks.setTimelineMinimapScrollX).toHaveBeenCalledExactlyOnceWith(300 * 7);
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

    it('should route mouse playback auto-scroll disabling through the minimap auto-scroll use case', () => {
        transportStoreMock.value = { isPlaying: true };
        renderWithTooltip(<TimelineMinimap />);
        const slider = screen.getByRole('slider');
        vi.spyOn(slider, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 200, 28));

        fireEvent.mouseDown(slider, { button: 0, clientX: 10 });

        expect(timelineMinimapUseCaseMocks.setTimelineMinimapAutoScroll).toHaveBeenCalledTimes(1);
        expect(timelineMinimapUseCaseMocks.setTimelineMinimapAutoScroll).toHaveBeenCalledWith(false);
    });

    it('detaches global drag listeners when unmounted mid-drag (no leak)', () => {
        const { container, unmount } = renderWithTooltip(<TimelineMinimap />);
        const minimap = container.querySelector('[role="slider"]') as HTMLElement;

        const removeSpy = vi.spyOn(document, 'removeEventListener');
        // Begin a drag — this attaches document-level mousemove/mouseup listeners.
        fireEvent.mouseDown(minimap, { button: 0, clientX: 50 });

        // Unmount before mouseup fires.
        unmount();

        const removedEvents = removeSpy.mock.calls.map((call) => call[0]);
        expect(removedEvents).toContain('mousemove');
        expect(removedEvents).toContain('mouseup');
        removeSpy.mockRestore();
    });
});
