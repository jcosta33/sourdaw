import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type GestureAuthority } from '#/components/daw/RotaryKnob';
import { useStoreSelector } from '#/infra/store/useStoreSelector';
import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

import { DEFAULT_A4_REFERENCE_HZ, MAX_A4_REFERENCE_HZ, MIN_A4_REFERENCE_HZ } from '../../../models/A4Reference';
import { getTunerState } from '../../../stores/tunerStore';
import { importTuningScale } from '../../../useCases/importTuningScale';
import { TunerPanel } from '../TunerPanel';

const {
    TUNER_STORE_SENTINEL,
    TRACK_STORE_SENTINEL,
    fixtureInstances,
    fixtureState,
    fixtureTrackState,
    knobProps,
    a4ControlMocks,
} = vi.hoisted(() => {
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
    const fixtureInstances: Record<string, typeof fixtureState> = { 'device-123': fixtureState };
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
    const a4ControlMocks = {
        connect: vi.fn(() => vi.fn()),
        change: vi.fn<(hz: number, isTransient?: boolean) => void>(),
        cancel: vi.fn(),
        gestureAuthority: {
            acquire: vi.fn(() => 1),
            isCurrent: vi.fn(() => true),
        },
    };
    return {
        TUNER_STORE_SENTINEL: { name: 'tunerStore' },
        TRACK_STORE_SENTINEL: { name: 'trackStore' },
        fixtureState,
        fixtureInstances,
        fixtureTrackState,
        knobProps: {
            last: null as {
                min: number;
                max: number;
                defaultValue: number;
                value: number;
                arcOrigin?: number;
                arcColor?: string;
                size?: string;
                gestureAuthority?: GestureAuthority;
            } | null,
        },
        a4ControlMocks,
    };
});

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

vi.mock('../../../useCases/createA4ReferenceControl', () => ({
    createA4ReferenceControl: vi.fn((_deviceId: string, show: (value: number | undefined) => void) => ({
        connect: a4ControlMocks.connect,
        gestureAuthority: a4ControlMocks.gestureAuthority,
        change: (hz: number, isTransient?: boolean) => {
            a4ControlMocks.change(hz, isTransient);
            show(isTransient ? hz : undefined);
        },
        cancel: () => {
            a4ControlMocks.cancel();
            show(undefined);
        },
    })),
}));

vi.mock('../../../useCases/importTuningScale', () => ({
    importTuningScale: vi.fn(),
}));

vi.mock('#/components/daw/RotaryKnob', () => ({
    RotaryKnob: ({
        value,
        onChange,
        min,
        max,
        defaultValue,
        arcOrigin,
        arcColor,
        size,
        gestureAuthority,
        onGestureCancel,
        'aria-label': ariaLabel,
    }: {
        value: number;
        onChange: (val: number, isTransient?: boolean) => void;
        min: number;
        max: number;
        defaultValue: number;
        arcOrigin?: number;
        arcColor?: string;
        size?: string;
        gestureAuthority?: GestureAuthority;
        onGestureCancel?: () => void;
        'aria-label'?: string;
    }) => {
        knobProps.last = {
            min,
            max,
            defaultValue,
            value,
            arcOrigin,
            arcColor,
            size,
            gestureAuthority,
        };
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
                <button type="button" data-testid="rotary-knob-cancel" onClick={() => onGestureCancel?.()}>
                    cancel
                </button>
            </>
        );
    },
}));

describe('TunerPanel', () => {
    const mockDeviceId = 'device-123';

    function queryNoteReadout(note: string): HTMLElement | null {
        return screen.queryByText(
            (_, element) => element?.tagName.toLowerCase() === 'text' && element.textContent === note
        );
    }

    beforeEach(() => {
        vi.clearAllMocks();
        delete fixtureState.scaleName;
        fixtureState.confidence = 0.95;
        fixtureState.frequency = 440;
        fixtureState.mode = 'needle';
        fixtureState.active = true;
        fixtureState.cents = 0;
        fixtureState.noteName = 'A';
        fixtureState.octave = 4;
        fixtureState.polyStrings = [];
    });

    it('renders the strobe half-circle dial with Waiting for pitch when inactive and full readout when active', () => {
        fixtureState.mode = 'strobe';
        fixtureState.active = false;
        fixtureState.confidence = 0;
        const view = render(<TunerPanel deviceId={mockDeviceId} />);

        expect(screen.getByTestId('tuner-strobe-display')).toHaveAttribute('aria-label', 'Strobe tuner display');
        expect(screen.getByText('Flat')).toBeInTheDocument();
        expect(screen.getByText('Sharp')).toBeInTheDocument();
        expect(screen.queryByText('1 s')).not.toBeInTheDocument();
        expect(screen.getAllByText('Waiting for pitch')).toHaveLength(3);
        expect(screen.getByText('Confidence 0%')).toBeInTheDocument();
        expect(queryNoteReadout('A4')).not.toBeInTheDocument();

        fixtureState.active = true;
        fixtureState.confidence = 0.95;
        fixtureState.cents = -5.6;
        fixtureState.frequency = 110.6;
        view.rerender(<TunerPanel deviceId={mockDeviceId} />);

        expect(screen.getByText('Tracking')).toBeInTheDocument();
        expect(queryNoteReadout('A4')).toBeInTheDocument();
        expect(screen.getByText('−5.6 ct')).toBeInTheDocument();
        expect(screen.getByText('110.6 Hz', { exact: false, selector: 'text' })).toBeInTheDocument();
        expect(screen.getByText('target 111.0 Hz')).toBeInTheDocument();
        expect(screen.getByText('Confidence 95%')).toBeInTheDocument();
    });

    it('should render without crashing', () => {
        render(<TunerPanel deviceId={mockDeviceId} />);
        expect(screen.getByRole('tabpanel')).toBeInTheDocument();
    });

    it('should render display mode tabs', () => {
        render(<TunerPanel deviceId={mockDeviceId} />);
        expect(screen.getByRole('tablist', { name: 'Display mode' })).toBeInTheDocument();
        expect(screen.getByRole('tab', { name: 'Needle' })).toBeInTheDocument();
        expect(screen.getByRole('tab', { name: 'Strobe' })).toBeInTheDocument();
        expect(screen.getByRole('tab', { name: 'Poly' })).toBeInTheDocument();
    });

    it('should render reference section with knob', () => {
        render(<TunerPanel deviceId={mockDeviceId} />);
        expect(screen.getByText('Concert A')).toBeInTheDocument();
        expect(screen.getByRole('spinbutton', { name: 'Concert A reference' })).toBeInTheDocument();
    });

    it('reads the reference off the device parameter row, not the descriptor default', () => {
        render(<TunerPanel deviceId={mockDeviceId} />);

        expect(screen.getAllByText('432 Hz').length).toBeGreaterThan(0);
        expect(screen.queryByText(`${DEFAULT_A4_REFERENCE_HZ} Hz`)).not.toBeInTheDocument();
    });

    it('falls back to the descriptor default for a device absent from the project', () => {
        render(<TunerPanel deviceId="missing-device" />);

        expect(screen.getAllByText(`${DEFAULT_A4_REFERENCE_HZ} Hz`).length).toBeGreaterThan(0);
        expect(screen.queryByText('432 Hz')).not.toBeInTheDocument();
    });

    it('routes a knob move to createA4ReferenceControl as a transient whole number of hertz', () => {
        render(<TunerPanel deviceId={mockDeviceId} />);

        fireEvent.change(screen.getByTestId('rotary-knob'), { target: { value: '415.6' } });

        expect(a4ControlMocks.change).toHaveBeenCalledWith(416, true);
    });

    it('commits a drag once, on release, and previews every move before it', () => {
        render(<TunerPanel deviceId={mockDeviceId} />);

        const knob = screen.getByTestId('rotary-knob');
        for (const hz of ['428', '421', '415']) {
            fireEvent.change(knob, { target: { value: hz } });
        }
        fireEvent.click(screen.getByTestId('rotary-knob-release'));

        expect(a4ControlMocks.change.mock.calls).toEqual([
            [428, true],
            [421, true],
            [415, true],
            [415, false],
        ]);
        expect(a4ControlMocks.change.mock.calls.filter((call) => call[1] === false)).toHaveLength(1);
    });

    it('shows the dragged reference while the gesture is still transient', () => {
        render(<TunerPanel deviceId={mockDeviceId} />);

        fireEvent.change(screen.getByTestId('rotary-knob'), { target: { value: '415' } });

        expect(screen.getAllByText('415 Hz').length).toBeGreaterThan(0);
        expect(screen.queryByText('432 Hz')).not.toBeInTheDocument();
    });

    it('hands the readout back to the device row once the gesture commits', () => {
        render(<TunerPanel deviceId={mockDeviceId} />);

        fireEvent.change(screen.getByTestId('rotary-knob'), { target: { value: '415' } });
        fireEvent.click(screen.getByTestId('rotary-knob-release'));

        expect(screen.getAllByText('432 Hz').length).toBeGreaterThan(0);
        expect(screen.queryByText('415 Hz')).not.toBeInTheDocument();
    });

    it('cancels the A4 gesture and clears preview when RotaryKnob triggers onGestureCancel', () => {
        render(<TunerPanel deviceId={mockDeviceId} />);

        fireEvent.change(screen.getByTestId('rotary-knob'), { target: { value: '415' } });
        expect(screen.getAllByText('415 Hz').length).toBeGreaterThan(0);

        fireEvent.click(screen.getByTestId('rotary-knob-cancel'));

        expect(a4ControlMocks.cancel).toHaveBeenCalledOnce();
        expect(screen.getAllByText('432 Hz').length).toBeGreaterThan(0);
    });

    it('sweeps the declared reference range and anchors the arc at 440 Hz', () => {
        render(<TunerPanel deviceId={mockDeviceId} />);

        expect(knobProps.last).toEqual({
            min: MIN_A4_REFERENCE_HZ,
            max: MAX_A4_REFERENCE_HZ,
            defaultValue: DEFAULT_A4_REFERENCE_HZ,
            value: 432,
            arcOrigin: DEFAULT_A4_REFERENCE_HZ,
            arcColor: 'var(--color-device-scoring)',
            size: 'panel-lg',
            gestureAuthority: a4ControlMocks.gestureAuthority,
        });
    });

    it('displays note, cents, frequency, target frequency, confidence, and Tracking when active', () => {
        render(<TunerPanel deviceId={mockDeviceId} />);
        expect(screen.getByText('Tracking')).toBeInTheDocument();
        expect(queryNoteReadout('A4')).toBeInTheDocument();
        expect(screen.getByText('+0.0 ct')).toBeInTheDocument();
        expect(screen.getByText('440.0 Hz', { exact: false, selector: 'text' })).toBeInTheDocument();
        expect(screen.getByText('target 440.0 Hz')).toBeInTheDocument();
        expect(screen.getByText('Confidence 95%')).toBeInTheDocument();
    });

    it('formats negative cents with Unicode minus and computes target Hz', () => {
        fixtureState.frequency = 110.6;
        fixtureState.cents = -5.6;
        render(<TunerPanel deviceId={mockDeviceId} />);

        expect(screen.getByText('−5.6 ct')).toBeInTheDocument();
        expect(screen.getByText(/110\.6 Hz/)).toBeInTheDocument();
        expect(screen.getByText('target 111.0 Hz')).toBeInTheDocument();
    });

    it.each([
        { cents: 0, expectedText: '+0.0 ct', expectedFill: 'var(--color-device-scoring)' },
        { cents: 6, expectedText: '+6.0 ct', expectedFill: 'var(--color-part-amber)' },
        { cents: -18, expectedText: '−18.0 ct', expectedFill: 'var(--color-part-red)' },
    ])('colors the hub cents readout $expectedText using $expectedFill', ({ cents, expectedText, expectedFill }) => {
        fixtureState.active = true;
        fixtureState.cents = cents;
        render(<TunerPanel deviceId={mockDeviceId} />);

        const centsReadout = screen.getByText(expectedText);
        expect(centsReadout).toHaveAttribute('fill', expectedFill);
    });

    it('shows Waiting for pitch in the header and hub when inactive', () => {
        fixtureState.active = false;
        fixtureState.confidence = 0;
        render(<TunerPanel deviceId={mockDeviceId} />);

        expect(screen.getAllByText('Waiting for pitch')).toHaveLength(3);
        expect(screen.getByText('Confidence 0%')).toBeInTheDocument();
        expect(queryNoteReadout('A4')).not.toBeInTheDocument();
        expect(screen.queryByText(/target /)).not.toBeInTheDocument();
    });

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
        expect(screen.getByRole('status')).toHaveTextContent('Pitch uncertain');
        expect(screen.getAllByText('Waiting for pitch')).toHaveLength(2);
        expect(queryNoteReadout('A4')).not.toBeInTheDocument();
        expect(screen.queryByText(/440\.0 Hz/)).not.toBeInTheDocument();
        view.unmount();
        fixtureState.frequency = 440;
    });

    it('shows an em dash for non-finite confidence', () => {
        fixtureState.confidence = Number.NaN;
        render(<TunerPanel deviceId={mockDeviceId} />);
        expect(screen.getByText('Confidence —')).toBeInTheDocument();
    });

    it('hides the needle when confidence falls to the detector floor', () => {
        const context = document.createElement('canvas').getContext('2d');
        if (!context) {
            throw new Error('Canvas test context unavailable');
        }
        const stroke = vi.spyOn(context, 'stroke');
        const frames: FrameRequestCallback[] = [];
        const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
            frames.push(callback);
            return frames.length;
        });
        try {
            const view = render(<TunerPanel deviceId={mockDeviceId} />);
            const draw = frames.at(-1);
            if (!draw) {
                throw new Error('Needle frame missing');
            }
            stroke.mockClear();
            draw(0);
            expect(stroke).toHaveBeenCalledTimes(2);
            stroke.mockClear();
            fixtureState.confidence = Math.fround(0.3);
            view.rerender(<TunerPanel deviceId={mockDeviceId} />);
            draw(16);
            expect(stroke).not.toHaveBeenCalled();
        } finally {
            stroke.mockRestore();
            raf.mockRestore();
        }
    });

    it('accepts confidence just above the detector floor', () => {
        fixtureState.confidence = Math.fround(0.30000004);
        render(<TunerPanel deviceId={mockDeviceId} />);
        expect(queryNoteReadout('A4')).toBeInTheDocument();
        expect(screen.getByText('440.0 Hz', { exact: false, selector: 'text' })).toBeInTheDocument();
    });

    it('clamps an above-range confidence to 100% on the confidence readout', () => {
        fixtureState.confidence = 1.2;
        render(<TunerPanel deviceId={mockDeviceId} />);
        expect(screen.getByText('Confidence 100%')).toBeInTheDocument();
        expect(screen.queryByText('Confidence 120%')).not.toBeInTheDocument();
    });

    it('clamps a below-range confidence to 0% on the confidence readout', () => {
        fixtureState.confidence = -0.5;
        render(<TunerPanel deviceId={mockDeviceId} />);
        expect(screen.getByText('Confidence 0%')).toBeInTheDocument();
        expect(screen.queryByText('Confidence -50%')).not.toBeInTheDocument();
    });

    it('should render guide legend', () => {
        render(<TunerPanel deviceId={mockDeviceId} />);
        expect(screen.getByText('Tight zone')).toBeInTheDocument();
        expect(screen.getByText('±2 ct')).toBeInTheDocument();
        expect(screen.getByText('Usable zone')).toBeInTheDocument();
        expect(screen.getByText('±10 ct')).toBeInTheDocument();
    });

    it('selects only this device instance from the tuner store', () => {
        render(<TunerPanel deviceId={mockDeviceId} />);

        const [storeArg, selector] = vi.mocked(useStoreSelector).mock.calls[0]!;
        expect(storeArg).toBe(TUNER_STORE_SENTINEL);
        expect(selector(fixtureInstances)).toBe(fixtureInstances[mockDeviceId]);
    });

    it('falls back to getTunerState for a device absent from the record', () => {
        render(<TunerPanel deviceId="missing-device" />);

        const selector = vi.mocked(useStoreSelector).mock.calls[0]![1];
        vi.mocked(getTunerState).mockClear();
        const selected = selector(fixtureInstances);

        expect(getTunerState).toHaveBeenCalledWith('missing-device');
        expect(selected).not.toBe(fixtureInstances[mockDeviceId]);
    });

    it('marks the active mode tab as selected and the others as not', () => {
        render(<TunerPanel deviceId={mockDeviceId} />);

        expect(screen.getByRole('tab', { name: 'Needle' })).toHaveAttribute('aria-selected', 'true');
        expect(screen.getByRole('tab', { name: 'Strobe' })).toHaveAttribute('aria-selected', 'false');
        expect(screen.getByRole('tab', { name: 'Poly' })).toHaveAttribute('aria-selected', 'false');
    });

    it('labels the needle canvas and renders dial scale labels and time rings', () => {
        render(<TunerPanel deviceId={mockDeviceId} />);

        expect(screen.getByRole('img', { name: 'Needle tuner display' })).toBeInTheDocument();
        for (const label of ['−40', '−30', '−20', '−10', '+10', '+20', '+30', '+40', 'Flat', 'Sharp']) {
            expect(screen.getByText(label)).toBeInTheDocument();
        }
        for (const ringLabel of ['1 s', '2 s', '3 s', '4 s']) {
            expect(screen.getByText(ringLabel)).toBeInTheDocument();
        }
    });

    it('drives the needle display from its own requestAnimationFrame loop', () => {
        const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1);
        try {
            fixtureState.mode = 'poly';
            const poly = render(<TunerPanel deviceId={mockDeviceId} />);
            const polyRafCount = rafSpy.mock.calls.length;
            poly.unmount();
            rafSpy.mockClear();

            fixtureState.mode = 'needle';
            render(<TunerPanel deviceId={mockDeviceId} />);
            const needleRafCount = rafSpy.mock.calls.length;

            expect(polyRafCount).toBe(1);
            expect(needleRafCount).toBeGreaterThan(polyRafCount);
        } finally {
            fixtureState.mode = 'needle';
            rafSpy.mockRestore();
        }
    });

    it('scales the needle canvas backing buffer by devicePixelRatio', () => {
        vi.stubGlobal('devicePixelRatio', 2);
        try {
            render(<TunerPanel deviceId={mockDeviceId} />);
            const canvas = screen.getByRole('img', { name: 'Needle tuner display' });
            expect(canvas).toHaveAttribute('width', '2336');
            expect(canvas).toHaveAttribute('height', '1168');
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('keeps needle history running inward by the clock when inactive and breaks on pauses', () => {
        const context = document.createElement('canvas').getContext('2d');
        if (!context) {
            throw new Error('Canvas test context unavailable');
        }
        const moveTo = vi.spyOn(context, 'moveTo');
        const lineTo = vi.spyOn(context, 'lineTo');
        let nextFrame: FrameRequestCallback | undefined;
        const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
            nextFrame = callback;
            return 1;
        });
        const frame = (time: number): void => {
            if (!nextFrame) {
                throw new Error('Needle frame missing');
            }
            nextFrame(time);
        };
        try {
            fixtureState.mode = 'needle';
            fixtureState.active = true;
            fixtureState.cents = 0;
            const view = render(<TunerPanel deviceId={mockDeviceId} />);
            frame(0);
            frame(16);

            fixtureState.active = false;
            view.rerender(<TunerPanel deviceId={mockDeviceId} />);
            moveTo.mockClear();
            lineTo.mockClear();
            frame(2500);

            expect(moveTo).toHaveBeenCalledTimes(1);
            expect(lineTo).toHaveBeenCalledTimes(1);
            const yAtHalfSpan = moveTo.mock.calls[0]?.[1];
            expect(yAtHalfSpan).toBeCloseTo(584 - (524 - (524 - 196) * 0.5), 0);
            view.unmount();
        } finally {
            fixtureState.active = true;
            raf.mockRestore();
            moveTo.mockRestore();
            lineTo.mockRestore();
        }
    });

    it('announces the current read through a debounced live region', () => {
        vi.useFakeTimers();
        try {
            render(<TunerPanel deviceId={mockDeviceId} />);

            const liveRegion = screen.getByRole('status');
            expect(liveRegion).toHaveAttribute('aria-live', 'polite');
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
        expect(screen.getByText('Confidence 20%')).toBeInTheDocument();
        expect(screen.getByRole('status')).toHaveTextContent('Pitch uncertain');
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
        render(<TunerPanel deviceId={mockDeviceId} />);
        expect(screen.getByTestId('tuner-poly-display')).toHaveTextContent('+5');
        expect(screen.getByRole('status')).toHaveTextContent('Pitch uncertain');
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
        const fill = vi.spyOn(context, 'fill');
        const frames: FrameRequestCallback[] = [];
        const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
            frames.push(callback);
            return frames.length;
        });
        try {
            fixtureState.mode = 'strobe';
            fixtureState.cents = 8;
            const view = render(<TunerPanel deviceId={mockDeviceId} />);
            const draw = frames.at(-1);
            if (!draw) {
                throw new Error('Strobe frame missing');
            }
            fill.mockClear();
            draw(0);
            expect(fill).toHaveBeenCalled();
            expect(queryNoteReadout('A4')).toBeInTheDocument();

            fill.mockClear();
            fixtureState.confidence = Math.fround(0.3);
            view.rerender(<TunerPanel deviceId={mockDeviceId} />);
            draw(16);
            expect(fill).not.toHaveBeenCalled();
            expect(screen.getAllByText('Waiting for pitch')).toHaveLength(2);
            expect(queryNoteReadout('A4')).not.toBeInTheDocument();
        } finally {
            fill.mockRestore();
            raf.mockRestore();
        }
    });

    it('keeps strobe bars static under prefers-reduced-motion while preserving readout and lock color', () => {
        document.documentElement.style.setProperty('--color-scoring-lock', '#83945c');
        resetResolvedTokenCache();
        const context = document.createElement('canvas').getContext('2d');
        if (!context) {
            throw new Error('Canvas test context unavailable');
        }
        const matchMediaSpy = vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({
            matches: query === '(prefers-reduced-motion: reduce)',
            media: query,
            onchange: null,
            addListener: vi.fn(),
            removeListener: vi.fn(),
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
            dispatchEvent: vi.fn(),
        }));
        const fillColors: Array<string | CanvasGradient | CanvasPattern> = [];
        const arc = vi.spyOn(context, 'arc');
        const fill = vi.spyOn(context, 'fill').mockImplementation(() => {
            fillColors.push(context.fillStyle);
        });
        const frames: FrameRequestCallback[] = [];
        const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
            frames.push(callback);
            return frames.length;
        });
        try {
            fixtureState.mode = 'strobe';
            fixtureState.active = true;
            fixtureState.cents = 0.5;
            render(<TunerPanel deviceId={mockDeviceId} />);
            const draw = frames.at(-1);
            if (!draw) {
                throw new Error('Strobe frame missing');
            }

            expect(queryNoteReadout('A4')).toBeInTheDocument();
            expect(screen.getByText('+0.5 ct')).toBeInTheDocument();

            arc.mockClear();
            fillColors.length = 0;
            draw(0);
            const firstFrameArcs = arc.mock.calls.map((call) => call.slice());
            expect(firstFrameArcs.length).toBeGreaterThan(0);
            expect(fillColors.every((color) => color === '#83945c')).toBe(true);

            arc.mockClear();
            fillColors.length = 0;
            draw(100);
            const secondFrameArcs = arc.mock.calls.map((call) => call.slice());
            expect(secondFrameArcs).toEqual(firstFrameArcs);
            expect(fillColors.every((color) => color === '#83945c')).toBe(true);
        } finally {
            matchMediaSpy.mockRestore();
            arc.mockRestore();
            fill.mockRestore();
            raf.mockRestore();
            document.documentElement.style.removeProperty('--color-scoring-lock');
            resetResolvedTokenCache();
        }
    });

    it('displays the default temperament as 12-TET with .scl or .tun hint', () => {
        render(<TunerPanel deviceId={mockDeviceId} />);
        expect(screen.getByText('12-TET')).toBeInTheDocument();
        expect(screen.getByText('.scl or .tun')).toBeInTheDocument();
        expect(screen.queryByText('Standard')).not.toBeInTheDocument();
        expect(screen.queryByText('Microtonal')).not.toBeInTheDocument();
    });

    it('displays active temperament when state.scaleName is populated with full-name tooltip', () => {
        fixtureState.scaleName = 'Werckmeister III';
        render(<TunerPanel deviceId={mockDeviceId} />);
        const scaleLabel = screen.getByText('Werckmeister III');
        expect(scaleLabel).toBeInTheDocument();
        expect(scaleLabel).toHaveAttribute('title', 'Werckmeister III');
        expect(screen.queryByText('Microtonal')).not.toBeInTheDocument();
    });

    it('triggers importTuningScale on file selection and swaps hint for alert on error', async () => {
        vi.mocked(importTuningScale).mockResolvedValueOnce({ ok: false });
        const { container } = render(<TunerPanel deviceId={mockDeviceId} />);

        const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
        expect(fileInput).not.toBeNull();
        expect(fileInput).toHaveAttribute('accept', '.scl,.tun');
        expect(screen.getByText('.scl or .tun')).toBeInTheDocument();

        const badFile = new File(['invalid'], 'invalid.scl', { type: 'text/plain' });
        await act(async () => {
            fireEvent.change(fileInput, { target: { files: [badFile] } });
        });

        expect(screen.getByRole('alert')).toHaveTextContent('Failed to import scale: invalid or unrepresentable file');
        expect(screen.queryByText('.scl or .tun')).not.toBeInTheDocument();

        vi.mocked(importTuningScale).mockResolvedValueOnce({ ok: true, name: 'Just Intonation' });
        const validFile = new File(['! scl file\n12\n'], 'scale.scl', { type: 'text/plain' });
        await act(async () => {
            fireEvent.change(fileInput, { target: { files: [validFile] } });
        });

        expect(importTuningScale).toHaveBeenCalledWith(mockDeviceId, 'scala', '! scl file\n12\n');
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
        expect(screen.getByText('.scl or .tun')).toBeInTheDocument();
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
