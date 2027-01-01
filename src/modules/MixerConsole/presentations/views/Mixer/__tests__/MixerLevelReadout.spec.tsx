import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { Fader } from '#/components/daw/Fader';
import { contrastRatio, readThemeToken, THEMES } from '#/styles/testing/themeTokens';

import { MixerLevelReadout } from '../MixerLevelReadout';

type SchedulerTick = (currentTime: DOMHighResTimeStamp, deltaMs: number) => void;

const mocks = vi.hoisted(() => ({
    getMasterPeakLevel: vi.fn<(frameTime?: number) => number | null>(() => 0),
    getTrackPeakLevel: vi.fn(() => 0),
    register: vi.fn<(id: string, callback: (currentTime: DOMHighResTimeStamp, deltaMs: number) => void) => void>(),
    unregister: vi.fn<(id: string) => void>(),
    scheduledTick: null as ((currentTime: DOMHighResTimeStamp, deltaMs: number) => void) | null,
}));

vi.mock('#/modules/AudioEngine/useCases', async () => {
    const actual = await vi.importActual<typeof import('#/modules/AudioEngine/useCases')>(
        '#/modules/AudioEngine/useCases'
    );

    return {
        ...actual,
        getMasterPeakLevel: mocks.getMasterPeakLevel,
        getTrackPeakLevel: mocks.getTrackPeakLevel,
    };
});

vi.mock('#/modules/Metering/presentations/views', () => ({
    LevelMeter: ({ trackId, side }: { trackId?: string | null; side?: 'left' | 'right' }) => (
        <div data-testid="level-meter" data-track-id={trackId ?? ''} data-side={side} />
    ),
}));

vi.mock('#/utils/DOM/AnimationScheduler', () => ({
    animationScheduler: {
        register: mocks.register.mockImplementation((_id: string, callback: SchedulerTick) => {
            mocks.scheduledTick = callback;
        }),
        unregister: mocks.unregister,
    },
}));

const getPeakColumn = () => screen.getByTitle(/^Peak /);
const getPeakControl = () => screen.getByRole('button', { name: 'Reset peak on Kick' });
const queryClearMark = () => screen.queryByRole('button', { name: 'Clear clipping on Kick' });
const tick = (time = 0): void => {
    act(() => mocks.scheduledTick!(time, 16));
};
const gainSlider = <div role="slider" aria-label="Gain" aria-valuenow={0} tabIndex={0} />;

type HorizontalSpan = {
    left: number;
    right: number;
};

type MeterHitGeometry = {
    faderRoot: HorizontalSpan;
    faderCap: HorizontalSpan;
    meterColumn: HorizontalSpan;
    reset: HorizontalSpan;
    clear: HorizontalSpan;
    clipMark: HorizontalSpan;
    resetWidth: number;
    clearWidth: number;
    clearHeight: number;
};

const FIXED_WIDTH_TOKENS: Record<string, number> = {
    'w-3': 12,
    'w-5': 20,
    'w-6': 24,
    'w-8': 32,
    'size-6': 24,
};

const FIXED_HEIGHT_TOKENS: Record<string, number> = {
    'h-6': 24,
    'h-10': 40,
    'size-6': 24,
};

const getTokens = (element: Element): string[] => element.className.split(/\s+/).filter((token) => token.length > 0);

const parsePxBracket = (value: string): number => {
    const match = /^\[(-?\d+(?:\.\d+)?)px\]$/.exec(value);
    if (!match?.[1]) {
        throw new Error(`Unrecognized pixel value token: ${value}`);
    }
    return Number(match[1]);
};

const parseWidthPx = (element: Element): number => {
    let width: number | null = null;
    for (const token of getTokens(element)) {
        if (!/^(?:w|size)-/.test(token)) {
            continue;
        }
        const fixed = FIXED_WIDTH_TOKENS[token];
        if (fixed !== undefined) {
            width = fixed;
            continue;
        }
        const bracketMatch = /^(?:w|size)-(\[.+\])$/.exec(token);
        if (bracketMatch?.[1]) {
            width = parsePxBracket(bracketMatch[1]);
            continue;
        }
        throw new Error(`Unrecognized width token: ${token}`);
    }
    if (width === null) {
        throw new Error(`Missing width token on element: ${element.className}`);
    }
    return width;
};

const parseHeightPx = (element: Element): number => {
    let height: number | null = null;
    for (const token of getTokens(element)) {
        if (!/^(?:h|size)-/.test(token)) {
            continue;
        }
        const fixed = FIXED_HEIGHT_TOKENS[token];
        if (fixed !== undefined) {
            height = fixed;
            continue;
        }
        const bracketMatch = /^(?:h|size)-(\[.+\])$/.exec(token);
        if (bracketMatch?.[1]) {
            height = parsePxBracket(bracketMatch[1]);
            continue;
        }
        throw new Error(`Unrecognized height token: ${token}`);
    }
    if (height === null) {
        throw new Error(`Missing height token on element: ${element.className}`);
    }
    return height;
};

const parseGapPx = (element: Element): number => {
    let gap: number | null = null;
    for (const token of getTokens(element)) {
        if (!/^gap-/.test(token)) {
            continue;
        }
        if (token === 'gap-0') {
            gap = 0;
            continue;
        }
        const bracketMatch = /^gap-(\[.+\])$/.exec(token);
        if (bracketMatch?.[1]) {
            gap = parsePxBracket(bracketMatch[1]);
            continue;
        }
        throw new Error(`Unrecognized gap token: ${token}`);
    }
    if (gap === null) {
        throw new Error(`Missing gap token on element: ${element.className}`);
    }
    return gap;
};

const parseHorizontalOffset = (element: Element, parentWidth: number): { mode: 'center' | 'parent'; left: number } => {
    let mode: 'center' | 'parent' | null = null;
    let baseLeft: number | null = null;
    let marginLeft = 0;

    for (const token of getTokens(element)) {
        if (!/^-?(?:left|right|ml|mr|inset-x|translate-x)-/.test(token)) {
            continue;
        }
        if (token === 'left-1/2') {
            mode = 'parent';
            baseLeft = parentWidth / 2;
            continue;
        }
        if (token === '-left-1') {
            mode = 'parent';
            baseLeft = -4;
            continue;
        }
        if (token === '-ml-4') {
            marginLeft = -16;
            continue;
        }
        const centerMatch = /^left-\[calc\(50%\+(-?\d+(?:\.\d+)?)px\)\]$/.exec(token);
        if (centerMatch?.[1]) {
            mode = 'center';
            baseLeft = Number(centerMatch[1]);
            continue;
        }
        const pxMatch = /^left-(\[.+\])$/.exec(token);
        if (pxMatch?.[1]) {
            mode = 'parent';
            baseLeft = parsePxBracket(pxMatch[1]);
            continue;
        }
        throw new Error(`Unrecognized horizontal offset token: ${token}`);
    }

    if (mode === null || baseLeft === null) {
        throw new Error(`Missing horizontal offset token on element: ${element.className}`);
    }
    return { mode, left: baseLeft + marginLeft };
};

const resolveParentOffsetLeft = (
    offset: { mode: 'center' | 'parent'; left: number },
    parentWidth: number
): number => {
    return offset.mode === 'center' ? parentWidth / 2 + offset.left : offset.left;
};

const measureMeterHitGeometry = (channelName: string): MeterHitGeometry => {
    const resetEl = screen.getByRole('button', { name: `Reset peak on ${channelName}` });
    const clearEl = screen.getByRole('button', { name: `Clear clipping on ${channelName}` });
    const clipMarkEl = clearEl.firstElementChild;
    const rowEl = resetEl.parentElement;
    if (!rowEl || !clipMarkEl) {
        throw new Error('Expected readout row and clip mark elements to be mounted');
    }

    const faderRootEl = rowEl.children[0];
    const meterColumnEl = rowEl.children[1];
    const faderControlEl = faderRootEl?.firstElementChild;
    const faderCapEl = faderRootEl?.querySelector('[data-role="fader-cap"]');
    if (!faderRootEl || !meterColumnEl || !faderControlEl || !faderCapEl) {
        throw new Error('Expected fader root, fader control, fader cap, and meter column elements');
    }

    expect(rowEl).toHaveClass('justify-center');
    expect(faderControlEl).toHaveClass('self-stretch');

    const faderRootWidth = parseWidthPx(faderRootEl);
    const meterWidth = parseWidthPx(meterColumnEl);
    const gap = parseGapPx(rowEl);
    const groupWidth = faderRootWidth + gap + meterWidth;
    const groupLeft = -groupWidth / 2;

    const faderRoot: HorizontalSpan = { left: groupLeft, right: groupLeft + faderRootWidth };
    const meterColumn: HorizontalSpan = { left: faderRoot.right + gap, right: groupLeft + groupWidth };

    const capOffset = parseHorizontalOffset(faderCapEl, faderRootWidth);
    const capWidth = parseWidthPx(faderCapEl);
    const faderCapLeft = faderRoot.left + resolveParentOffsetLeft(capOffset, faderRootWidth);
    const faderCap: HorizontalSpan = { left: faderCapLeft, right: faderCapLeft + capWidth };

    const resetOffset = parseHorizontalOffset(resetEl, 0);
    if (resetOffset.mode !== 'center') {
        throw new Error(`Expected center-relative offset on Reset peak button: ${resetEl.className}`);
    }
    const resetWidth = parseWidthPx(resetEl);
    const reset: HorizontalSpan = { left: resetOffset.left, right: resetOffset.left + resetWidth };

    const clearOffset = parseHorizontalOffset(clearEl, meterWidth);
    const clearWidth = parseWidthPx(clearEl);
    const clearHeight = parseHeightPx(clearEl);
    const clearLeft = meterColumn.left + resolveParentOffsetLeft(clearOffset, meterWidth);
    const clear: HorizontalSpan = { left: clearLeft, right: clearLeft + clearWidth };

    const clipMarkOffset = parseHorizontalOffset(clipMarkEl, clearWidth);
    const clipMarkWidth = parseWidthPx(clipMarkEl);
    const clipMarkLeft = clear.left + resolveParentOffsetLeft(clipMarkOffset, clearWidth);
    const clipMark: HorizontalSpan = { left: clipMarkLeft, right: clipMarkLeft + clipMarkWidth };

    return {
        faderRoot,
        faderCap,
        meterColumn,
        reset,
        clear,
        clipMark,
        resetWidth,
        clearWidth,
        clearHeight,
    };
};

describe('MixerLevelReadout', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getMasterPeakLevel.mockReturnValue(0);
        mocks.getTrackPeakLevel.mockReturnValue(0);
        mocks.scheduledTick = null;
    });

    it('renders the supplied control and value nodes plus a meter bound to the track', () => {
        render(
            <MixerLevelReadout
                channelName="Kick"
                trackId="track-1"
                control={<button type="button">Gain</button>}
                value="0.0 dB"
            />
        );

        expect(screen.getByRole('button', { name: 'Gain' })).toBeInTheDocument();
        expect(screen.getByText('0.0 dB')).toBeInTheDocument();
        expect(screen.getByTestId('level-meter')).toHaveAttribute('data-track-id', 'track-1');
    });

    it('registers a peak tick on mount and unregisters the same id on unmount', () => {
        const { unmount } = render(
            <MixerLevelReadout channelName="Kick" trackId="track-1" control={null} value={null} />
        );

        expect(mocks.register).toHaveBeenCalledTimes(1);
        const call = mocks.register.mock.calls[0];
        if (!call) {
            throw new Error('animationScheduler.register was not called');
        }
        const [id] = call;
        expect(id).toMatch(/^peak-readout-/);

        unmount();
        expect(mocks.unregister).toHaveBeenCalledWith(id);
    });

    it('reads the bound track peak and keeps the loudest level observed, in dB', () => {
        mocks.getTrackPeakLevel.mockReturnValue(0.5);
        render(<MixerLevelReadout channelName="Kick" trackId="track-1" control={null} value={null} />);

        tick();
        expect(mocks.getTrackPeakLevel).toHaveBeenCalledWith('track-1', 0);
        expect(mocks.getMasterPeakLevel).not.toHaveBeenCalled();
        expect(getPeakColumn()).toHaveAttribute('title', 'Peak −6.0 dB. Click to reset');

        // A quieter follow-up sample must not pull a held peak back down.
        mocks.getTrackPeakLevel.mockReturnValue(0.1);
        tick();
        expect(getPeakColumn()).toHaveAttribute('title', 'Peak −6.0 dB. Click to reset');
    });

    it('exposes the held peak on a focusable reset button', () => {
        mocks.getTrackPeakLevel.mockReturnValue(0.5);
        render(<MixerLevelReadout channelName="Kick" trackId="track-1" control={gainSlider} value="0.0 dB" />);

        tick();
        const control = getPeakControl();

        expect(control.tagName).toBe('BUTTON');
        expect(control).toBeEnabled();
        expect(control.tabIndex).toBe(0);
        expect(control).toHaveAccessibleName('Reset peak on Kick');
        expect(control).toHaveAttribute('title', 'Peak −6.0 dB. Click to reset');
        expect(control).toHaveAccessibleDescription('Peak −6.0 dB. Click to reset');
        expect(getPeakColumn()).toBe(control);

        control.focus();
        expect(control).toHaveFocus();
    });

    it('falls back to the master peak level when no track is bound', () => {
        mocks.getMasterPeakLevel.mockReturnValue(1);
        render(<MixerLevelReadout channelName="Kick" trackId={null} control={null} value={null} />);

        tick();
        expect(mocks.getMasterPeakLevel).toHaveBeenCalledExactlyOnceWith(0);
        expect(mocks.getTrackPeakLevel).not.toHaveBeenCalled();
        expect(getPeakColumn()).toHaveAttribute('title', 'Peak 0.0 dB. Click to reset');
        expect(getPeakControl()).toHaveAccessibleDescription('Peak 0.0 dB. Click to reset');
    });

    it('stands one clip mark and one peak reset over the two sides of the master bus', () => {
        mocks.getMasterPeakLevel.mockReturnValue(1.5);
        render(<MixerLevelReadout channelName="Master" trackId={null} control={null} value="0.0 dB" />);

        tick();

        expect(screen.getAllByTestId('level-meter').map((meter) => meter.dataset.side)).toEqual(['left', 'right']);
        expect(screen.getAllByRole('button', { name: 'Clear clipping on Master' })).toHaveLength(1);
        expect(screen.getAllByRole('button', { name: 'Reset peak on Master' })).toHaveLength(1);
    });

    // getMasterPeakLevel() returns null when the engine has no metering tap in the
    // master chain. "-∞" is the readout for a bus that was measured and found
    // silent, so printing it here claims a measurement nobody took.
    it('reads "n/a" for the master bus when the level is unavailable', () => {
        mocks.getMasterPeakLevel.mockReturnValue(null);
        render(<MixerLevelReadout channelName="Kick" trackId={null} control={null} value={null} />);

        tick();

        expect(getPeakColumn()).toHaveAttribute('title', 'Peak n/a');
        expect(getPeakControl()).toHaveAccessibleDescription('Peak n/a');
    });

    it('drops a previously held peak and its clip mark once the master meter tap goes away', () => {
        mocks.getMasterPeakLevel.mockReturnValue(1.5);
        render(<MixerLevelReadout channelName="Kick" trackId={null} control={null} value="0.0 dB" />);
        tick();
        expect(queryClearMark()).toBeInTheDocument();

        mocks.getMasterPeakLevel.mockReturnValue(null);
        tick(16);

        expect(getPeakColumn()).toHaveAttribute('title', 'Peak n/a');
        expect(getPeakControl()).toHaveAccessibleDescription('Peak n/a');
        expect(queryClearMark()).not.toBeInTheDocument();
        expect(screen.getByText('0.0 dB')).toBeInTheDocument();

        // Recovery is driven at genuine silence because that is the case the -60 dB
        // floor hides: a hold parked at MIN_DB never loses the `db > max` comparison.
        mocks.getMasterPeakLevel.mockReturnValue(0);
        tick(32);

        expect(getPeakColumn()).toHaveAttribute('title', 'Peak −∞ dB. Click to reset');
        expect(getPeakControl()).toHaveAccessibleDescription('Peak −∞ dB. Click to reset');
    });

    it('reads "n/a" before the first tick, not a dB value', () => {
        render(<MixerLevelReadout channelName="Kick" trackId="track-1" control={null} value={null} />);

        expect(getPeakColumn()).toHaveAttribute('title', 'Peak n/a');
        expect(getPeakControl()).toHaveAccessibleDescription('Peak n/a');
    });

    it('writes a real reading on the first tick even when the track is silent', () => {
        // Guards the mount-time latch: the hold must start below MIN_DB.
        render(<MixerLevelReadout channelName="Kick" trackId="track-1" control={null} value={null} />);

        tick();

        expect(getPeakColumn()).toHaveAttribute('title', 'Peak −∞ dB. Click to reset');
        expect(getPeakControl()).toHaveAccessibleDescription('Peak −∞ dB. Click to reset');
    });

    it('shows no clip mark or status at exactly 0.0 dB', () => {
        mocks.getTrackPeakLevel.mockReturnValue(1);
        render(<MixerLevelReadout channelName="Kick" trackId="track-1" control={null} value="0.0 dB" />);

        tick();

        expect(queryClearMark()).not.toBeInTheDocument();
        expect(screen.getByText('0.0 dB')).toBeInTheDocument();
        expect(screen.getByRole('status')).toBeEmptyDOMElement();
    });

    it('marks a real sub-0.05 dB over and shows the rounded +0.0 over readout', () => {
        mocks.getTrackPeakLevel.mockReturnValue(1.004);
        render(<MixerLevelReadout channelName="Kick" trackId="track-1" control={null} value="0.0 dB" />);

        tick();

        expect(queryClearMark()).toBeInTheDocument();
        expect(screen.getByText('+0.0 over')).toHaveClass('text-state-danger');
        expect(screen.queryByText('0.0 dB')).not.toBeInTheDocument();
        expect(screen.getByRole('status')).toHaveTextContent('Kick clipped');
    });

    it('separates the clip mark from the filled meter in both themes', () => {
        mocks.getTrackPeakLevel.mockReturnValue(1.5);
        render(<MixerLevelReadout channelName="Kick" trackId="track-1" control={null} value="0.0 dB" />);

        tick();

        const mark = screen.getByRole('button', { name: 'Clear clipping on Kick' }).firstElementChild;
        expect(mark).toHaveClass('size-[7px]', 'bg-(--color-meter-clip-mark)', 'border', 'border-(--color-bg-well)');

        for (const theme of THEMES) {
            const well = readThemeToken(theme, '--color-bg-well');
            const clipFill = readThemeToken(theme, '--color-meter-clip');

            expect(contrastRatio(well, clipFill), theme).toBeGreaterThanOrEqual(3);
        }
    });

    it('replaces the value with the over, in the error colour, and clears both on a meter click', () => {
        mocks.getTrackPeakLevel.mockReturnValue(1.5);
        render(<MixerLevelReadout channelName="Kick" trackId="track-1" control={null} value="0.0 dB" />);

        tick();
        expect(screen.getByText('+3.5 over')).toHaveClass('text-state-danger');
        expect(screen.queryByText('0.0 dB')).not.toBeInTheDocument();
        expect(screen.getByRole('status')).toHaveTextContent('Kick clipped');

        fireEvent.click(getPeakColumn());

        expect(queryClearMark()).not.toBeInTheDocument();
        expect(screen.getByText('0.0 dB')).toBeInTheDocument();
        expect(getPeakColumn()).toHaveAttribute('title', 'Peak −∞ dB. Click to reset');
        expect(getPeakControl()).toHaveAccessibleDescription('Peak −∞ dB. Click to reset');
    });

    it('clears from the clip mark and moves focus to the gain slider', () => {
        mocks.getTrackPeakLevel.mockReturnValue(1.5);
        render(<MixerLevelReadout channelName="Kick" trackId="track-1" control={gainSlider} value="0.0 dB" />);
        tick();
        const mark = screen.getByRole('button', { name: 'Clear clipping on Kick' });
        mark.focus();

        fireEvent.click(mark);

        expect(mark).not.toBeInTheDocument();
        expect(screen.getByRole('slider', { name: 'Gain' })).toHaveFocus();
        expect(getPeakColumn()).toHaveAttribute('title', 'Peak −∞ dB. Click to reset');
        expect(getPeakControl()).toHaveAccessibleDescription('Peak −∞ dB. Click to reset');
    });

    it('reads an infinite peak as "+∞ over", and clearing it lets the next level through', () => {
        mocks.getTrackPeakLevel.mockReturnValue(Number.POSITIVE_INFINITY);
        render(<MixerLevelReadout channelName="Kick" trackId="track-1" control={null} value="0.0 dB" />);

        tick();
        expect(screen.getByText('+∞ over')).toBeInTheDocument();
        expect(getPeakColumn()).toHaveAttribute('title', 'Peak +∞ dB. Click to reset');
        expect(getPeakControl()).toHaveAccessibleDescription('Peak +∞ dB. Click to reset');

        mocks.getTrackPeakLevel.mockReturnValue(0.5);
        fireEvent.click(getPeakColumn());
        tick(16);
        expect(getPeakColumn()).toHaveAttribute('title', 'Peak −6.0 dB. Click to reset');
        expect(getPeakControl()).toHaveAccessibleDescription('Peak −6.0 dB. Click to reset');
    });

    it('drops the word “over” on a normal strip when a mark stands before a clipped value', () => {
        mocks.getTrackPeakLevel.mockReturnValue(10 ** (3.5 / 20));
        render(
            <MixerLevelReadout
                channelName="Kick"
                trackId="track-1"
                control={null}
                value="0.0"
                marks={<button type="button">Disarm</button>}
            />
        );

        tick();

        expect(screen.getByText('+3.5')).toHaveClass('text-state-danger', 'whitespace-nowrap');
        expect(screen.queryByText(/over/)).not.toBeInTheDocument();
        expect(screen.getByRole('status')).toHaveTextContent('Kick clipped');
    });

    it('drops the word “over” on a normal strip when a key stands beside a clipped value', () => {
        mocks.getTrackPeakLevel.mockReturnValue(10 ** (3.5 / 20));
        render(
            <MixerLevelReadout
                channelName="Kick"
                trackId="track-1"
                control={null}
                value="0.0"
                besideKey={<button type="button">Disarm</button>}
            />
        );

        tick();

        expect(screen.getByText('+3.5')).toHaveClass('text-state-danger');
        expect(screen.queryByText(/over/)).not.toBeInTheDocument();
    });

    it('keeps the word “over” on a wide strip with a mark and drops it again on a narrow strip', () => {
        mocks.getTrackPeakLevel.mockReturnValue(10 ** (3.5 / 20));
        const marks = <button type="button">Disarm</button>;
        const { rerender } = render(
            <MixerLevelReadout channelName="Kick" trackId="track-1" control={null} value="0.0" marks={marks} wide />
        );

        tick();

        expect(queryClearMark()).toBeInTheDocument();
        expect(screen.getByText('+3.5 over')).toHaveClass('text-state-danger');
        expect(screen.getByRole('button', { name: 'Disarm' })).toBeInTheDocument();
        expect(screen.getByRole('status')).toHaveTextContent('Kick clipped');

        rerender(
            <MixerLevelReadout channelName="Kick" trackId="track-1" control={null} value="0.0" marks={marks} narrow />
        );

        expect(screen.getByText('+3.5')).toHaveClass('text-state-danger');
        expect(screen.queryByText(/over/)).not.toBeInTheDocument();
    });

    it('drops the word “over” on a narrow strip', () => {
        mocks.getTrackPeakLevel.mockReturnValue(10 ** (3.5 / 20));
        render(<MixerLevelReadout channelName="Kick" trackId="track-1" control={null} value="0.0" narrow />);

        tick();

        expect(screen.getByText('+3.5')).toBeInTheDocument();
        expect(screen.queryByText(/over/)).not.toBeInTheDocument();
    });

    it('applies clusterClassName to the cluster and valueSize to the value text', () => {
        render(
            <MixerLevelReadout
                channelName="Master"
                trackId={null}
                control={null}
                value="1.0 dB"
                clusterClassName="my-cluster"
                valueSize="sm"
            />
        );

        expect(getPeakColumn().parentElement).toHaveClass('my-cluster');
        // Both sizes are 11px text; the small one has the tighter line.
        expect(screen.getByText('1.0 dB')).toHaveClass('text-[11px]', 'leading-[13.5px]');
    });

    it.each([
        {
            label: 'regular narrow',
            trackId: 'track-1',
            narrow: true,
            wide: false,
            stripMainHalfWidth: 31.5,
            expectedWidth: 18,
        },
        {
            label: 'regular normal',
            trackId: 'track-1',
            narrow: false,
            wide: false,
            stripMainHalfWidth: 37.5,
            expectedWidth: 24,
        },
        {
            label: 'regular wide',
            trackId: 'track-1',
            narrow: false,
            wide: true,
            stripMainHalfWidth: 53.5,
            expectedWidth: 24,
        },
        {
            label: 'master with narrow=false',
            trackId: null,
            narrow: false,
            wide: false,
            stripMainHalfWidth: 47.5,
            expectedWidth: 24,
        },
        {
            label: 'master with narrow=true',
            trackId: null,
            narrow: true,
            wide: false,
            stripMainHalfWidth: 47.5,
            expectedWidth: 24,
        },
    ])(
        'keeps reset and clip-clear targets clear of the fader and inside the strip on $label',
        ({ trackId, narrow, wide, stripMainHalfWidth, expectedWidth }) => {
            const channelName = trackId === null ? 'Master' : 'Kick';
            if (trackId === null) {
                mocks.getMasterPeakLevel.mockReturnValue(1.5);
            } else {
                mocks.getTrackPeakLevel.mockReturnValue(1.5);
            }

            render(
                <MixerLevelReadout
                    channelName={channelName}
                    trackId={trackId}
                    control={<Fader value={0.5} onChange={vi.fn()} height="fill" valueScale="gain" min={0} max={2} />}
                    value="0.0 dB"
                    narrow={narrow}
                    wide={wide}
                />
            );

            tick();

            const geometry = measureMeterHitGeometry(channelName);

            expect(geometry.reset.left).toBeGreaterThanOrEqual(geometry.faderRoot.right + 1);
            expect(geometry.clear.left).toBeGreaterThanOrEqual(geometry.faderRoot.right + 1);
            expect(geometry.reset.left).toBeGreaterThanOrEqual(geometry.faderCap.right + 2);
            expect(geometry.clear.left).toBeGreaterThanOrEqual(geometry.faderCap.right + 2);

            expect(geometry.reset.left).toBeLessThanOrEqual(geometry.meterColumn.left);
            expect(geometry.reset.right).toBeGreaterThanOrEqual(geometry.meterColumn.right);
            expect(geometry.reset.left).toBeLessThanOrEqual(geometry.clipMark.left);
            expect(geometry.reset.right).toBeGreaterThanOrEqual(geometry.clipMark.right);

            expect(geometry.clear.left).toBeLessThanOrEqual(geometry.clipMark.left);
            expect(geometry.clear.right).toBeGreaterThanOrEqual(geometry.clipMark.right);
            expect(geometry.clipMark).toEqual({ left: 16, right: 23 });

            expect(geometry.resetWidth).toBe(expectedWidth);
            expect(geometry.clearWidth).toBe(expectedWidth);
            expect(geometry.clearHeight).toBe(24);

            expect(geometry.reset.right).toBeLessThanOrEqual(stripMainHalfWidth);
            expect(geometry.clear.right).toBeLessThanOrEqual(stripMainHalfWidth);
        }
    );
});
