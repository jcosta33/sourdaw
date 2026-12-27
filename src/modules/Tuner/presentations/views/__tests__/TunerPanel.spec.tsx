import { render, screen, act, createEvent, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { useStoreSelector } from '#/infra/store/useStoreSelector';
import { canvasFont } from '#/utils/UI/canvasFont';
import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

import { DEFAULT_A4_REFERENCE_HZ, MAX_A4_REFERENCE_HZ, MIN_A4_REFERENCE_HZ } from '../../../models/A4Reference';
import { getTunerState } from '../../../stores/tunerStore';
import { importTuningScale } from '../../../useCases/importTuningScale';
import { setA4Reference } from '../../../useCases/setA4Reference';
import { TunerPanel } from '../TunerPanel';

// Shared sentinels — hoisted so both store mocks and the useStoreSelector mock
// close over the SAME store references, letting the selector mock branch on
// identity.
const { TUNER_STORE_SENTINEL, TRACK_STORE_SENTINEL, fixtureInstances, fixtureState, fixtureTrackState, knobProps } =
    vi.hoisted(() => {
        const fixtureState: {
            noteName: string;
            octave: number;
            cents: number;
            confidence: number;
            active: boolean;
            mode: 'needle' | 'strobe' | 'poly';
            frequency: number;
            scaleName?: string;
            polyStrings: { active: boolean; cents: number; confidence: number }[];
        } = {
            noteName: 'A',
            octave: 4,
            cents: 0,
            confidence: 0.95,
            active: true,
            mode: 'needle',
            frequency: 440,
            polyStrings: [],
        };
        // Fixture record the tunerStore subscription resolves against. The
        // component selects `instances[deviceId]`, so the mock runs the real
        // selector against this record rather than returning a flat fixture.
        const fixtureInstances: Record<string, typeof fixtureState> = { 'device-123': fixtureState };
        // Authoritative project row for the same device. The stored reference is
        // 432 Hz — deliberately NOT the descriptor default — so a panel reading
        // its fallback instead of the device row shows 440 and reds.
        const fixtureTrackState: {
            tracks: { id: string; devices: { id: string; parameterValues: Record<string, number> }[] }[];
        } = {
            tracks: [
                {
                    id: 'track-1',
                    devices: [{ id: 'device-123', parameterValues: { a4_hz: 432 } }],
                },
            ],
        };
        return {
            TUNER_STORE_SENTINEL: { name: 'tunerStore' },
            TRACK_STORE_SENTINEL: { name: 'trackStore' },
            fixtureState,
            fixtureInstances,
            fixtureTrackState,
            knobProps: { last: null as { min: number; max: number; defaultValue: number; value: number } | null },
        };
    });

// Mock the selector subscription. Branch on the store argument: the tunerStore
// sentinel resolves against `fixtureInstances`, the trackStore sentinel against
// the project fixture. A subscription to any other store is a test bug —
// surface it loudly instead of silently feeding one of the two fixtures (which
// would mask a wrong-store subscription).
vi.mock('#/infra/store/useStoreSelector', () => ({
    useStoreSelector: vi.fn((store: unknown, selector: (state: unknown) => unknown) => {
        if (store === TUNER_STORE_SENTINEL) {
            return selector(fixtureInstances);
        }
        if (store === TRACK_STORE_SENTINEL) {
            return selector(fixtureTrackState);
        }
        throw new Error('useStoreSelector called with an unexpected store');
    }),
}));

vi.mock('#/modules/Arrangement/stores', () => ({
    trackStore: TRACK_STORE_SENTINEL,
}));

vi.mock('../../../stores/tunerStore', () => ({
    tunerStore: TUNER_STORE_SENTINEL,
    getTunerState: vi.fn((_deviceId: unknown) => ({ ...fixtureState })),
}));

vi.mock('../../../useCases/setDisplayMode', () => ({
    setDisplayMode: vi.fn<(...args: unknown[]) => unknown>(),
}));

vi.mock('../../../useCases/setA4Reference', () => ({
    setA4Reference: vi.fn<(...args: unknown[]) => unknown>(),
}));

vi.mock('../../../useCases/importTuningScale', () => ({
    importTuningScale: vi.fn(),
}));

// Models the real `RotaryKnob` contract, which is a *two*-argument callback:
// every pointer-move that crosses a step calls `onChange(value, true)` and
// release calls it once more with `false` (`RotaryKnob.tsx:307` and `:189`). A
// single-argument double is what let a drag ship as ninety CRDT commits — the
// stand-in could not express the difference between a preview and a commit, so
// no assertion here could see it. `data-testid="rotary-knob"` is the move,
// `rotary-knob-release` is the release.
//
// `type="number"` rather than `range`: jsdom sanitizes a range input's value
// against its default 0..100 bounds, which would clamp every Hz reading this
// panel drives to 100 and make the routing assertions meaningless.
vi.mock('#/components/daw/RotaryKnob', () => ({
    RotaryKnob: ({
        value,
        onChange,
        min,
        max,
        defaultValue,
        'aria-label': ariaLabel,
    }: {
        value: number;
        onChange: (val: number, isTransient?: boolean) => void;
        min: number;
        max: number;
        defaultValue: number;
        'aria-label'?: string;
    }) => {
        knobProps.last = { min, max, defaultValue, value };
        return (
            <>
                <input
                    type="number"
                    aria-label={ariaLabel}
                    value={value}
                    onChange={(e) => onChange(Number(e.target.value), true)}
                    data-testid="rotary-knob"
                />
                <button type="button" data-testid="rotary-knob-release" onClick={() => onChange(value, false)}>
                    release
                </button>
            </>
        );
    },
}));

describe('TunerPanel', () => {
    const mockDeviceId = 'device-123';

    beforeEach(() => {
        vi.clearAllMocks();
        delete fixtureState.scaleName;
        fixtureState.confidence = 0.95;
        fixtureState.frequency = 440;
        fixtureState.mode = 'needle';
        fixtureState.active = true;
        fixtureState.cents = 0;
    });

    function renderPagingViewport(scrollHeight = 400) {
        render(<TunerPanel deviceId={mockDeviceId} />);
        const viewport = screen.getByRole('region', { name: 'Tuner display and settings' });
        const scrollBy = vi.fn<(options: ScrollToOptions) => void>();
        Object.defineProperties(viewport, {
            clientHeight: { value: 100 },
            scrollHeight: { value: scrollHeight },
            scrollBy: { value: scrollBy },
        });
        viewport.focus();
        return { viewport, scrollBy };
    }

    it('reads its waiting-for-signal font from the app sans token on every frame', () => {
        document.documentElement.style.setProperty('--font-sans', 'Made Up Sans');
        resetResolvedTokenCache();
        const frames: FrameRequestCallback[] = [];
        const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
            frames.push(callback);
            return frames.length;
        });
        try {
            // The strobe display owns the waiting-for-signal label.
            fixtureState.mode = 'strobe';
            fixtureState.active = false;
            render(<TunerPanel deviceId={mockDeviceId} />);
            const ctx = document.createElement('canvas').getContext('2d');
            if (!ctx) {
                throw new Error('expected the 2d canvas stub');
            }
            ctx.font = '';

            act(() => {
                for (const callback of frames.splice(0)) {
                    callback(0);
                }
            });

            expect(ctx.font).toContain('Made Up Sans');
        } finally {
            fixtureState.mode = 'needle';
            fixtureState.active = true;
            rafSpy.mockRestore();
            document.documentElement.style.removeProperty('--font-sans');
            resetResolvedTokenCache();
        }
    });

    it('should render without crashing', () => {
        render(<TunerPanel deviceId={mockDeviceId} />);
        expect(screen.getByRole('region', { name: 'Scoring tuner panel' })).toBeInTheDocument();
    });

    it('offers a keyboard-focusable display and settings region', () => {
        render(<TunerPanel deviceId={mockDeviceId} />);
        const panel = screen.getByRole('region', { name: 'Tuner display and settings' });
        panel.focus();
        expect(panel).toHaveFocus();
    });

    it.each([
        { key: 'PageDown', offset: 100 },
        { key: 'PageUp', offset: -100 },
    ])('scrolls one visible page immediately on $key', ({ key, offset }) => {
        const { viewport, scrollBy } = renderPagingViewport();
        const keydown = createEvent.keyDown(viewport, { key, cancelable: true });

        fireEvent(viewport, keydown);

        expect(scrollBy).toHaveBeenCalledExactlyOnceWith({ top: offset, behavior: 'instant' });
        expect(keydown.defaultPrevented).toBe(true);
    });

    it.each([
        { label: 'paging without overflow', scrollHeight: 100, key: 'PageDown', shiftKey: false },
        { label: 'modified paging', scrollHeight: 400, key: 'PageDown', shiftKey: true },
        { label: 'line scrolling', scrollHeight: 400, key: 'ArrowDown', shiftKey: false },
    ])('leaves $label to the browser', ({ scrollHeight, key, shiftKey }) => {
        const { viewport, scrollBy } = renderPagingViewport(scrollHeight);
        const keydown = createEvent.keyDown(viewport, { key, shiftKey, cancelable: true });

        fireEvent(viewport, keydown);

        expect(scrollBy).not.toHaveBeenCalled();
        expect(keydown.defaultPrevented).toBe(false);
    });

    it('leaves paging alone when the import button has focus', () => {
        const { scrollBy } = renderPagingViewport();
        const importButton = screen.getByRole('button', { name: 'Import Scale (.scl, .tun)' });
        importButton.focus();
        const keydown = createEvent.keyDown(importButton, { key: 'PageDown', cancelable: true });

        fireEvent(importButton, keydown);

        expect(scrollBy).not.toHaveBeenCalled();
        expect(keydown.defaultPrevented).toBe(false);
    });

    it('should render display mode buttons', () => {
        render(<TunerPanel deviceId={mockDeviceId} />);
        expect(screen.getByText('Needle')).toBeInTheDocument();
        expect(screen.getByText('Strobe')).toBeInTheDocument();
        expect(screen.getByText('Poly')).toBeInTheDocument();
    });

    it('should render reference section with knob', () => {
        render(<TunerPanel deviceId={mockDeviceId} />);
        expect(screen.getByText('Concert A')).toBeInTheDocument();
        expect(screen.getByRole('spinbutton', { name: 'Concert A reference' })).toBeInTheDocument();
    });

    // The reference readout is the device's stored `a4_hz` — the same row the
    // engine is fed — not a panel-local mirror. The fixture stores 432 while the
    // descriptor default is 440, so reading the wrong source shows 440.
    it('reads the reference off the device parameter row, not the descriptor default', () => {
        render(<TunerPanel deviceId={mockDeviceId} />);

        expect(screen.getAllByText('432 Hz').length).toBeGreaterThan(0);
        expect(screen.queryByText(`${DEFAULT_A4_REFERENCE_HZ} Hz`)).not.toBeInTheDocument();
    });

    // A device with no row in the project falls back to the descriptor default
    // rather than to another device's reading.
    it('falls back to the descriptor default for a device absent from the project', () => {
        render(<TunerPanel deviceId="missing-device" />);

        expect(screen.getAllByText(`${DEFAULT_A4_REFERENCE_HZ} Hz`).length).toBeGreaterThan(0);
        expect(screen.queryByText('432 Hz')).not.toBeInTheDocument();
    });

    // Moving the knob has to reach `setA4Reference`, which is the only path to
    // the DSP's `a4_hz`. Whole Hz: the descriptor is continuous, so the panel is
    // what quantises, and a fractional reading would land in the project file.
    // A move is transient — it previews, it does not commit.
    it('routes a knob move to setA4Reference as a transient whole number of hertz', () => {
        render(<TunerPanel deviceId={mockDeviceId} />);

        fireEvent.change(screen.getByTestId('rotary-knob'), { target: { value: '415.6' } });

        expect(setA4Reference).toHaveBeenCalledWith(mockDeviceId, 416, true);
    });

    // The gesture, not the pointer-move, is the edit. A sweep from the stored
    // 432 Hz down to 415 crosses three sampled steps here; every one of them
    // must arrive transient, and exactly one commit may follow on release. The
    // committed value is the last one dragged to (415), not the value the device
    // row still holds.
    //
    // Mutation that reds this (ADR 0015): drop the `isTransient` branch in the
    // knob's `onChange` and always call `setA4Reference(deviceId, hz)` — all four
    // calls then arrive with `isTransient` undefined, and the commit count goes
    // to 4.
    it('commits a drag once, on release, and previews every move before it', () => {
        render(<TunerPanel deviceId={mockDeviceId} />);

        const knob = screen.getByTestId('rotary-knob');
        for (const hz of ['428', '421', '415']) {
            fireEvent.change(knob, { target: { value: hz } });
        }
        fireEvent.click(screen.getByTestId('rotary-knob-release'));

        const calls = vi.mocked(setA4Reference).mock.calls;
        expect(calls).toEqual([
            [mockDeviceId, 428, true],
            [mockDeviceId, 421, true],
            [mockDeviceId, 415, true],
            [mockDeviceId, 415, false],
        ]);
        expect(calls.filter((call) => call[2] === false)).toHaveLength(1);
    });

    // The reference readout follows the drag. The transient half of
    // `setA4Reference` writes the engine and not the project, so the device row
    // sits at 432 for the whole gesture — without the local preview the panel
    // would claim 432 while the engine is already tuning to 415.
    it('shows the dragged reference while the gesture is still transient', () => {
        render(<TunerPanel deviceId={mockDeviceId} />);

        fireEvent.change(screen.getByTestId('rotary-knob'), { target: { value: '415' } });

        expect(screen.getAllByText('415 Hz').length).toBeGreaterThan(0);
        expect(screen.queryByText('432 Hz')).not.toBeInTheDocument();
    });

    // Release hands the readout back to the authoritative device row. The
    // fixture row never moves (the action is mocked), so the panel must fall
    // back to 432 rather than keeping the preview alive — a preview that
    // outlived its gesture would mask an undo or a peer edit.
    it('hands the readout back to the device row once the gesture commits', () => {
        render(<TunerPanel deviceId={mockDeviceId} />);

        fireEvent.change(screen.getByTestId('rotary-knob'), { target: { value: '415' } });
        fireEvent.click(screen.getByTestId('rotary-knob-release'));

        expect(screen.getAllByText('432 Hz').length).toBeGreaterThan(0);
        expect(screen.queryByText('415 Hz')).not.toBeInTheDocument();
    });

    // The knob's sweep is the descriptor's declared range (welded to the
    // registry in models/__tests__/A4Reference.spec.ts). A wider sweep would
    // offer readings the write door silently pins.
    it('sweeps the declared reference range', () => {
        render(<TunerPanel deviceId={mockDeviceId} />);

        expect(knobProps.last).toEqual({
            min: MIN_A4_REFERENCE_HZ,
            max: MAX_A4_REFERENCE_HZ,
            defaultValue: DEFAULT_A4_REFERENCE_HZ,
            value: 432,
        });
    });

    it('should display current note when active', () => {
        render(<TunerPanel deviceId={mockDeviceId} />);
        expect(screen.getByText('A4')).toBeInTheDocument();
    });

    it('shows frequency and confidence in the pitch readout', () => {
        render(<TunerPanel deviceId={mockDeviceId} />);
        expect(screen.getByText('+0.0¢')).toBeInTheDocument();
        expect(screen.getByText('Pitch')).toBeInTheDocument();
        expect(screen.getByText('440.0 Hz')).toBeInTheDocument();
        expect(screen.getByText('Confidence')).toBeInTheDocument();
    });

    it('should display cents value', () => {
        render(<TunerPanel deviceId={mockDeviceId} />);
        // We look for +0.0 or 0.0 or just 0
        expect(screen.getAllByText(/\+?0\.0/).length).toBeGreaterThan(0);
    });

    it.each([
        {
            state: 'inactive',
            active: false,
            cents: 0,
            toneClass: 'text-text-secondary',
            note: 'Waiting for pitch',
            expectedReadoutText: 'Waiting for pitch',
        },
        {
            state: 'in-tune',
            active: true,
            cents: 0,
            toneClass: 'text-[var(--color-accent-mint)]',
            note: 'A4',
            expectedReadoutText: '+0.0¢',
        },
        {
            state: 'warning',
            active: true,
            cents: 6,
            toneClass: 'text-[var(--color-state-warning)]',
            note: 'A4',
            expectedReadoutText: '+6.0¢',
        },
        {
            state: 'danger',
            active: true,
            cents: -18,
            toneClass: 'text-[var(--color-state-danger)]',
            note: 'A4',
            expectedReadoutText: '-18.0¢',
        },
    ])(
        'routes both main readouts to the $state tone color',
        ({ active, cents, toneClass, note, expectedReadoutText }) => {
            fixtureState.active = active;
            fixtureState.cents = cents;
            render(<TunerPanel deviceId={mockDeviceId} />);

            const noteReadout = screen.getByText(note, { selector: 'dd, dd span' });
            const readout = screen.getByText('Pitch status').nextElementSibling;
            expect(noteReadout.closest('dd')).toBe(readout);
            expect(readout).toHaveClass(toneClass);
            expect(readout).toHaveTextContent(expectedReadoutText);
        }
    );

    it.each([
        { confidence: Math.fround(0.3), frequency: 440, cents: 4 },
        { confidence: 0.2, frequency: 440, cents: 4 },
        { confidence: Number.NaN, frequency: 440, cents: 4 },
        { confidence: 0.9, frequency: 0, cents: 4 },
        { confidence: 0.9, frequency: 440, cents: Number.NaN },
    ])('marks an active but ineligible pitch uncertain', ({ confidence, frequency, cents }) => {
        fixtureState.confidence = confidence;
        fixtureState.frequency = frequency;
        fixtureState.cents = cents;
        const view = render(<TunerPanel deviceId={mockDeviceId} />);
        expect(screen.getByText('Pitch status').nextElementSibling).toHaveTextContent('Pitch uncertain');
        expect(screen.queryByText('A4')).not.toBeInTheDocument();
        expect(screen.queryByText('440.0 Hz')).not.toBeInTheDocument();
        view.unmount();
        fixtureState.frequency = 440;
    });

    it('shows an em dash for non-finite confidence', () => {
        fixtureState.confidence = Number.NaN;
        render(<TunerPanel deviceId={mockDeviceId} />);
        expect(screen.getByText('Confidence').nextElementSibling).toHaveTextContent('—');
    });

    it('hides the needle tip when confidence falls to the detector floor', () => {
        const context = document.createElement('canvas').getContext('2d');
        if (!context) {
            throw new Error('Canvas test context unavailable');
        }
        const arc = vi.spyOn(context, 'arc');
        const frames: FrameRequestCallback[] = [];
        const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
            frames.push(callback);
            return frames.length;
        });
        try {
            const view = render(<TunerPanel deviceId={mockDeviceId} />);
            const draw = frames[0];
            if (!draw) {
                throw new Error('Needle frame missing');
            }
            draw(0);
            expect(arc.mock.calls.some(([, , radius]) => radius === 3)).toBe(true);
            arc.mockClear();
            fixtureState.confidence = Math.fround(0.3);
            view.rerender(<TunerPanel deviceId={mockDeviceId} />);
            draw(16);
            expect(arc.mock.calls.some(([, , radius]) => radius === 3)).toBe(false);
        } finally {
            arc.mockRestore();
            raf.mockRestore();
        }
    });

    it('accepts confidence just above the detector floor', () => {
        fixtureState.confidence = Math.fround(0.30000004);
        render(<TunerPanel deviceId={mockDeviceId} />);
        expect(screen.getByText('A4')).toBeInTheDocument();
        expect(screen.getByText('440.0 Hz')).toBeInTheDocument();
    });

    it('should display confidence value', () => {
        render(<TunerPanel deviceId={mockDeviceId} />);
        expect(screen.getByText('95%')).toBeInTheDocument();
    });

    // Fix: clamp confidence to [0,1] before display so an out-of-range worklet value
    // cannot render the confidence readout above 100% (or below 0%).
    it('clamps an above-range confidence to 100% on the confidence readout', () => {
        fixtureState.confidence = 1.2;
        try {
            render(<TunerPanel deviceId={mockDeviceId} />);
            expect(screen.getByText('100%')).toBeInTheDocument();
            expect(screen.queryByText('120%')).not.toBeInTheDocument();
        } finally {
            fixtureState.confidence = 0.95;
        }
    });

    it('clamps a below-range confidence to 0% on the confidence readout', () => {
        fixtureState.confidence = -0.5;
        try {
            render(<TunerPanel deviceId={mockDeviceId} />);
            expect(screen.getByText('0%')).toBeInTheDocument();
            expect(screen.queryByText('-50%')).not.toBeInTheDocument();
        } finally {
            fixtureState.confidence = 0.95;
        }
    });

    it('should render guide section', () => {
        render(<TunerPanel deviceId={mockDeviceId} />);
        expect(screen.getByText('Guide')).toBeInTheDocument();
        expect(screen.getByText('Tight zone')).toBeInTheDocument();
        expect(screen.getByText('Usable zone')).toBeInTheDocument();
    });

    // Fix 1: subscribe to this device's instance only, not the whole record.
    it('selects only this device instance from the tuner store', () => {
        render(<TunerPanel deviceId={mockDeviceId} />);

        const [storeArg, selector] = vi.mocked(useStoreSelector).mock.calls[0]!;
        // The store identity is the tunerStore sentinel (Fix 6 branch guard would
        // have thrown otherwise), and the selector narrows to instances[deviceId].
        expect(storeArg).toBe(TUNER_STORE_SENTINEL);
        expect(selector(fixtureInstances)).toBe(fixtureInstances[mockDeviceId]);
    });

    // Fix 1 + Fix 6: an unknown device falls back through getTunerState rather than
    // re-rendering the whole panel set; the selector must not return another device.
    it('falls back to getTunerState for a device absent from the record', () => {
        render(<TunerPanel deviceId="missing-device" />);

        const selector = vi.mocked(useStoreSelector).mock.calls[0]![1];
        vi.mocked(getTunerState).mockClear();
        const selected = selector(fixtureInstances);

        expect(getTunerState).toHaveBeenCalledWith('missing-device');
        expect(selected).not.toBe(fixtureInstances[mockDeviceId]);
    });

    // Fix 4: the three mode buttons expose aria-pressed reflecting the active mode.
    it('marks the active mode button as pressed and the others as not', () => {
        render(<TunerPanel deviceId={mockDeviceId} />);

        // Fixture mode is 'needle'.
        expect(screen.getByRole('button', { name: 'Needle display mode' })).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByRole('button', { name: 'Strobe display mode' })).toHaveAttribute('aria-pressed', 'false');
        expect(screen.getByRole('button', { name: 'Poly display mode' })).toHaveAttribute('aria-pressed', 'false');
    });

    it('keeps history time-based and separates inactive and suspended intervals', () => {
        const context = document.createElement('canvas').getContext('2d');
        if (!context) {
            throw new Error('Canvas test context unavailable');
        }
        const move = vi.spyOn(context, 'moveTo');
        const line = vi.spyOn(context, 'lineTo');
        let nextFrame: FrameRequestCallback | undefined;
        const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
            nextFrame = callback;
            return 1;
        });
        const frame = (time: number): void => {
            const callback = nextFrame;
            if (!callback) {
                throw new Error('History frame missing');
            }
            callback(time);
        };
        try {
            fixtureState.mode = 'poly';
            fixtureState.active = true;
            fixtureState.cents = 10;
            const view = render(<TunerPanel deviceId={mockDeviceId} />);
            for (let i = 0; i <= 120; i += 1) {
                frame((i * 1000) / 120);
            }
            const highRefreshEnd = line.mock.calls.at(-1)?.[0];
            expect(highRefreshEnd).toBeCloseTo(716);
            fixtureState.active = false;
            view.rerender(<TunerPanel deviceId={mockDeviceId} />);
            frame(1017);
            frame(1034);
            fixtureState.active = true;
            view.rerender(<TunerPanel deviceId={mockDeviceId} />);
            move.mockClear();
            line.mockClear();
            frame(1084);
            expect(move.mock.calls.filter(([, y]) => Math.abs(y - 45.2) < 0.01).length).toBeGreaterThanOrEqual(2);
            move.mockClear();
            frame(5000);
            expect(move.mock.calls.filter(([, y]) => Math.abs(y - 45.2) < 0.01).length).toBeGreaterThanOrEqual(2);
            view.unmount();

            const oldestPositions: number[] = [];
            for (const rate of [60, 120]) {
                const comparison = render(<TunerPanel deviceId={mockDeviceId} />);
                for (let i = 0; i < rate * 6; i += 1) {
                    frame((i * 1000) / rate);
                }
                move.mockClear();
                frame(6000);
                const traceStarts = move.mock.calls.filter(([, y]) => Math.abs(y - 45.2) < 0.01);
                expect(traceStarts.length).toBeGreaterThan(0);
                oldestPositions.push(traceStarts[0]![0]);
                comparison.unmount();
            }
            expect(oldestPositions[0]).toBeCloseTo(42);
            expect(oldestPositions[1]).toBeCloseTo(oldestPositions[0]!);
        } finally {
            fixtureState.mode = 'needle';
            fixtureState.active = true;
            fixtureState.cents = 0;
            raf.mockRestore();
            move.mockRestore();
            line.mockRestore();
        }
    });

    it('connects normal frame jitter and clamps out-of-range history to the plot', () => {
        const context = document.createElement('canvas').getContext('2d');
        if (!context) {
            throw new Error('Canvas test context unavailable');
        }
        const move = vi.spyOn(context, 'moveTo');
        const line = vi.spyOn(context, 'lineTo');
        let nextFrame: FrameRequestCallback | undefined;
        const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
            nextFrame = callback;
            return 1;
        });
        const frame = (time: number): void => {
            if (!nextFrame) {
                throw new Error('History frame missing');
            }
            nextFrame(time);
        };
        try {
            fixtureState.mode = 'poly';
            fixtureState.active = true;
            fixtureState.cents = 10;
            const view = render(<TunerPanel deviceId={mockDeviceId} />);
            frame(0);
            frame(16.6);
            frame(33.5);
            move.mockClear();
            line.mockClear();
            frame(50);
            expect(move.mock.calls.filter(([, y]) => Math.abs(y - 45.2) < 0.01)).toHaveLength(1);
            expect(line.mock.calls.filter(([, y]) => Math.abs(y - 45.2) < 0.01)).toHaveLength(3);
            expect(line.mock.calls.at(-1)?.[0]).toBeCloseTo(716);
            fixtureState.cents = 100;
            view.rerender(<TunerPanel deviceId={mockDeviceId} />);
            line.mockClear();
            frame(67);
            expect(line.mock.calls.at(-1)?.[1]).toBe(14);
            fixtureState.cents = -100;
            view.rerender(<TunerPanel deviceId={mockDeviceId} />);
            line.mockClear();
            frame(84);
            expect(line.mock.calls.at(-1)?.[1]).toBe(92);
            view.unmount();
        } finally {
            fixtureState.mode = 'needle';
            fixtureState.active = true;
            fixtureState.cents = 0;
            raf.mockRestore();
            move.mockRestore();
            line.mockRestore();
        }
    });

    it('keeps observed same-bucket gaps and connects ordinary 25 fps samples', () => {
        const context = document.createElement('canvas').getContext('2d');
        if (!context) {
            throw new Error('Canvas test context unavailable');
        }
        const move = vi.spyOn(context, 'moveTo');
        const line = vi.spyOn(context, 'lineTo');
        let nextFrame: FrameRequestCallback | undefined;
        const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
            nextFrame = callback;
            return 1;
        });
        const frame = (time: number): void => {
            if (!nextFrame) {
                throw new Error('History frame missing');
            }
            nextFrame(time);
        };
        try {
            fixtureState.mode = 'poly';
            fixtureState.active = true;
            fixtureState.cents = 10;
            const view = render(<TunerPanel deviceId={mockDeviceId} />);
            frame(0);
            frame(40);
            move.mockClear();
            line.mockClear();
            frame(80);
            expect(move.mock.calls.filter(([, y]) => Math.abs(y - 45.2) < 0.01)).toHaveLength(1);
            expect(line.mock.calls.filter(([, y]) => Math.abs(y - 45.2) < 0.01).length).toBeGreaterThan(1);
            fixtureState.active = false;
            view.rerender(<TunerPanel deviceId={mockDeviceId} />);
            frame(81);
            fixtureState.active = true;
            view.rerender(<TunerPanel deviceId={mockDeviceId} />);
            frame(82);
            move.mockClear();
            frame(120);
            expect(move.mock.calls.filter(([, y]) => Math.abs(y - 45.2) < 0.01)).toHaveLength(2);
            view.unmount();
            const thirtyFps = render(<TunerPanel deviceId={mockDeviceId} />);
            frame(0);
            frame(100 / 3);
            frame(200 / 3);
            move.mockClear();
            frame(100);
            expect(move.mock.calls.filter(([, y]) => Math.abs(y - 45.2) < 0.01)).toHaveLength(1);
            thirtyFps.unmount();
        } finally {
            fixtureState.mode = 'needle';
            fixtureState.active = true;
            fixtureState.cents = 0;
            raf.mockRestore();
            move.mockRestore();
            line.mockRestore();
        }
    });

    it.each(['inactive', 'uncertain'])('retains a %s observation inside the same history bucket', (kind) => {
        const context = document.createElement('canvas').getContext('2d');
        if (!context) {
            throw new Error('Canvas test context unavailable');
        }
        const move = vi.spyOn(context, 'moveTo');
        let nextFrame: FrameRequestCallback | undefined;
        const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
            nextFrame = callback;
            return 1;
        });
        const frame = (time: number): void => {
            if (!nextFrame) {
                throw new Error('History frame missing');
            }
            nextFrame(time);
        };
        try {
            fixtureState.mode = 'poly';
            fixtureState.active = true;
            fixtureState.cents = 10;
            const view = render(<TunerPanel deviceId={mockDeviceId} />);
            frame(0);
            frame(17);
            frame(34);
            if (kind === 'inactive') {
                fixtureState.active = false;
            } else {
                fixtureState.confidence = Math.fround(0.3);
            }
            view.rerender(<TunerPanel deviceId={mockDeviceId} />);
            frame(35);
            fixtureState.active = true;
            fixtureState.confidence = 0.95;
            view.rerender(<TunerPanel deviceId={mockDeviceId} />);
            frame(36);
            move.mockClear();
            frame(51);
            expect(move.mock.calls.filter(([, y]) => Math.abs(y - 45.2) < 0.01)).toHaveLength(2);
            view.unmount();
        } finally {
            fixtureState.mode = 'needle';
            fixtureState.confidence = 0.95;
            fixtureState.active = true;
            fixtureState.cents = 0;
            raf.mockRestore();
            move.mockRestore();
        }
    });

    it('leaves a suspension gap before the current history endpoint', () => {
        const context = document.createElement('canvas').getContext('2d');
        if (!context) {
            throw new Error('Canvas test context unavailable');
        }
        const move = vi.spyOn(context, 'moveTo');
        const fill = vi.spyOn(context, 'fillRect');
        let nextFrame: FrameRequestCallback | undefined;
        const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
            nextFrame = callback;
            return 1;
        });
        const frame = (time: number): void => {
            if (!nextFrame) {
                throw new Error('History frame missing');
            }
            nextFrame(time);
        };
        try {
            fixtureState.mode = 'poly';
            fixtureState.active = true;
            fixtureState.cents = 10;
            const view = render(<TunerPanel deviceId={mockDeviceId} />);
            frame(0);
            frame(17);
            frame(34);
            move.mockClear();
            fill.mockClear();
            frame(1034);
            const starts = move.mock.calls.filter(([, y]) => Math.abs(y - 45.2) < 0.01);
            expect(starts).toHaveLength(2);
            expect(starts[1]![0]).toBeCloseTo(716);
            expect(starts[1]![0] - starts[0]![0]).toBeGreaterThan(100);
            expect(fill).toHaveBeenCalledWith(715, expect.closeTo(44.2), 2, 2);
            view.unmount();
        } finally {
            fill.mockRestore();
            fixtureState.mode = 'needle';
            fixtureState.active = true;
            fixtureState.cents = 0;
            raf.mockRestore();
            move.mockRestore();
        }
    });

    it('keeps compact canvas labels at readable logical size on a high-DPI display', () => {
        const context = document.createElement('canvas').getContext('2d');
        if (!context) {
            throw new Error('Canvas test context unavailable');
        }
        const labels: { text: string; x: number; y: number; font: string }[] = [];
        const fillText = vi.spyOn(context, 'fillText').mockImplementation((text, x, y) => {
            labels.push({ text, x, y, font: context.font });
        });
        const width = vi.spyOn(HTMLCanvasElement.prototype, 'clientWidth', 'get').mockReturnValue(269);
        const frames: FrameRequestCallback[] = [];
        const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
            frames.push(callback);
            return frames.length;
        });
        vi.stubGlobal('devicePixelRatio', 2);
        try {
            const view = render(<TunerPanel deviceId={mockDeviceId} />);
            expect(screen.getByRole('img', { name: 'Needle tuner display' })).toHaveAttribute('width', '538');
            expect(screen.getByRole('img', { name: 'Pitch history graph' })).toHaveAttribute('width', '538');
            for (const callback of frames.slice()) {
                callback(0);
            }
            const needleLabels = labels.filter((label) => label.font === canvasFont({ family: 'sans', sizePx: 12 }));
            expect(needleLabels.map((label) => label.text)).toEqual(['-50', '-25', '0', '+25', '+50']);
            for (const label of needleLabels) {
                expect(label.x).toBeGreaterThan(15);
                expect(label.x).toBeLessThan(254);
                expect(label.y).toBeGreaterThanOrEqual(6);
                expect(label.y).toBeLessThanOrEqual(106);
            }
            const historyLabels = labels.filter((label) => label.font === canvasFont({ family: 'sans', sizePx: 14 }));
            expect(historyLabels.map((label) => label.text)).toEqual(['+50¢', '0¢', '−50¢', 'now', '−5s']);
            for (const label of historyLabels) {
                expect(label.y).toBeGreaterThan(0);
                expect(label.y).toBeLessThanOrEqual(110);
            }
            view.unmount();
        } finally {
            vi.unstubAllGlobals();
            raf.mockRestore();
            width.mockRestore();
            fillText.mockRestore();
        }
    });

    it('recovers the needle after an extremely narrow resize', () => {
        const context = document.createElement('canvas').getContext('2d');
        if (!context) {
            throw new Error('Canvas test context unavailable');
        }
        let canvasWidth = 269;
        const width = vi.spyOn(HTMLCanvasElement.prototype, 'clientWidth', 'get').mockImplementation(() => canvasWidth);
        const arc = vi.spyOn(context, 'arc').mockImplementation((_x, _y, radius) => {
            if (radius < 0) {
                throw new DOMException('Negative radius', 'IndexSizeError');
            }
        });
        const labels = vi.spyOn(context, 'fillText');
        const frames: FrameRequestCallback[] = [];
        const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
            frames.push(callback);
            return frames.length;
        });
        const observers: ResizeObserverCallback[] = [];
        vi.stubGlobal(
            'ResizeObserver',
            class {
                constructor(callback: ResizeObserverCallback) {
                    observers.push(callback);
                }
                observe(): void {}
                disconnect(): void {}
                unobserve(): void {}
            }
        );
        try {
            const view = render(<TunerPanel deviceId={mockDeviceId} />);
            const draw = frames[0];
            const resize = observers[0];
            if (!draw || !resize) {
                throw new Error('Needle animation or resize observer missing');
            }
            draw(0);
            expect(labels).toHaveBeenCalledWith('0', expect.any(Number), expect.any(Number));
            labels.mockClear();
            canvasWidth = 57;
            resize([], {} as ResizeObserver);
            const scheduledBefore = frames.length;
            expect(() => draw(16)).not.toThrow();
            expect(frames.length).toBeGreaterThan(scheduledBefore);
            expect(labels).not.toHaveBeenCalledWith('0', expect.any(Number), expect.any(Number));
            const nextNeedleFrame = frames[scheduledBefore];
            if (!nextNeedleFrame) {
                throw new Error('Needle did not schedule its next frame');
            }
            canvasWidth = 269;
            resize([], {} as ResizeObserver);
            nextNeedleFrame(32);
            expect(labels).toHaveBeenCalledWith('0', expect.any(Number), expect.any(Number));
            expect(arc.mock.calls.every(([, , radius]) => radius >= 0)).toBe(true);
            view.unmount();
        } finally {
            vi.unstubAllGlobals();
            raf.mockRestore();
            labels.mockRestore();
            arc.mockRestore();
            width.mockRestore();
        }
    });

    // Fix 4: each tuner canvas is a labelled image for assistive tech.
    it('labels the active display canvas for assistive tech', () => {
        render(<TunerPanel deviceId={mockDeviceId} />);

        // Fixture mode 'needle' renders the needle canvas plus the history graph.
        expect(screen.getByRole('img', { name: 'Needle tuner display' })).toBeInTheDocument();
        expect(screen.getByRole('img', { name: 'Pitch history graph' })).toBeInTheDocument();
    });

    // Fix 2: the needle display draws on a requestAnimationFrame idle loop (reading
    // telemetry from refs) rather than synchronously inside a prop-dep useEffect. The
    // old model ran a full clear+gradients+arcs+needle redraw on every telemetry tick.
    // Needle mode therefore schedules its OWN rAF loop on top of the always-present
    // history graph; poly mode (no needle) schedules strictly fewer.
    it('drives the needle display from its own requestAnimationFrame loop', () => {
        const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1);
        try {
            // Poly mode: history graph only.
            fixtureState.mode = 'poly';
            const poly = render(<TunerPanel deviceId={mockDeviceId} />);
            const polyRafCount = rafSpy.mock.calls.length;
            poly.unmount();
            rafSpy.mockClear();

            // Needle mode: history graph + the needle's own idle-draw loop.
            fixtureState.mode = 'needle';
            render(<TunerPanel deviceId={mockDeviceId} />);
            const needleRafCount = rafSpy.mock.calls.length;

            expect(needleRafCount).toBeGreaterThan(polyRafCount);
        } finally {
            fixtureState.mode = 'needle';
            rafSpy.mockRestore();
        }
    });

    // Fix 3: the needle canvas backs its buffer with physical (dpr-scaled) pixels so
    // it renders sharp on retina, like the strobe and history canvases.
    it('scales the needle canvas backing buffer by devicePixelRatio', () => {
        vi.stubGlobal('devicePixelRatio', 2);
        try {
            render(<TunerPanel deviceId={mockDeviceId} />);
            const canvas = screen.getByRole('img', { name: 'Needle tuner display' });
            // Logical 480x200 multiplied by dpr=2.
            expect(canvas).toHaveAttribute('width', '960');
            expect(canvas).toHaveAttribute('height', '400');
        } finally {
            vi.unstubAllGlobals();
        }
    });

    // Fix 4: a polite live region announces the read after the debounce settles.
    it('announces the current read through a debounced live region', () => {
        vi.useFakeTimers();
        try {
            render(<TunerPanel deviceId={mockDeviceId} />);

            const liveRegion = screen.getByRole('status');
            expect(liveRegion).toHaveAttribute('aria-live', 'polite');
            // A centered reading is announced after it settles.
            act(() => {
                vi.advanceTimersByTime(1000);
            });
            expect(liveRegion).toHaveTextContent('A4, center');
        } finally {
            vi.useRealTimers();
        }
    });

    it('clears stale announcements across reversal, uncertainty, idle and reacquisition', () => {
        vi.useFakeTimers();
        try {
            fixtureState.cents = 8;
            const view = render(<TunerPanel deviceId={mockDeviceId} />);
            const live = screen.getByRole('status');
            act(() => {
                vi.advanceTimersByTime(750);
            });
            expect(live).toHaveTextContent('A4, sharp 8 cents');
            fixtureState.cents = -8;
            view.rerender(<TunerPanel deviceId={mockDeviceId} />);
            expect(live).not.toHaveTextContent('sharp');
            act(() => {
                vi.advanceTimersByTime(750);
            });
            expect(live).toHaveTextContent('A4, flat 8 cents');
            fixtureState.confidence = 0.2;
            view.rerender(<TunerPanel deviceId={mockDeviceId} />);
            expect(live).toHaveTextContent('Pitch uncertain');
            fixtureState.active = false;
            view.rerender(<TunerPanel deviceId={mockDeviceId} />);
            expect(live).toHaveTextContent('Waiting for pitch');
            fixtureState.active = true;
            fixtureState.confidence = 0.9;
            fixtureState.cents = 0;
            view.rerender(<TunerPanel deviceId={mockDeviceId} />);
            expect(live).not.toHaveTextContent('flat');
            act(() => {
                vi.advanceTimersByTime(750);
            });
            expect(live).toHaveTextContent('A4, center');
        } finally {
            vi.useRealTimers();
        }
    });

    it('announces the stable direction during vibrato before its magnitude settles', () => {
        vi.useFakeTimers();
        try {
            fixtureState.cents = 8;
            const view = render(<TunerPanel deviceId={mockDeviceId} />);
            const live = screen.getByRole('status');
            act(() => {
                vi.advanceTimersByTime(500);
            });
            fixtureState.cents = 9;
            view.rerender(<TunerPanel deviceId={mockDeviceId} />);
            act(() => {
                vi.advanceTimersByTime(250);
            });
            expect(live).toHaveTextContent('A4, sharp');
            expect(live).not.toHaveTextContent('8 cents');
            act(() => {
                vi.advanceTimersByTime(500);
            });
            expect(live).toHaveTextContent('A4, sharp 9 cents');
        } finally {
            vi.useRealTimers();
        }
    });

    it.each([-2, -0, 2])('announces %s cents as center', (cents) => {
        vi.useFakeTimers();
        try {
            fixtureState.cents = cents;
            render(<TunerPanel deviceId={mockDeviceId} />);
            act(() => {
                vi.advanceTimersByTime(750);
            });
            expect(screen.getByRole('status')).toHaveTextContent('A4, center');
        } finally {
            vi.useRealTimers();
        }
    });

    it('shows finite low confidence while marking the pitch uncertain', () => {
        fixtureState.confidence = 0.2;
        render(<TunerPanel deviceId={mockDeviceId} />);
        expect(screen.getByText('Confidence').nextElementSibling).toHaveTextContent('20%');
        expect(screen.getByText('Pitch status').nextElementSibling).toHaveTextContent('Pitch uncertain');
    });

    it.each([
        { cents: -2.1, direction: 'flat' },
        { cents: 2.1, direction: 'sharp' },
    ])('announces $cents outside center as $direction', ({ cents, direction }) => {
        vi.useFakeTimers();
        try {
            fixtureState.cents = cents;
            render(<TunerPanel deviceId={mockDeviceId} />);
            act(() => {
                vi.advanceTimersByTime(750);
            });
            expect(screen.getByRole('status')).toHaveTextContent(`A4, ${direction}`);
        } finally {
            vi.useRealTimers();
        }
    });

    it('preserves poly readings while the mono reading is uncertain', () => {
        fixtureState.mode = 'poly';
        fixtureState.confidence = 0.2;
        fixtureState.polyStrings = [{ active: true, cents: 5, confidence: 0.9 }];
        try {
            render(<TunerPanel deviceId={mockDeviceId} />);
            expect(screen.getByTestId('tuner-poly-display')).toHaveTextContent('+5');
            expect(screen.getByText('Pitch status').nextElementSibling).toHaveTextContent('Pitch uncertain');
        } finally {
            fixtureState.polyStrings = [];
        }
    });

    it('clears a pending direction on reversal and reacquires after a fade', () => {
        vi.useFakeTimers();
        try {
            fixtureState.cents = 8;
            const view = render(<TunerPanel deviceId={mockDeviceId} />);
            const live = screen.getByRole('status');
            act(() => {
                vi.advanceTimersByTime(500);
            });
            fixtureState.cents = -8;
            view.rerender(<TunerPanel deviceId={mockDeviceId} />);
            act(() => {
                vi.advanceTimersByTime(250);
            });
            expect(live).not.toHaveTextContent('sharp');
            act(() => {
                vi.advanceTimersByTime(500);
            });
            expect(live).toHaveTextContent('flat 8 cents');
            fixtureState.confidence = 0.2;
            view.rerender(<TunerPanel deviceId={mockDeviceId} />);
            expect(live).toHaveTextContent('Pitch uncertain');
            fixtureState.confidence = 0.95;
            view.rerender(<TunerPanel deviceId={mockDeviceId} />);
            expect(live).not.toHaveTextContent('flat');
            act(() => {
                vi.advanceTimersByTime(750);
            });
            expect(live).toHaveTextContent('flat 8 cents');
        } finally {
            vi.useRealTimers();
        }
    });

    it('does not revive a previously settled magnitude during jitter', () => {
        vi.useFakeTimers();
        try {
            fixtureState.cents = 8;
            const view = render(<TunerPanel deviceId={mockDeviceId} />);
            const live = screen.getByRole('status');
            act(() => {
                vi.advanceTimersByTime(750);
            });
            expect(live).toHaveTextContent('sharp 8 cents');
            fixtureState.cents = 9;
            view.rerender(<TunerPanel deviceId={mockDeviceId} />);
            expect(live).toHaveTextContent('A4, sharp');
            expect(live).not.toHaveTextContent('8 cents');
            act(() => {
                vi.advanceTimersByTime(250);
            });
            fixtureState.cents = 8;
            view.rerender(<TunerPanel deviceId={mockDeviceId} />);
            expect(live).toHaveTextContent('A4, sharp');
            expect(live).not.toHaveTextContent('8 cents');
            act(() => {
                vi.advanceTimersByTime(750);
            });
            expect(live).toHaveTextContent('sharp 8 cents');
        } finally {
            vi.useRealTimers();
        }
    });

    it('keeps the settled summary text node during magnitude jitter', () => {
        vi.useFakeTimers();
        try {
            fixtureState.cents = 8;
            const view = render(<TunerPanel deviceId={mockDeviceId} />);
            const live = screen.getByRole('status');
            act(() => {
                vi.advanceTimersByTime(750);
            });
            fixtureState.cents = 9;
            view.rerender(<TunerPanel deviceId={mockDeviceId} />);
            const summaryNode = live.firstChild;
            expect(live).toHaveTextContent('A4, sharp');
            fixtureState.cents = 8;
            view.rerender(<TunerPanel deviceId={mockDeviceId} />);
            expect(live.firstChild).toBe(summaryNode);
            expect(live).toHaveTextContent('A4, sharp');
        } finally {
            vi.useRealTimers();
        }
    });

    it('stops the strobe when confidence falls below the detector floor', () => {
        const context = document.createElement('canvas').getContext('2d');
        if (!context) {
            throw new Error('Canvas test context unavailable');
        }
        const labels = vi.spyOn(context, 'fillText');
        const frames: FrameRequestCallback[] = [];
        const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
            frames.push(callback);
            return frames.length;
        });
        try {
            fixtureState.mode = 'strobe';
            fixtureState.cents = 8;
            const view = render(<TunerPanel deviceId={mockDeviceId} />);
            const draw = frames[0];
            if (!draw) {
                throw new Error('Strobe frame missing');
            }
            draw(0);
            expect(labels).not.toHaveBeenCalledWith('Waiting for signal...', expect.any(Number), expect.any(Number));
            fixtureState.confidence = Math.fround(0.3);
            view.rerender(<TunerPanel deviceId={mockDeviceId} />);
            draw(16);
            expect(labels).toHaveBeenCalledWith('Waiting for signal...', expect.any(Number), expect.any(Number));
        } finally {
            labels.mockRestore();
            raf.mockRestore();
        }
    });

    it('displays the default temperament as 12-TET (Standard)', () => {
        render(<TunerPanel deviceId={mockDeviceId} />);
        expect(screen.getByText('12-TET (Standard)')).toBeInTheDocument();
        expect(screen.getByText('Standard')).toBeInTheDocument();
    });

    it('displays active temperament when state.scaleName is populated', () => {
        fixtureState.scaleName = 'Werckmeister III';
        try {
            render(<TunerPanel deviceId={mockDeviceId} />);
            expect(screen.getByText('Werckmeister III')).toBeInTheDocument();
            expect(screen.getByText('Microtonal')).toBeInTheDocument();
        } finally {
            delete fixtureState.scaleName;
        }
    });

    it('triggers importTuningScale on file selection and clears error on success', async () => {
        vi.mocked(importTuningScale).mockResolvedValueOnce({ ok: false });
        const { container } = render(<TunerPanel deviceId={mockDeviceId} />);

        const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
        expect(fileInput).not.toBeNull();
        expect(fileInput).toHaveAttribute('accept', '.scl,.tun');

        // First trigger a failed import to seed an error
        const badFile = new File(['invalid'], 'invalid.scl', { type: 'text/plain' });
        await act(async () => {
            fireEvent.change(fileInput, { target: { files: [badFile] } });
        });

        expect(screen.getByRole('alert')).toHaveTextContent('Failed to import scale: invalid or unrepresentable file');

        // Now trigger a successful import and verify the error clears
        vi.mocked(importTuningScale).mockResolvedValueOnce({ ok: true, name: 'Just Intonation' });
        const validFile = new File(['! scl file\n12\n'], 'scale.scl', { type: 'text/plain' });
        await act(async () => {
            fireEvent.change(fileInput, { target: { files: [validFile] } });
        });

        expect(importTuningScale).toHaveBeenCalledWith(mockDeviceId, 'scala', '! scl file\n12\n');
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });

    it('displays role="alert" with error message when importTuningScale returns false', async () => {
        vi.mocked(importTuningScale).mockResolvedValue({ ok: false });
        const { container } = render(<TunerPanel deviceId={mockDeviceId} />);

        const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
        const file = new File(['bad content'], 'test.tun', { type: 'text/plain' });
        await act(async () => {
            fireEvent.change(fileInput, { target: { files: [file] } });
        });

        expect(importTuningScale).toHaveBeenCalledWith(mockDeviceId, 'tun', 'bad content');
        const alert = screen.getByRole('alert');
        expect(alert).toBeInTheDocument();
        expect(alert).toHaveTextContent(/failed to import scale/i);
    });

    it('displays role="alert" with error message when file reading fails', async () => {
        const { container } = render(<TunerPanel deviceId={mockDeviceId} />);

        const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
        const file = new File(['content'], 'test.scl', { type: 'text/plain' });
        vi.spyOn(file, 'text').mockRejectedValue(new Error('I/O error'));

        await act(async () => {
            fireEvent.change(fileInput, { target: { files: [file] } });
        });

        const alert = screen.getByRole('alert');
        expect(alert).toBeInTheDocument();
        expect(alert).toHaveTextContent('Failed to read scale file');
        expect(importTuningScale).not.toHaveBeenCalled();
    });
});
