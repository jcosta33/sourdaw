import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { playheadPositionRef } from '#/modules/Transport/stores';
import { disableLooping, seekPlayhead, setLoopRegion } from '#/modules/Transport/useCases';
import { animationScheduler } from '#/utils/DOM/AnimationScheduler';
import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';
import { UNSTYLED_TOKEN_COLOR } from '#/utils/UI/unstyledTokenColor';

import { MARKER_COLOR_PRESETS } from '../../../models/ColorPalette';
import { markerStore } from '../../../stores/markerStore';
import { cancelActiveTimelineGesture } from '../../../useCases/timelineInteractions/cancelActiveTimelineGesture';
import { isStrongBarLine } from '../../renderers/timelineGrid';
import { BeatRulerBar } from '../BeatRulerBar';

const RULER_TOKENS = [
    '--color-timeline-header-slot',
    '--color-timeline-ruler-bar',
    '--color-text-tertiary',
    '--color-text-secondary',
    '--color-timeline-loop',
    '--color-timeline-loop-off',
];

// Controllable store snapshots so individual tests can seed transport/view state.
const snapshots = vi.hoisted(() => ({
    view: { scrollX: 0, scrollY: 0, pixelsPerBeat: 12, autoScrollEnabled: true },
    transport: {
        isPlaying: false,
        isLooping: false,
        loopStart: 0,
        loopEnd: 0,
        timeSignatureNumerator: 4,
        timeSignatureDenominator: 4,
        playheadPosition: 0,
    },
}));

// Mock external dependencies
vi.mock('#/infra/store/useStore', () => ({
    useStore: vi.fn((_store: unknown, _defaultValue: unknown) => {
        // Distinguish transport vs view by the transport-shaped keys.
        const probe = _store as { value?: unknown };
        const snap = probe.value;
        return snap ?? null;
    }),
}));

vi.mock('../../../stores/timelineViewStore', () => ({
    timelineViewStore: {
        get value() {
            return snapshots.view;
        },
    },
}));

vi.mock('#/modules/Transport/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/stores')>()),
    transportStore: {
        get value() {
            return snapshots.transport;
        },
    },
    playheadPositionRef: { current: 0 },
}));

vi.mock('#/utils/DOM/AnimationScheduler', () => ({
    animationScheduler: {
        register: vi.fn(),
        unregister: vi.fn(),
    },
}));

vi.mock('#/modules/Transport/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/useCases')>()),
    seekPlayhead: vi.fn(),
    setLoopRegion: vi.fn(),
    disableLooping: vi.fn(),
}));

vi.mock('../TimelineChromeSurface', () => ({
    TimelineChromeSurface: ({ children, ...props }: import('react').ComponentProps<'div'>) => (
        <div {...props}>{children}</div>
    ),
}));

describe('BeatRulerBar', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        snapshots.view = { scrollX: 0, scrollY: 0, pixelsPerBeat: 12, autoScrollEnabled: true };
        snapshots.transport = {
            isPlaying: false,
            isLooping: false,
            loopStart: 0,
            loopEnd: 0,
            timeSignatureNumerator: 4,
            timeSignatureDenominator: 4,
            playheadPosition: 0,
        };
    });

    it('should render without crashing', () => {
        const { container } = render(<BeatRulerBar />);
        expect(container.firstChild).toBeTruthy();
    });

    it('should render canvas element', () => {
        const { container } = render(<BeatRulerBar />);
        const canvas = container.querySelector('canvas');
        expect(canvas).toBeInTheDocument();
    });

    it('exposes the accurate gesture tooltip', () => {
        const { container } = render(<BeatRulerBar />);
        expect(container.firstChild).toHaveAttribute(
            'title',
            'Click to seek · Drag to scrub · Shift+drag to set loop region · Double-click to disable loop'
        );
    });

    it('should call seekPlayhead on mouse down', () => {
        const { container } = render(<BeatRulerBar />);
        const surface = container.firstChild as HTMLElement;
        surface.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1000, height: 22 }) as DOMRect;
        fireEvent.mouseDown(surface, { button: 0, clientX: 100 });
        expect(seekPlayhead).toHaveBeenCalled();
    });

    it('should handle double click to disable looping', () => {
        const { container } = render(<BeatRulerBar />);
        const surface = container.firstChild as HTMLElement;
        fireEvent.doubleClick(surface);
        expect(disableLooping).toHaveBeenCalled();
    });

    it('scrubs the playhead during a normal drag (no loop region set)', () => {
        const { container } = render(<BeatRulerBar />);
        const surface = container.firstChild as HTMLElement;
        surface.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1000, height: 22 }) as DOMRect;
        fireEvent.mouseDown(surface, { button: 0, clientX: 100 });
        fireEvent.mouseMove(surface, { clientX: 200, buttons: 1 });
        // Scrub seeks to the cursor beat (200px / 12ppb ≈ 16.67 → max(0, 16.67)).
        expect(seekPlayhead).toHaveBeenLastCalledWith(expect.any(Number));
        // mouseUp ends the scrub without committing a loop region.
        fireEvent.mouseUp(surface);
        expect(setLoopRegion).not.toHaveBeenCalled();
    });

    it('establishes and commits a loop region on shift+drag', () => {
        const { container } = render(<BeatRulerBar />);
        const surface = container.firstChild as HTMLElement;
        surface.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1000, height: 22 }) as DOMRect;
        // Shift+drag from beat ~8.3 (100px) to beat ~25 (300px) → >= 0.25 beats.
        fireEvent.mouseDown(surface, { button: 0, clientX: 100, shiftKey: true });
        fireEvent.mouseMove(surface, { clientX: 300, buttons: 1 });
        fireEvent.mouseUp(surface);
        // Beats 8.3 and 25 at 12px, widened to whole beats.
        expect(setLoopRegion).toHaveBeenCalledExactlyOnceWith(8, 25);
    });

    it('does not establish a loop region for a sub-threshold shift+drag', () => {
        const { container } = render(<BeatRulerBar />);
        const surface = container.firstChild as HTMLElement;
        surface.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1000, height: 22 }) as DOMRect;
        // Shift+drag only 1px → below the 0.25-beat threshold; no loop committed.
        fireEvent.mouseDown(surface, { button: 0, clientX: 100, shiftKey: true });
        fireEvent.mouseMove(surface, { clientX: 101, buttons: 1 });
        fireEvent.mouseUp(surface);
        expect(setLoopRegion).not.toHaveBeenCalled();
    });

    it('ignores mouse move with no button held and no active drag', () => {
        const { container } = render(<BeatRulerBar />);
        const surface = container.firstChild as HTMLElement;
        surface.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1000, height: 22 }) as DOMRect;
        // buttons !== 1 → early-return path (clears any stale drag refs).
        vi.mocked(seekPlayhead).mockClear();
        fireEvent.mouseMove(surface, { clientX: 150, buttons: 0 });
        expect(seekPlayhead).not.toHaveBeenCalled();
    });

    it.each([
        { name: 'left and middle buttons held', buttons: 5 },
        { name: 'left and right buttons held', buttons: 3 },
        { name: 'no button held', buttons: 0 },
    ])('clears and repaints a shift+drag loop preview on mouse move with $name', ({ buttons }) => {
        const context = document.createElement('canvas').getContext('2d')!;
        const fills: number[][] = [];
        const fillSpy = vi.spyOn(context, 'fillRect').mockImplementation((...rectangle) => {
            fills.push(rectangle);
        });
        try {
            const { container } = render(<BeatRulerBar />);
            const surface = container.firstChild as HTMLElement;
            surface.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1000, height: 22 }) as DOMRect;

            fireEvent.mouseDown(surface, { button: 0, clientX: 100, shiftKey: true });
            fireEvent.mouseMove(surface, { clientX: 300, buttons: 1 });
            expect(fills.some((rectangle) => rectangle[3] === 2)).toBe(true);

            fills.length = 0;
            fireEvent.mouseMove(surface, { clientX: 320, buttons });
            expect(fills.length).toBeGreaterThan(0);
            expect(fills.some((rectangle) => rectangle[3] === 2)).toBe(false);

            fireEvent.mouseUp(surface, { button: 0, clientX: 320 });
            expect(setLoopRegion).not.toHaveBeenCalled();
        } finally {
            fillSpy.mockRestore();
        }
    });

    it('restores the prior inactive loop line when a shift+drag preview is abandoned', () => {
        snapshots.transport = { ...snapshots.transport, isLooping: false, loopStart: 4, loopEnd: 8 };
        const root = document.documentElement;
        for (const token of RULER_TOKENS) {
            root.style.setProperty(token, '#000001');
        }
        root.style.setProperty('--color-timeline-loop', '#abcdef');
        root.style.setProperty('--color-timeline-loop-off', '#fedcba');
        resetResolvedTokenCache();
        const context = document.createElement('canvas').getContext('2d')!;
        const loopFills: { rectangle: number[]; style: unknown }[] = [];
        const fillSpy = vi.spyOn(context, 'fillRect').mockImplementation((...rectangle) => {
            if (rectangle[3] === 2) {
                loopFills.push({ rectangle, style: context.fillStyle });
            }
        });
        try {
            const { container } = render(<BeatRulerBar />);
            const surface = container.firstChild as HTMLElement;
            surface.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1000, height: 22 }) as DOMRect;

            fireEvent.mouseDown(surface, { button: 0, clientX: 100, shiftKey: true });
            fireEvent.mouseMove(surface, { clientX: 300, buttons: 1 });
            expect(loopFills.at(-1)).toEqual({ rectangle: [96, 3, 204, 2], style: '#abcdef' });

            loopFills.length = 0;
            fireEvent.mouseMove(surface, { clientX: 320, buttons: 5 });
            expect(loopFills).toEqual([{ rectangle: [48, 3, 48, 2], style: '#fedcba' }]);

            fireEvent.mouseUp(surface, { button: 0, clientX: 320 });
            expect(setLoopRegion).not.toHaveBeenCalled();
        } finally {
            fillSpy.mockRestore();
            for (const token of RULER_TOKENS) {
                root.style.removeProperty(token);
            }
            resetResolvedTokenCache();
        }
    });

    it.each([
        { name: 'middle', button: 1 },
        { name: 'right', button: 2 },
    ])('keeps a loop drag open over a release of the $name button', ({ button }) => {
        const { container } = render(<BeatRulerBar />);
        const surface = container.firstChild as HTMLElement;
        surface.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1000, height: 22 }) as DOMRect;
        fireEvent.mouseDown(surface, { button: 0, clientX: 100, shiftKey: true });
        fireEvent.mouseMove(surface, { clientX: 300, buttons: 1 });

        fireEvent.mouseUp(surface, { button });
        expect(setLoopRegion).not.toHaveBeenCalled();

        fireEvent.mouseUp(surface, { button: 0 });
        expect(setLoopRegion).toHaveBeenCalledExactlyOnceWith(8, 25);
    });

    it.each([
        { name: 'middle', button: 1 },
        { name: 'right', button: 2 },
    ])('keeps scrubbing over a release of the $name button', ({ button }) => {
        const { container } = render(<BeatRulerBar />);
        const surface = container.firstChild as HTMLElement;
        surface.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1000, height: 22 }) as DOMRect;
        fireEvent.mouseDown(surface, { button: 0, clientX: 100 });

        fireEvent.mouseUp(surface, { button });
        vi.mocked(seekPlayhead).mockClear();
        fireEvent.mouseMove(surface, { clientX: 240, buttons: 1 });

        expect(seekPlayhead).toHaveBeenCalledExactlyOnceWith(20);
    });

    it('ignores a non-primary-button mouse down', () => {
        const { container } = render(<BeatRulerBar />);
        const surface = container.firstChild as HTMLElement;
        fireEvent.mouseDown(surface, { button: 2, clientX: 100 });
        expect(seekPlayhead).not.toHaveBeenCalled();
    });

    it('does not scrub when a mouse-move arrives with buttons held but no scrub/loop drag started', () => {
        const { container } = render(<BeatRulerBar />);
        const surface = container.firstChild as HTMLElement;
        surface.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1000, height: 22 }) as DOMRect;
        vi.mocked(seekPlayhead).mockClear();
        // buttons=1 but neither scrub nor loop drag is active → no-op.
        fireEvent.mouseMove(surface, { clientX: 150, buttons: 1 });
        expect(seekPlayhead).not.toHaveBeenCalled();
    });

    it('drops a shift+drag loop preview when the canceller Escape calls runs', () => {
        const { container } = render(<BeatRulerBar />);
        const surface = container.firstChild as HTMLElement;
        surface.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1000, height: 22 }) as DOMRect;
        fireEvent.mouseDown(surface, { button: 0, clientX: 100, shiftKey: true });
        fireEvent.mouseMove(surface, { clientX: 300, buttons: 1 });

        // The loop drag is registered as an active timeline gesture; Escape
        // (via the shared canceler) discards the preview.
        expect(cancelActiveTimelineGesture()).toBe(true);

        // A later mouse-up commits nothing, and the pre-existing loop state is
        // untouched — the drag only ever previewed.
        fireEvent.mouseUp(surface, { clientX: 300 });
        expect(setLoopRegion).not.toHaveBeenCalled();
        expect(snapshots.transport.isLooping).toBe(false);
    });

    it('window blur cancels a shift+drag loop-region preview without committing it', () => {
        const { container } = render(<BeatRulerBar />);
        const surface = container.firstChild as HTMLElement;
        surface.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1000, height: 22 }) as DOMRect;
        fireEvent.mouseDown(surface, { button: 0, clientX: 100, shiftKey: true });
        fireEvent.mouseMove(surface, { clientX: 300, buttons: 1 });

        act(() => {
            window.dispatchEvent(new Event('blur'));
        });

        fireEvent.mouseUp(surface, { clientX: 300 });
        expect(setLoopRegion).not.toHaveBeenCalled();
    });

    describe('a context menu the device sends for a held pen or finger', () => {
        beforeEach(() => {
            vi.useFakeTimers();
        });

        afterEach(() => {
            vi.useRealTimers();
        });

        const renderRuler = (): HTMLElement => {
            const { container } = render(<BeatRulerBar />);
            const surface = container.firstChild as HTMLElement;
            surface.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1000, height: 22 }) as DOMRect;
            return surface;
        };
        const press = (surface: HTMLElement, pointerType: string, shiftKey = false): void => {
            fireEvent.pointerDown(surface, { pointerType, pointerId: 1, clientX: 120, clientY: 10 });
            fireEvent.mouseDown(surface, { button: 0, clientX: 120, shiftKey });
        };
        const lift = (surface: HTMLElement, clientX: number): void => {
            fireEvent.pointerUp(window, { pointerId: 1 });
            fireEvent.mouseUp(surface, { clientX });
        };

        it.each([
            { keys: 'with Shift', shiftKey: true },
            { keys: 'without Shift', shiftKey: false },
        ])('opens the menu and never seeks or loops $keys', ({ shiftKey }) => {
            const surface = renderRuler();

            press(surface, 'pen', shiftKey);
            act(() => {
                vi.advanceTimersByTime(200);
            });
            fireEvent.contextMenu(surface, { clientX: 120, clientY: 10 });
            fireEvent.pointerMove(window, { pointerId: 1, clientX: 240, clientY: 10 });
            fireEvent.mouseMove(surface, { clientX: 240, buttons: 1, shiftKey });
            lift(surface, 240);

            expect(screen.getByRole('menu')).toBeInTheDocument();
            expect(seekPlayhead).not.toHaveBeenCalled();
            expect(setLoopRegion).not.toHaveBeenCalled();
        });

        it('drops a held seek that no scrub or loop drag is left beside', () => {
            const surface = renderRuler();

            press(surface, 'pen');
            // A move with no button held ends the scrub but not the seek waiting on the press.
            fireEvent.mouseMove(surface, { clientX: 120, buttons: 0 });
            // Nothing is being dragged, so Escape is left for whoever else wants it.
            expect(cancelActiveTimelineGesture()).toBe(false);
            lift(surface, 120);

            expect(seekPlayhead).not.toHaveBeenCalled();
        });

        it.each(['pen', 'touch'])('still seeks once for a short %s tap', (pointerType) => {
            const surface = renderRuler();

            press(surface, pointerType);
            act(() => {
                vi.advanceTimersByTime(100);
            });
            lift(surface, 120);

            expect(seekPlayhead).toHaveBeenCalledExactlyOnceWith(10);
            expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        });

        it('opens the menu for a mouse right-click without seeking', () => {
            const surface = renderRuler();

            fireEvent.pointerDown(surface, { pointerType: 'mouse', pointerId: 1, clientX: 120, clientY: 10 });
            fireEvent.mouseDown(surface, { button: 2, clientX: 120 });
            fireEvent.contextMenu(surface, { clientX: 120, clientY: 10 });
            fireEvent.mouseUp(surface, { button: 2, clientX: 120 });

            expect(screen.getByRole('menu')).toBeInTheDocument();
            expect(seekPlayhead).not.toHaveBeenCalled();
        });
    });

    it('seeks nothing once the pointer of a waiting press is cancelled', () => {
        const { container } = render(<BeatRulerBar />);
        const surface = container.firstChild as HTMLElement;
        surface.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1000, height: 22 }) as DOMRect;

        fireEvent.pointerDown(surface, { pointerType: 'pen', pointerId: 1, clientX: 120, clientY: 10 });
        fireEvent.mouseDown(surface, { button: 0, clientX: 120 });
        fireEvent.pointerCancel(surface, { pointerType: 'pen', pointerId: 1 });
        fireEvent.mouseLeave(surface);

        expect(seekPlayhead).not.toHaveBeenCalled();
    });

    describe('the playhead a ruler with no lanes over it is asked to draw', () => {
        const PLAYHEAD = '#ff0000';
        let lines: number[][] = [];
        let fillSpy: ReturnType<typeof vi.spyOn>;
        let widthSpy: ReturnType<typeof vi.spyOn>;

        beforeEach(() => {
            document.documentElement.style.setProperty('--color-playhead', PLAYHEAD);
            resetResolvedTokenCache();
            const context = document.createElement('canvas').getContext('2d')!;
            lines = [];
            fillSpy = vi.spyOn(context, 'fillRect').mockImplementation((...rectangle) => {
                if (context.fillStyle === PLAYHEAD) {
                    lines.push(rectangle);
                }
            });
            widthSpy = vi.spyOn(HTMLCanvasElement.prototype, 'offsetWidth', 'get').mockReturnValue(400);
        });

        afterEach(() => {
            fillSpy.mockRestore();
            widthSpy.mockRestore();
            playheadPositionRef.current = 0;
            document.documentElement.style.removeProperty('--color-playhead');
            resetResolvedTokenCache();
        });

        it('stands where the transport is parked and follows a seek while stopped', () => {
            playheadPositionRef.current = 4;
            const { rerender } = render(<BeatRulerBar showsPlayhead />);
            expect(lines.at(-1)).toEqual([48, 0, 1, 22]);

            playheadPositionRef.current = 8;
            snapshots.transport = { ...snapshots.transport, playheadPosition: 8 };
            rerender(<BeatRulerBar showsPlayhead />);

            expect(lines.at(-1)).toEqual([96, 0, 1, 22]);
            expect(animationScheduler.register).not.toHaveBeenCalled();
        });

        it('moves on each frame while playing', () => {
            snapshots.transport.isPlaying = true;
            const { unmount } = render(<BeatRulerBar showsPlayhead />);
            const [id, frame] = vi.mocked(animationScheduler.register).mock.calls.at(-1)!;

            playheadPositionRef.current = 10;
            frame(0, 0);

            expect(lines.at(-1)).toEqual([120, 0, 1, 22]);
            expect(animationScheduler.unregister).not.toHaveBeenCalledWith(id);

            unmount();

            expect(animationScheduler.unregister).toHaveBeenLastCalledWith(id);
        });

        it('is left to the lanes by a ruler not asked for it', () => {
            playheadPositionRef.current = 4;

            render(<BeatRulerBar />);

            expect(lines).toEqual([]);
        });
    });

    it('rules bar lines on whole device pixels, as the grid does, and leaves numbers and loop where they stand', () => {
        snapshots.view = { ...snapshots.view, scrollX: 10.4 };
        snapshots.transport = { ...snapshots.transport, isLooping: true, loopStart: 4, loopEnd: 8 };

        const { fills, labels } = paintRuler(200);

        // Every second bar is numbered at this zoom, so the lines stand at -10.4 and 85.6 unrounded.
        expect(rectanglesIn('#bbbbbb', fills).slice(0, 2)).toEqual(['-10,0,1,22', '86,0,1,22']);
        expect(labels[0]!.x).toBeCloseTo(-5.4);
        expect(fills.find(({ style }) => style === '#abcdef')!.rectangle[0]).toBeCloseTo(37.6);
    });

    it('runs no redraw loop while playing, since it draws no playhead', () => {
        snapshots.transport.isPlaying = true;

        render(<BeatRulerBar />);

        expect(animationScheduler.register).not.toHaveBeenCalled();
    });

    /** Paints a ruler `width` px wide with known slot and loop colours and returns what was drawn. */
    function paintRuler(width = 200) {
        const root = document.documentElement;
        for (const token of RULER_TOKENS) {
            root.style.setProperty(token, '#000001');
        }
        root.style.setProperty('--color-timeline-header-slot', '#010203');
        root.style.setProperty('--color-timeline-ruler-bar', '#bbbbbb');
        root.style.setProperty('--color-timeline-loop', '#abcdef');
        root.style.setProperty('--color-timeline-loop-off', '#fedcba');
        resetResolvedTokenCache();
        const context = document.createElement('canvas').getContext('2d')!;
        const fills: { rectangle: number[]; style: unknown }[] = [];
        const labels: { text: string; x: number }[] = [];
        const fillSpy = vi.spyOn(context, 'fillRect').mockImplementation((...rectangle) => {
            // The ground covers the whole ruler, so it opens each paint; only the last paint stays on screen.
            const [x, y, fillWidth, height] = rectangle;
            if (x === 0 && y === 0 && fillWidth === width && height === 22) {
                fills.length = 0;
                labels.length = 0;
            }
            fills.push({ rectangle, style: context.fillStyle });
        });
        const textSpy = vi.spyOn(context, 'fillText').mockImplementation((text, x) => {
            labels.push({ text, x });
        });
        const widthSpy = vi.spyOn(HTMLCanvasElement.prototype, 'offsetWidth', 'get').mockReturnValue(width);
        try {
            render(<BeatRulerBar />);
            return { fills, labels };
        } finally {
            fillSpy.mockRestore();
            textSpy.mockRestore();
            widthSpy.mockRestore();
            for (const token of RULER_TOKENS) {
                root.style.removeProperty(token);
            }
            resetResolvedTokenCache();
        }
    }

    const rectanglesIn = (colour: string, fills: { rectangle: number[]; style: unknown }[]): string[] => [
        ...new Set(fills.filter(({ style }) => style === colour).map(({ rectangle }) => rectangle.join(','))),
    ];

    describe('a ruler taller than usual', () => {
        it('takes the height and repaints a backing store of the new size when it changes', () => {
            const widthSpy = vi.spyOn(HTMLCanvasElement.prototype, 'offsetWidth', 'get').mockReturnValue(200);
            const { container, rerender } = render(<BeatRulerBar height={32} />);
            const surface = container.firstChild as HTMLElement;
            const canvas = container.querySelector('canvas')!;
            expect(surface).toHaveStyle({ height: '32px' });
            expect(canvas).toHaveStyle({ height: '32px' });
            expect(canvas.height).toBe(32 * window.devicePixelRatio);

            const fillSpy = vi.spyOn(canvas.getContext('2d')!, 'fillRect');
            rerender(<BeatRulerBar height={22} />);

            expect(canvas).toHaveStyle({ height: '22px' });
            expect(canvas.height).toBe(22 * window.devicePixelRatio);
            expect(fillSpy).toHaveBeenCalledWith(0, 0, 200, 22);
            widthSpy.mockRestore();
            fillSpy.mockRestore();
        });

        it('keeps the loop line at the top, draws bar lines through, and moves numbers and flags down by half', () => {
            snapshots.transport = { ...snapshots.transport, isLooping: true, loopStart: 4, loopEnd: 8 };
            const context = document.createElement('canvas').getContext('2d')!;
            const fillSpy = vi.spyOn(context, 'fillRect');
            const textSpy = vi.spyOn(context, 'fillText');
            // The test canvas measures no face, so give it one for the baseline to sit on.
            const measureSpy = vi
                .spyOn(context, 'measureText')
                .mockReturnValue({ ...context.measureText('0'), fontBoundingBoxAscent: 9, fontBoundingBoxDescent: 3 });
            const widthSpy = vi.spyOn(HTMLCanvasElement.prototype, 'offsetWidth', 'get').mockReturnValue(200);
            const baselineAt = (height: number): number => {
                textSpy.mockClear();
                const view = render(<BeatRulerBar height={height} />);
                view.unmount();
                return textSpy.mock.calls[0]![2];
            };

            const usual = baselineAt(22);
            fillSpy.mockClear();
            const tall = baselineAt(32);

            expect(tall - usual).toBe(5);
            expect(fillSpy).toHaveBeenCalledWith(48, 3, 48, 2);
            expect(fillSpy).toHaveBeenCalledWith(0, 0, 1, 32);
            measureSpy.mockRestore();
            widthSpy.mockRestore();
            fillSpy.mockRestore();
            textSpy.mockRestore();
        });
    });

    it('paints a flat slot ground', () => {
        const gradientSpy = vi.spyOn(document.createElement('canvas').getContext('2d')!, 'createLinearGradient');

        const { fills } = paintRuler();

        expect(fills).toContainEqual({ rectangle: [0, 0, 200, 22], style: '#010203' });
        expect(gradientSpy).not.toHaveBeenCalled();
        gradientSpy.mockRestore();
    });

    it('draws a loop as a thin line over the looped beats and nothing else', () => {
        snapshots.transport = { ...snapshots.transport, isLooping: true, loopStart: 4, loopEnd: 8 };

        expect(rectanglesIn('#abcdef', paintRuler().fills)).toEqual(['48,3,48,2']);
    });

    it('runs the loop line on past the right of the view', () => {
        snapshots.transport = { ...snapshots.transport, isLooping: true, loopStart: 4, loopEnd: 40 };

        expect(rectanglesIn('#abcdef', paintRuler().fills)).toEqual(['48,3,432,2']);
    });

    it('starts the loop line left of the view when its start is scrolled out', () => {
        snapshots.view = { ...snapshots.view, scrollX: 72 };
        snapshots.transport = { ...snapshots.transport, isLooping: true, loopStart: 4, loopEnd: 8 };

        expect(rectanglesIn('#abcdef', paintRuler().fills)).toEqual(['-24,3,48,2']);
    });

    it('keeps the line in its off colour with the loop off, and draws no playhead', () => {
        // 10.1 beats at 12px is 121.2px, between two bar lines.
        playheadPositionRef.current = 10.1;
        snapshots.transport = { ...snapshots.transport, isLooping: false, loopStart: 4, loopEnd: 8 };

        const { fills } = paintRuler();

        expect(rectanglesIn('#fedcba', fills)).toEqual(['48,3,48,2']);
        expect(rectanglesIn('#abcdef', fills)).toEqual([]);
        expect(fills.some(({ rectangle }) => Math.floor(rectangle[0]!) === 121)).toBe(false);
    });

    it('draws no loop line where no loop region is set', () => {
        const { fills } = paintRuler();

        expect(fills.filter(({ rectangle }) => rectangle[3] === 2)).toEqual([]);
    });

    it('repaints the loop line when the theme changes', async () => {
        snapshots.transport = { ...snapshots.transport, isLooping: true, loopStart: 4, loopEnd: 8 };
        const root = document.documentElement;
        // Every ruler token is set, so the ruler keeps its colours and the change has to drop them.
        for (const token of RULER_TOKENS) {
            root.style.setProperty(token, '#000001');
        }
        root.style.setProperty('--color-timeline-loop', '#abcdef');
        resetResolvedTokenCache();
        const context = document.createElement('canvas').getContext('2d')!;
        const fills: { rectangle: number[]; style: unknown }[] = [];
        const fillSpy = vi.spyOn(context, 'fillRect').mockImplementation((...rectangle) => {
            fills.push({ rectangle, style: context.fillStyle });
        });

        try {
            render(<BeatRulerBar />);
            expect(fills).toContainEqual({ rectangle: [48, 3, 48, 2], style: '#abcdef' });

            fills.length = 0;
            act(() => {
                root.style.setProperty('--color-timeline-loop', '#123456');
            });
            await waitFor(() => expect(fills).toContainEqual({ rectangle: [48, 3, 48, 2], style: '#123456' }));
        } finally {
            fillSpy.mockRestore();
            for (const token of RULER_TOKENS) {
                root.style.removeProperty(token);
            }
            resetResolvedTokenCache();
        }
    });

    // Numbered bars stand 1, 2, 4, 8... bars apart from bar 1, the first step at least 56px wide.
    it.each([
        { pixelsPerBeat: 14, bars: [1, 2, 3, 4, 5, 6, 7, 8] },
        { pixelsPerBeat: 13, bars: [1, 3, 5, 7] },
        { pixelsPerBeat: 8, bars: [1, 3, 5, 7, 9, 11, 13] },
        { pixelsPerBeat: 4, bars: [1, 5, 9, 13, 17, 21, 25] },
        { pixelsPerBeat: 2, bars: [1, 9, 17, 25, 33, 41, 49] },
    ])('numbers every bar it rules at $pixelsPerBeat px a beat', ({ pixelsPerBeat, bars }) => {
        snapshots.view = { ...snapshots.view, pixelsPerBeat };

        const { fills, labels } = paintRuler(400);

        const inView = labels.filter(({ x }) => x - 5 < 400);
        expect(inView.map(({ text }) => text)).toEqual(bars.map(String));
        const lineStarts = fills
            .filter(({ style, rectangle }) => style === '#bbbbbb' && rectangle[0]! < 400)
            .map(({ rectangle }) => rectangle);
        // Every number has its full-height line 5px to its left, and no line lacks a number.
        expect(lineStarts).toEqual(inView.map(({ x }) => [x - 5, 0, 1, 22]));
    });

    it('rules the line of a bar whose number the flags leave no room for, and draws no number', () => {
        const context = document.createElement('canvas').getContext('2d')!;
        // Seven px a character, as the ruler's mono digits are about that wide.
        const measureSpy = vi.spyOn(context, 'measureText').mockImplementation((text) => {
            return { width: text.length * 7, fontBoundingBoxAscent: 9, fontBoundingBoxDescent: 3 } as TextMetrics;
        });
        const clientWidthSpy = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(600);
        const markers = [40, 41, 42, 43, 44, 45, 46].map((beat) => ({
            id: `m${beat}`,
            name: `m${beat}`,
            beat,
            color: MARKER_COLOR_PRESETS[0],
        }));
        markerStore.set({ markers, sections: [] });
        try {
            const { fills, labels } = paintRuler(600);

            const barNumbers = labels.map(({ text }) => text).filter((text) => /^\d+$/.test(text));
            expect(barNumbers).toEqual(expect.arrayContaining(['9', '13']));
            expect(barNumbers).not.toContain('11');
            // Bar 11 starts at beat 40, 480px at 12px a beat.
            expect(rectanglesIn('#bbbbbb', fills)).toContain('480,0,1,22');
        } finally {
            markerStore.set({ markers: [], sections: [] });
            measureSpy.mockRestore();
            clientWidthSpy.mockRestore();
        }
    });

    it.each([30, 14, 13, 7, 4, 2])(
        'rules exactly the bar lines the timeline grid draws strong at %i px a beat',
        (pixelsPerBeat) => {
            snapshots.view = { ...snapshots.view, pixelsPerBeat };
            const barPixels = 4 * pixelsPerBeat;
            const strongStarts = Array.from({ length: Math.ceil(400 / barPixels) }, (_, barIndex) => barIndex)
                .filter((barIndex) => isStrongBarLine(barIndex, barPixels))
                .map((barIndex) => barIndex * barPixels);

            const { fills } = paintRuler(400);

            const ruledStarts = fills
                .filter(({ style, rectangle }) => style === '#bbbbbb' && rectangle[0]! < 400)
                .map(({ rectangle }) => rectangle[0]);
            expect(ruledStarts).toEqual(strongStarts);
        }
    );

    // A mount paints once, from the canvas ref. Only fonts still loading call for more.
    it.each([
        { status: 'loaded', repaints: false },
        { status: 'loading', repaints: true },
    ])('paints again after mount only while the fonts are loading: $status', async ({ status, repaints }) => {
        const fonts = Object.assign(new EventTarget(), { status, ready: Promise.resolve() });
        Object.defineProperty(document, 'fonts', { configurable: true, value: fonts });
        const context = document.createElement('canvas').getContext('2d')!;
        let painted = 0;
        const fillSpy = vi.spyOn(context, 'fillRect').mockImplementation((x, y, _width, height) => {
            if (x === 0 && y === 0 && height === 22) {
                painted += 1;
            }
        });

        try {
            render(<BeatRulerBar />);
            const paintedOnMount = painted;
            await act(async () => {
                await fonts.ready;
            });

            expect(paintedOnMount).toBe(1);
            expect(painted > paintedOnMount).toBe(repaints);
        } finally {
            fillSpy.mockRestore();
            Reflect.deleteProperty(document, 'fonts');
        }
    });

    it('measures and draws the marker names and bar numbers again when a font finishes loading', () => {
        const fonts = Object.assign(new EventTarget(), { status: 'loaded', ready: Promise.resolve() });
        Object.defineProperty(document, 'fonts', { configurable: true, value: fonts });
        const context = document.createElement('canvas').getContext('2d')!;
        const measureSpy = vi.spyOn(context, 'measureText');
        const textSpy = vi.spyOn(context, 'fillText');
        const clientWidthSpy = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(600);
        const widthSpy = vi.spyOn(HTMLCanvasElement.prototype, 'offsetWidth', 'get').mockReturnValue(600);
        // Beat 9 stands on no numbered bar, so nothing crowds the name out.
        markerStore.set({
            markers: [{ id: 'mk-1', beat: 9, name: 'Hit', color: MARKER_COLOR_PRESETS[0] }],
            sections: [],
        });

        try {
            render(<BeatRulerBar />);
            measureSpy.mockClear();
            textSpy.mockClear();

            act(() => {
                fonts.dispatchEvent(new Event('loadingdone'));
            });

            const measured = measureSpy.mock.calls.map(([text]) => text);
            const drawn = textSpy.mock.calls.map(([text]) => text);
            expect(measured).toEqual(expect.arrayContaining(['Hit', '1']));
            expect(drawn).toEqual(expect.arrayContaining(['Hit', '1']));
        } finally {
            markerStore.set({ markers: [], sections: [] });
            measureSpy.mockRestore();
            textSpy.mockRestore();
            clientWidthSpy.mockRestore();
            widthSpy.mockRestore();
            Reflect.deleteProperty(document, 'fonts');
        }
    });

    it('takes up the token colours when the stylesheet arrives after the first paint', async () => {
        snapshots.transport = { ...snapshots.transport, isLooping: true, loopStart: 4, loopEnd: 8 };
        resetResolvedTokenCache();
        const context = document.createElement('canvas').getContext('2d')!;
        const loopFills: unknown[] = [];
        const fillSpy = vi.spyOn(context, 'fillRect').mockImplementation((_x, _y, _width, height) => {
            if (height === 2) {
                loopFills.push(context.fillStyle);
            }
        });
        const stylesheet = document.createElement('style');
        stylesheet.textContent = `:root { ${RULER_TOKENS.map((token) => `${token}: #123456;`).join(' ')} }`;

        try {
            const { container, unmount } = render(<BeatRulerBar />);
            expect(loopFills.at(-1)).toBe(UNSTYLED_TOKEN_COLOR);

            // A new stylesheet moves no theme revision, so only the next redraw can pick it up.
            await act(async () => {
                document.head.append(stylesheet);
                await Promise.resolve();
            });
            const surface = container.firstChild as HTMLElement;
            surface.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1000, height: 22 }) as DOMRect;
            // A loop drag redraws the ruler directly.
            fireEvent.mouseDown(surface, { button: 0, clientX: 100, shiftKey: true });
            fireEvent.mouseMove(surface, { clientX: 300, buttons: 1 });

            expect(loopFills.at(-1)).toBe('#123456');
            unmount();
        } finally {
            fillSpy.mockRestore();
            stylesheet.remove();
            resetResolvedTokenCache();
        }
    });
});
