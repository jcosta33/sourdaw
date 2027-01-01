import { act, render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { CLIP_COLOR_SWATCHES } from '#/components/daw/colorPresets';
import { timeSignatureMapStore } from '#/modules/Transport/stores';
import { dbToGain } from '#/utils/audioLevelLaw';

import { ClipInspector } from '../ClipInspector';

vi.mock('#/components/daw/DawCompactCheckbox', () => ({
    DawCompactCheckbox: ({
        checked,
        onChange,
        id,
        'aria-label': ariaLabel,
    }: {
        checked?: boolean;
        onChange?: (e: { target: { checked: boolean } }) => void;
        id?: string;
        'aria-label'?: string;
    }) => <input type="checkbox" id={id} checked={checked} onChange={onChange} aria-label={ariaLabel} />,
}));

vi.mock('#/components/daw/DawCompactInput', () => ({
    DawCompactInput: ({
        value,
        onChange,
        onBlur,
        onKeyDown,
        size,
        className,
        'aria-label': ariaLabel,
        autoFocus,
    }: {
        value: string;
        onChange: (e: { target: { value: string } }) => void;
        onBlur?: () => void;
        onKeyDown?: (e: { key: string }) => void;
        size: string;
        className?: string;
        'aria-label'?: string;
        autoFocus?: boolean;
    }) => (
        <input
            type="text"
            value={value}
            onChange={onChange}
            onBlur={onBlur}
            onKeyDown={onKeyDown}
            className={className}
            aria-label={ariaLabel}
            autoFocus={autoFocus}
            data-size={size}
        />
    ),
}));

vi.mock('#/components/daw/DawCompactSelect', () => ({
    DawCompactSelect: ({
        value,
        onChange,
        id,
        size,
        align,
        className,
        children,
    }: {
        value: string;
        onChange: (e: { target: { value: string } }) => void;
        id: string;
        size: string;
        align?: string;
        className?: string;
        children: React.ReactNode;
    }) => (
        <select id={id} value={value} onChange={onChange} data-size={size} data-align={align} className={className}>
            {children}
        </select>
    ),
}));

vi.mock('#/components/daw/DawHeaderBand', () => ({
    DawHeaderBand: ({ title, compact, className }: { title: string; compact?: boolean; className?: string }) => (
        <div className={className} data-compact={compact}>
            {title}
        </div>
    ),
}));

vi.mock('#/components/daw/DawReadoutRow', () => ({
    DawReadoutRow: ({
        label,
        value,
        labelClassName,
        valueClassName,
        title,
    }: {
        label: string;
        value: string;
        labelClassName?: string;
        valueClassName?: string;
        title?: string;
    }) => (
        <div title={title}>
            <span className={labelClassName}>{label}</span>
            <span className={valueClassName}>{value}</span>
        </div>
    ),
}));

vi.mock('#/components/ui/slider', () => ({
    Slider: ({
        value,
        onValueChange,
        onValueCommit,
        min,
        max,
        step,
        'aria-label': ariaLabel,
    }: {
        value: number[];
        onValueChange: (v: number[]) => void;
        onValueCommit?: (v: number[]) => void;
        min?: number;
        max?: number;
        step?: number;
        'aria-label'?: string;
    }) => (
        <input
            type="range"
            value={value[0]}
            min={min}
            max={max}
            step={step}
            aria-label={ariaLabel}
            onChange={(event) => onValueChange([Number(event.target.value)])}
            onBlur={(event) => onValueCommit?.([Number(event.target.value)])}
        />
    ),
}));

vi.mock('#/components/ui/separator', () => ({
    Separator: () => <hr />,
}));

vi.mock('../../../components/Inspector/ControlHeader', () => ({
    ControlHeader: ({
        label,
        value,
        valueClassName,
        className,
    }: {
        label: string;
        value?: string;
        valueClassName?: string;
        className?: string;
    }) => (
        <div className={className}>
            <span>{label}</span>
            {value && <span className={valueClassName}>{value}</span>}
        </div>
    ),
}));

vi.mock('../../../components/Inspector/InsetPanel', () => ({
    InsetPanel: ({ children, className }: { children: React.ReactNode; className?: string }) => (
        <div className={className}>{children}</div>
    ),
}));

vi.mock('../../../components/Inspector/InspectorDetailHeader', () => ({
    InspectorDetailHeader: ({
        title,
        onBack,
        backLabel,
        parentName,
        kind,
    }: {
        title: React.ReactNode;
        onBack: () => void;
        backLabel: string;
        parentName?: string;
        kind?: string;
    }) => (
        <div>
            <button type="button" onClick={onBack}>
                {backLabel}
            </button>
            <div>{title}</div>
            {/* Attributes, so the track name and kind add no second text match to the view. */}
            <span data-testid="header-line" data-parent={parentName} data-kind={kind} />
        </div>
    ),
}));

vi.mock('../ClipGainEnvelopeSection', () => ({
    ClipGainEnvelopeSection: () => <div data-testid="gain-envelope-section">Gain Envelope Section</div>,
}));

vi.mock('../ClipAudioAiSection', () => ({
    ClipAudioAiSection: () => <div data-testid="audio-ai-section">Audio AI Section</div>,
}));

vi.mock('../ClipMidiAiSection', () => ({
    ClipMidiAiSection: () => <div data-testid="midi-ai-section">MIDI AI Section</div>,
}));

const arrangementMocks = vi.hoisted(() => ({
    getClipEndLimit: vi.fn<(clipId: string) => number | null>(),
}));

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Arrangement/useCases')>();
    return {
        ...actual,
        getClipEndLimit: arrangementMocks.getClipEndLimit,
        trimClipStart: vi.fn(),
        trimClipEnd: vi.fn(),
        setClipFade: vi.fn(),
        setClipGain: vi.fn(),
    };
});

const commandMocks = vi.hoisted(() => ({
    executeUserAppAction: vi.fn(),
}));

vi.mock('#/modules/Command/useCases', () => ({
    isAppActionConflictError: vi.fn(() => false),
    commitUndoEntry: vi.fn(),
    createUndoEntry: vi.fn(),
    commitRedoInverseCapture: vi.fn(),
    readUndoEntryForInverse: vi.fn<typeof import('#/modules/Command/useCases').readUndoEntryForInverse>(() => null),

    getExecutableAppActionEffect: vi.fn(() => null),
    describeAppActionRefusal: vi.fn(),
    isAppActionAdmissionRefusal: vi.fn(),
    executeAppAction: vi.fn(),
    executeAppActionBatch: vi.fn(),
    executeUserAppAction: commandMocks.executeUserAppAction,
    REDO_NOT_APPLIED: Symbol('REDO_NOT_APPLIED'),
    UNDO_CONFLICT: Symbol('UNDO_CONFLICT'),
    isAppActionCommittedError: vi.fn(() => false),
    pushUndoEntry: vi.fn(),
    resetActionReplayAuthority: vi.fn(),
    syncActionReplayMetadata: vi.fn(),
}));

describe('ClipInspector', () => {
    const defaultProps = {
        clip: {
            id: 'clip-1',
            type: 'audio' as const,
            name: 'Test Audio',
            trackId: 'track-1',
            startBeat: 0,
            endBeat: 8,
            fadeInBeats: 0.5,
            fadeOutBeats: 0.5,
            gain: 1,
            color: '#ff0000',
            followAction: undefined,
            locked: false,
            muted: false,
            audioBufferId: 'buffer-1',
        },
        trackId: 'track-1',
        trackName: 'Lead Synth',
        trackColor: 'oklch(0.56 0.17 350)',
        onBack: vi.fn(),
    };

    beforeEach(() => {
        vi.clearAllMocks();
        arrangementMocks.getClipEndLimit.mockReturnValue(null);
    });

    it('should render without crashing', () => {
        render(<ClipInspector {...defaultProps} />);
        expect(screen.getByText('Test Audio')).toBeInTheDocument();
    });

    it('should display clip name', () => {
        render(<ClipInspector {...defaultProps} />);
        expect(screen.getByText('Test Audio')).toBeInTheDocument();
    });

    it('commits a clip rename on Enter only after composition', () => {
        render(<ClipInspector {...defaultProps} />);
        fireEvent.doubleClick(screen.getByText('Test Audio'));
        const input = screen.getByLabelText('Rename clip Test Audio');
        fireEvent.change(input, { target: { value: 'Renamed Audio' } });

        fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
        expect(commandMocks.executeUserAppAction).not.toHaveBeenCalled();
        expect(input).toBeInTheDocument();

        fireEvent.keyDown(input, { key: 'Enter' });
        expect(commandMocks.executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'renameClip',
            payload: { clipId: 'clip-1', name: 'Renamed Audio' },
        });
    });

    it('should call onBack when back button is clicked', () => {
        render(<ClipInspector {...defaultProps} />);
        fireEvent.click(screen.getByText('Back to track'));
        expect(defaultProps.onBack).toHaveBeenCalled();
    });

    it.each([
        ['audio', 'Audio clip'],
        ['midi', 'MIDI clip'],
    ] as const)('heads a %s clip with its track and the kind "%s"', (type, kind) => {
        render(<ClipInspector {...defaultProps} clip={{ ...defaultProps.clip, type }} />);
        const header = screen.getByTestId('header-line');
        expect(header).toHaveAttribute('data-parent', 'Lead Synth');
        expect(header).toHaveAttribute('data-kind', kind);
    });

    it('opens the rename field from the title by keyboard, not by a single pointer click', () => {
        render(<ClipInspector {...defaultProps} />);
        const title = screen.getByRole('button', { name: 'Test Audio' });
        fireEvent.click(title, { detail: 1 });
        expect(screen.queryByLabelText('Rename clip Test Audio')).not.toBeInTheDocument();
        fireEvent.click(title, { detail: 0 });
        expect(screen.getByLabelText('Rename clip Test Audio')).toHaveValue('Test Audio');
    });

    it('should render Position section', () => {
        render(<ClipInspector {...defaultProps} />);
        expect(screen.getByText('Position')).toBeInTheDocument();
    });

    it('reads the clip position and length as bars.beats.sixteenths, never raw floats', () => {
        render(
            <ClipInspector
                {...defaultProps}
                clip={{ ...defaultProps.clip, startBeat: 31.666666666666668, endBeat: 35.54133333333297 }}
            />
        );
        expect(screen.getByText('8.4.3')).toBeInTheDocument();
        expect(screen.getByText('9.4.3')).toBeInTheDocument();
        expect(screen.getByText('0.3.3')).toBeInTheDocument();
        expect(screen.queryByText(/\d\.\d{4,}/)).not.toBeInTheDocument();
    });

    it('shows a clip crossing different beat units in quarter notes', () => {
        timeSignatureMapStore.set({ changes: [{ id: 'ts-1', beat: 6, numerator: 7, denominator: 8 }] });
        render(<ClipInspector {...defaultProps} clip={{ ...defaultProps.clip, startBeat: 4, endBeat: 8 }} />);

        expect(screen.getByText('2.1.1')).toBeInTheDocument();
        expect(screen.getByText('2.5.1')).toBeInTheDocument();
        expect(screen.getByText('4 quarter notes')).toBeInTheDocument();
        act(() => {
            timeSignatureMapStore.set({ changes: [] });
        });
    });

    it('re-reads the position and length when the project meter changes while open', () => {
        timeSignatureMapStore.set({ changes: [] });
        render(<ClipInspector {...defaultProps} clip={{ ...defaultProps.clip, startBeat: 9, endBeat: 18 }} />);
        expect(screen.getByText('3.2.1')).toBeInTheDocument();
        expect(screen.getByText('2.1.0')).toBeInTheDocument();

        act(() => {
            timeSignatureMapStore.set({ changes: [{ id: 'ts-1', beat: 0, numerator: 3, denominator: 4 }] });
        });

        expect(screen.getByText('4.1.1')).toBeInTheDocument();
        expect(screen.getByText('3.0.0')).toBeInTheDocument();
        timeSignatureMapStore.set({ changes: [] });
    });

    it('should render Trim section', () => {
        render(<ClipInspector {...defaultProps} />);
        expect(screen.getByText('Trim')).toBeInTheDocument();
    });

    it('should render Fades section', () => {
        render(<ClipInspector {...defaultProps} />);
        expect(screen.getByText('Fades')).toBeInTheDocument();
    });

    it('offers fades and the gain envelope on an audio clip', () => {
        render(<ClipInspector {...defaultProps} />);
        expect(screen.getByLabelText('Fade in duration')).toBeInTheDocument();
        expect(screen.getByLabelText('Fade out duration')).toBeInTheDocument();
        expect(screen.getByTestId('gain-envelope-section')).toBeInTheDocument();
    });

    it('offers no fades or gain envelope on a MIDI clip, which plays neither, but keeps clip gain', () => {
        render(<ClipInspector {...defaultProps} clip={{ ...defaultProps.clip, type: 'midi' }} />);
        expect(screen.queryByText('Fades')).not.toBeInTheDocument();
        expect(screen.queryByLabelText('Fade in duration')).not.toBeInTheDocument();
        expect(screen.queryByLabelText('Fade out duration')).not.toBeInTheDocument();
        expect(screen.queryByTestId('gain-envelope-section')).not.toBeInTheDocument();
        expect(screen.getByLabelText('Clip gain value')).toBeInTheDocument();
    });

    it('commits one guarded setClipFade per fade-in gesture and none while dragging', () => {
        render(<ClipInspector {...defaultProps} />);
        const slider = screen.getByLabelText('Fade in duration');

        fireEvent.change(slider, { target: { value: '1' } });
        fireEvent.change(slider, { target: { value: '1.5' } });
        expect(commandMocks.executeUserAppAction).not.toHaveBeenCalled();
        fireEvent.blur(slider, { target: { value: '1.5' } });

        expect(commandMocks.executeUserAppAction).toHaveBeenCalledTimes(1);
        expect(commandMocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'setClipFade',
            payload: {
                clipId: 'clip-1',
                fadeInBeats: 1.5,
                fadeOutBeats: 0.5,
                expectedFadeInBeats: 0.5,
                expectedFadeOutBeats: 0.5,
            },
        });
    });

    it('commits one guarded setClipFade per fade-out gesture', () => {
        render(<ClipInspector {...defaultProps} />);
        const slider = screen.getByLabelText('Fade out duration');

        fireEvent.change(slider, { target: { value: '2' } });
        fireEvent.blur(slider, { target: { value: '2' } });

        expect(commandMocks.executeUserAppAction).toHaveBeenCalledTimes(1);
        expect(commandMocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'setClipFade',
            payload: {
                clipId: 'clip-1',
                fadeInBeats: 0.5,
                fadeOutBeats: 2,
                expectedFadeInBeats: 0.5,
                expectedFadeOutBeats: 0.5,
            },
        });
    });

    it('dispatches no fade action when the gesture ends where it started', () => {
        render(<ClipInspector {...defaultProps} />);
        const slider = screen.getByLabelText('Fade in duration');

        fireEvent.change(slider, { target: { value: '0.5' } });
        fireEvent.blur(slider, { target: { value: '0.5' } });

        expect(commandMocks.executeUserAppAction).not.toHaveBeenCalled();
    });

    it('follows the stored fade after a drag that returned to its start and committed nothing', () => {
        const { rerender } = render(<ClipInspector {...defaultProps} />);
        const slider = screen.getByLabelText('Fade in duration');

        // Radix ends a drag back to its start value without a commit.
        fireEvent.change(slider, { target: { value: '2' } });
        expect(slider).toHaveValue('2');
        expect(screen.getByText('2.00 beats')).toBeInTheDocument();
        fireEvent.change(slider, { target: { value: '0.5' } });
        rerender(<ClipInspector {...defaultProps} clip={{ ...defaultProps.clip, fadeInBeats: 1 }} />);

        expect(screen.getByLabelText('Fade in duration')).toHaveValue('1');
        expect(screen.getByText('1.00 beats')).toBeInTheDocument();
        expect(commandMocks.executeUserAppAction).not.toHaveBeenCalled();
    });

    it('should render Gain section', () => {
        render(<ClipInspector {...defaultProps} />);
        expect(screen.getByText('Gain')).toBeInTheDocument();
    });

    it('should render Color section', () => {
        render(<ClipInspector {...defaultProps} />);
        expect(screen.getByText('Color')).toBeInTheDocument();
    });

    it('should render Properties section', () => {
        render(<ClipInspector {...defaultProps} />);
        expect(screen.getByText('Properties')).toBeInTheDocument();
    });

    it('displays the containing track name with tooltip instead of the internal track id', () => {
        render(<ClipInspector {...defaultProps} />);
        const trackValue = screen.getByText('Lead Synth');
        expect(trackValue).toBeInTheDocument();
        expect(screen.queryByText('track-1')).not.toBeInTheDocument();
        expect(trackValue.closest('[title]')).toHaveAttribute('title', 'Lead Synth');
    });

    it('should render gain envelope section', () => {
        render(<ClipInspector {...defaultProps} />);
        expect(screen.getByTestId('gain-envelope-section')).toBeInTheDocument();
    });

    it('should render audio AI section for audio clips', () => {
        render(<ClipInspector {...defaultProps} clip={{ ...defaultProps.clip, type: 'audio' }} />);
        expect(screen.getByTestId('audio-ai-section')).toBeInTheDocument();
    });

    it('should render MIDI AI section for MIDI clips', () => {
        render(<ClipInspector {...defaultProps} clip={{ ...defaultProps.clip, type: 'midi' }} />);
        expect(screen.getByTestId('midi-ai-section')).toBeInTheDocument();
    });

    it('reads the clip gain back in decibels', () => {
        render(<ClipInspector {...defaultProps} clip={{ ...defaultProps.clip, gain: 1.4125 }} />);
        expect(screen.getByText('3.0 dB')).toBeInTheDocument();
    });

    it('reads a silent clip gain as -∞ dB', () => {
        render(<ClipInspector {...defaultProps} clip={{ ...defaultProps.clip, gain: 0 }} />);
        expect(screen.getByText('-∞ dB')).toBeInTheDocument();
    });

    it('commits one undoable setClipGain action per slider gesture, anchored on the pre-gesture gain', () => {
        render(<ClipInspector {...defaultProps} />);
        const slider = screen.getByLabelText('Clip gain');

        fireEvent.change(slider, { target: { value: '-12' } });
        fireEvent.change(slider, { target: { value: '-6' } });
        // Mid-gesture ticks never reach the command layer.
        expect(commandMocks.executeUserAppAction).not.toHaveBeenCalled();
        fireEvent.blur(slider, { target: { value: '-6' } });

        expect(commandMocks.executeUserAppAction).toHaveBeenCalledTimes(1);
        expect(commandMocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'setClipGain',
            payload: { clipId: 'clip-1', gain: dbToGain(-6), expectedGain: 1 },
        });
    });

    it('dispatches nothing when the gesture ends where it started', () => {
        render(<ClipInspector {...defaultProps} />);
        const slider = screen.getByLabelText('Clip gain');

        fireEvent.change(slider, { target: { value: '0' } });
        fireEvent.blur(slider, { target: { value: '0' } });

        expect(commandMocks.executeUserAppAction).not.toHaveBeenCalled();
    });

    it('treats the bottom of the slider travel as silence', () => {
        render(<ClipInspector {...defaultProps} />);
        const slider = screen.getByLabelText('Clip gain');

        fireEvent.change(slider, { target: { value: '-60' } });
        fireEvent.blur(slider, { target: { value: '-60' } });

        expect(commandMocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'setClipGain',
            payload: { clipId: 'clip-1', gain: 0, expectedGain: 1 },
        });
    });

    it('commits an exact dB entry through the same undoable action', () => {
        render(<ClipInspector {...defaultProps} />);
        const input = screen.getByLabelText('Clip gain value');

        fireEvent.change(input, { target: { value: '-3' } });
        fireEvent.keyDown(input, { key: 'Enter' });

        expect(commandMocks.executeUserAppAction).toHaveBeenCalledTimes(1);
        expect(commandMocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'setClipGain',
            payload: { clipId: 'clip-1', gain: dbToGain(-3), expectedGain: 1 },
        });
    });

    it('reads a true minus sign in the exact entry as the minus', () => {
        render(<ClipInspector {...defaultProps} />);
        const input = screen.getByLabelText('Clip gain value');

        fireEvent.change(input, { target: { value: '−3' } });
        fireEvent.keyDown(input, { key: 'Enter' });

        expect(commandMocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'setClipGain',
            payload: { clipId: 'clip-1', gain: dbToGain(-3), expectedGain: 1 },
        });
    });

    it('accepts -inf as silence in the exact entry', () => {
        render(<ClipInspector {...defaultProps} />);
        const input = screen.getByLabelText('Clip gain value');

        fireEvent.change(input, { target: { value: '-inf' } });
        fireEvent.keyDown(input, { key: 'Enter' });

        expect(commandMocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'setClipGain',
            payload: { clipId: 'clip-1', gain: 0, expectedGain: 1 },
        });
    });

    it('reverts an unparseable entry without dispatching', () => {
        render(<ClipInspector {...defaultProps} />);
        const input = screen.getByLabelText('Clip gain value');

        fireEvent.change(input, { target: { value: 'loud' } });
        fireEvent.keyDown(input, { key: 'Enter' });

        expect(commandMocks.executeUserAppAction).not.toHaveBeenCalled();
    });

    it('routes a Trim Start slider edit through the registered trimClipStart action', () => {
        render(<ClipInspector {...defaultProps} />);
        const slider = screen.getByLabelText('Trim clip start');

        fireEvent.change(slider, { target: { value: '2' } });
        // Mid-gesture ticks never reach the command layer.
        expect(commandMocks.executeUserAppAction).not.toHaveBeenCalled();
        fireEvent.blur(slider, { target: { value: '2' } });

        expect(commandMocks.executeUserAppAction).toHaveBeenCalledTimes(1);
        expect(commandMocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'trimClipStart',
            payload: { clipId: 'clip-1', newStartBeat: 2 },
        });
    });

    it('routes a Trim End slider edit through the registered trimClipEnd action', () => {
        render(<ClipInspector {...defaultProps} />);
        const slider = screen.getByLabelText('Trim clip end');

        fireEvent.change(slider, { target: { value: '6' } });
        // Mid-gesture ticks never reach the command layer.
        expect(commandMocks.executeUserAppAction).not.toHaveBeenCalled();
        fireEvent.blur(slider, { target: { value: '6' } });

        expect(commandMocks.executeUserAppAction).toHaveBeenCalledTimes(1);
        expect(commandMocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'trimClipEnd',
            payload: { clipId: 'clip-1', newEndBeat: 6 },
        });
    });

    it('routes a one-step Trim Start slider commit through the registered trimClipStart action', () => {
        render(<ClipInspector {...defaultProps} clip={{ ...defaultProps.clip, startBeat: 2 }} />);
        const slider = screen.getByLabelText('Trim clip start');

        fireEvent.change(slider, { target: { value: '2.25' } });
        // Mid-gesture ticks never reach the command layer.
        expect(commandMocks.executeUserAppAction).not.toHaveBeenCalled();
        fireEvent.blur(slider, { target: { value: '2.25' } });

        expect(commandMocks.executeUserAppAction).toHaveBeenCalledTimes(1);
        expect(commandMocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'trimClipStart',
            payload: { clipId: 'clip-1', newStartBeat: 2.25 },
        });
    });

    it('routes a one-step Trim End slider commit through the registered trimClipEnd action', () => {
        render(<ClipInspector {...defaultProps} />);
        const slider = screen.getByLabelText('Trim clip end');

        fireEvent.change(slider, { target: { value: '7.75' } });
        // Mid-gesture ticks never reach the command layer.
        expect(commandMocks.executeUserAppAction).not.toHaveBeenCalled();
        fireEvent.blur(slider, { target: { value: '7.75' } });

        expect(commandMocks.executeUserAppAction).toHaveBeenCalledTimes(1);
        expect(commandMocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'trimClipEnd',
            payload: { clipId: 'clip-1', newEndBeat: 7.75 },
        });
    });

    it('stops the Trim End slider where the clip source runs out', () => {
        arrangementMocks.getClipEndLimit.mockReturnValue(10.5);
        render(<ClipInspector {...defaultProps} />);
        const slider = screen.getByLabelText<HTMLInputElement>('Trim clip end');

        expect(arrangementMocks.getClipEndLimit).toHaveBeenCalledWith('clip-1');
        expect(slider.max).toBe('10.5');
        expect(slider.min).toBe('1');
    });

    it('keeps the Trim End slider range 256 beats past the start when the end is unlimited', () => {
        render(<ClipInspector {...defaultProps} />);
        const slider = screen.getByLabelText<HTMLInputElement>('Trim clip end');

        expect(slider.max).toBe('256');
    });

    it('keeps the Trim End range ordered when the source ends within a beat of the clip start', () => {
        arrangementMocks.getClipEndLimit.mockReturnValue(0.5);
        render(<ClipInspector {...defaultProps} clip={{ ...defaultProps.clip, endBeat: 0.5 }} />);
        const slider = screen.getByLabelText<HTMLInputElement>('Trim clip end');

        expect(slider.min).toBe('0.5');
        expect(slider.max).toBe('0.5');
    });

    it('keeps the Trim End slider range around a 480-beat audio clip when source allows', () => {
        arrangementMocks.getClipEndLimit.mockReturnValue(500);
        render(<ClipInspector {...defaultProps} clip={{ ...defaultProps.clip, startBeat: 0, endBeat: 480 }} />);
        const slider = screen.getByLabelText<HTMLInputElement>('Trim clip end');

        expect(slider.min).toBe('1');
        expect(slider.max).toBe('480');
        expect(slider.value).toBe('480');
    });

    it('keeps the Trim End slider range around a 480-beat audio clip starting at beat 16 when unlimited', () => {
        render(<ClipInspector {...defaultProps} clip={{ ...defaultProps.clip, startBeat: 16, endBeat: 496 }} />);
        const slider = screen.getByLabelText<HTMLInputElement>('Trim clip end');

        expect(slider.min).toBe('17');
        expect(slider.max).toBe('496');
    });

    it('keeps the Trim End slider max at endBeat when source limit is shorter than the clip', () => {
        arrangementMocks.getClipEndLimit.mockReturnValue(400);
        render(<ClipInspector {...defaultProps} clip={{ ...defaultProps.clip, startBeat: 0, endBeat: 480 }} />);
        const slider = screen.getByLabelText<HTMLInputElement>('Trim clip end');

        expect(slider.max).toBe('480');
    });

    it('keeps the Trim End slider range around a 480-beat MIDI clip', () => {
        render(
            <ClipInspector
                {...defaultProps}
                clip={{ ...defaultProps.clip, type: 'midi', startBeat: 0, endBeat: 480 }}
            />
        );
        const slider = screen.getByLabelText<HTMLInputElement>('Trim clip end');

        expect(slider.min).toBe('1');
        expect(slider.max).toBe('480');
    });

    it.each([
        { endLimit: null, expectedMax: '256' },
        { endLimit: 10, expectedMax: '10' },
    ])(
        'keeps Trim End min at endBeat ($expectedMax max) for a clip shorter than 1 beat (limit=$endLimit)',
        ({ endLimit, expectedMax }) => {
            arrangementMocks.getClipEndLimit.mockReturnValue(endLimit);
            render(<ClipInspector {...defaultProps} clip={{ ...defaultProps.clip, startBeat: 0, endBeat: 0.5 }} />);
            const slider = screen.getByLabelText<HTMLInputElement>('Trim clip end');

            expect(slider.min).toBe('0.5');
            expect(slider.max).toBe(expectedMax);
        }
    );

    it.each([
        { startBeat: 0, endBeat: 0.5, expectedMax: '0' },
        { startBeat: 4, endBeat: 4.5, expectedMax: '4' },
    ])(
        'keeps Trim Start min at 0 and max at startBeat for a clip shorter than 1 beat ($startBeat..$endBeat)',
        ({ startBeat, endBeat, expectedMax }) => {
            render(<ClipInspector {...defaultProps} clip={{ ...defaultProps.clip, startBeat, endBeat }} />);
            const slider = screen.getByLabelText<HTMLInputElement>('Trim clip start');

            expect(slider.min).toBe('0');
            expect(slider.max).toBe(expectedMax);
        }
    );

    it('freezes Trim End bounds across rerenders while dragging and restores live bounds on commit', () => {
        arrangementMocks.getClipEndLimit.mockReturnValue(500);
        const { rerender } = render(
            <ClipInspector {...defaultProps} clip={{ ...defaultProps.clip, startBeat: 0, endBeat: 480 }} />
        );
        const slider = screen.getByLabelText<HTMLInputElement>('Trim clip end');

        expect(slider.min).toBe('1');
        expect(slider.max).toBe('480');

        fireEvent.change(slider, { target: { value: '470' } });

        arrangementMocks.getClipEndLimit.mockReturnValue(120);
        rerender(<ClipInspector {...defaultProps} clip={{ ...defaultProps.clip, startBeat: 0, endBeat: 100 }} />);

        expect(slider.min).toBe('1');
        expect(slider.max).toBe('480');
        expect(slider.value).toBe('470');

        fireEvent.blur(slider, { target: { value: '470' } });

        expect(slider.min).toBe('1');
        expect(slider.max).toBe('120');
    });

    it('freezes Trim Start bounds across rerenders while dragging and restores live bounds on commit', () => {
        const { rerender } = render(
            <ClipInspector {...defaultProps} clip={{ ...defaultProps.clip, startBeat: 2, endBeat: 10 }} />
        );
        const slider = screen.getByLabelText<HTMLInputElement>('Trim clip start');

        expect(slider.min).toBe('0');
        expect(slider.max).toBe('9');

        fireEvent.change(slider, { target: { value: '4' } });

        rerender(<ClipInspector {...defaultProps} clip={{ ...defaultProps.clip, startBeat: 2, endBeat: 20 }} />);

        expect(slider.min).toBe('0');
        expect(slider.max).toBe('9');
        expect(slider.value).toBe('4');

        fireEvent.blur(slider, { target: { value: '4' } });

        expect(slider.min).toBe('0');
        expect(slider.max).toBe('19');
    });

    it('dispatches no trimClipStart action when the commit lands on the current start bound', () => {
        render(<ClipInspector {...defaultProps} clip={{ ...defaultProps.clip, startBeat: 2 }} />);
        const slider = screen.getByLabelText<HTMLInputElement>('Trim clip start');

        fireEvent.change(slider, { target: { value: '4' } });
        fireEvent.blur(slider, { target: { value: '2' } });

        expect(commandMocks.executeUserAppAction).not.toHaveBeenCalled();
        // The gesture still ends cleanly: the drag state cleared and the thumb re-anchors on the store bound.
        expect(slider.value).toBe('2');
    });

    it('dispatches no trimClipEnd action when the commit lands on the current end bound', () => {
        render(<ClipInspector {...defaultProps} />);
        const slider = screen.getByLabelText<HTMLInputElement>('Trim clip end');

        fireEvent.change(slider, { target: { value: '6' } });
        fireEvent.blur(slider, { target: { value: '8' } });

        expect(commandMocks.executeUserAppAction).not.toHaveBeenCalled();
        // The gesture still ends cleanly: the drag state cleared and the thumb re-anchors on the store bound.
        expect(slider.value).toBe('8');
    });

    it('should render time stretch select for audio clips and dispatch setClipStretchMode on change', () => {
        const { container } = render(<ClipInspector {...defaultProps} />);
        const select = container.querySelector<HTMLSelectElement>('#stretch-mode-select');
        expect(select).toBeInTheDocument();
        expect(select?.value).toBe('off');

        fireEvent.change(select!, { target: { value: 'timestretch' } });

        expect(commandMocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'setClipStretchMode',
            payload: { clipId: 'clip-1', mode: 'timestretch' },
        });
    });

    it('should not render time stretch select for midi clips', () => {
        const { container } = render(<ClipInspector {...defaultProps} clip={{ ...defaultProps.clip, type: 'midi' }} />);
        expect(container.querySelector('#stretch-mode-select')).toBeNull();
        expect(screen.queryByText('Time Stretch')).not.toBeInTheDocument();
    });

    it('renders Muted and Locked checkboxes and dispatches muteClip and lockClip actions when toggled from unchecked', () => {
        render(<ClipInspector {...defaultProps} />);

        expect(screen.getByText('Muted')).toBeInTheDocument();
        expect(screen.getByText('Locked')).toBeInTheDocument();

        const muteCheckbox = screen.getByLabelText<HTMLInputElement>('Mute clip');
        const lockCheckbox = screen.getByLabelText<HTMLInputElement>('Lock clip');

        expect(muteCheckbox).toBeInTheDocument();
        expect(muteCheckbox.checked).toBe(false);
        expect(lockCheckbox).toBeInTheDocument();
        expect(lockCheckbox.checked).toBe(false);

        fireEvent.click(muteCheckbox);
        expect(commandMocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'muteClip',
            payload: { clipId: 'clip-1', muted: true },
        });

        fireEvent.click(lockCheckbox);
        expect(commandMocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'lockClip',
            payload: { clipId: 'clip-1', locked: true },
        });
    });

    it('renders Muted and Locked checkboxes checked and dispatches false when toggled from checked', () => {
        render(
            <ClipInspector
                {...defaultProps}
                clip={{
                    ...defaultProps.clip,
                    muted: true,
                    locked: true,
                }}
            />
        );

        const muteCheckbox = screen.getByLabelText<HTMLInputElement>('Mute clip');
        const lockCheckbox = screen.getByLabelText<HTMLInputElement>('Lock clip');

        expect(muteCheckbox.checked).toBe(true);
        expect(lockCheckbox.checked).toBe(true);

        fireEvent.click(muteCheckbox);
        expect(commandMocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'muteClip',
            payload: { clipId: 'clip-1', muted: false },
        });

        fireEvent.click(lockCheckbox);
        expect(commandMocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'lockClip',
            payload: { clipId: 'clip-1', locked: false },
        });
    });

    it('gives every clip color chip a distinct spoken label matching CLIP_COLOR_SWATCHES', () => {
        render(<ClipInspector {...defaultProps} />);
        const chips = screen.getAllByRole('button', { name: /^Set color / });
        const labels = chips.map((chip) => chip.getAttribute('aria-label'));

        expect(labels).toEqual(CLIP_COLOR_SWATCHES.map((swatch) => swatch.label));
        expect(new Set(labels).size).toBe(CLIP_COLOR_SWATCHES.length);
        for (const label of labels) {
            expect(label).not.toContain('oklch');
            expect(label).not.toMatch(/\d/);
        }
    });

    it('dispatches setClipColor with muted coral oklch value when "Set color muted coral" is clicked', () => {
        render(<ClipInspector {...defaultProps} />);
        fireEvent.click(screen.getByRole('button', { name: 'Set color muted coral' }));
        expect(commandMocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'setClipColor',
            payload: { clipId: 'clip-1', color: 'oklch(0.40 0.07 20)' },
        });
    });

    it('renders every clip color chip with no outline style when clip.color is a custom color', () => {
        render(<ClipInspector {...defaultProps} clip={{ ...defaultProps.clip, color: '#123456' }} />);
        const chips = screen.getAllByRole('button', { name: /^Set color / });
        expect(chips).toHaveLength(CLIP_COLOR_SWATCHES.length);
        for (const chip of chips) {
            expect(chip.style.outlineStyle).toBe('none');
        }
    });

    it('marks only the matching clip color chip with a white outline', () => {
        render(<ClipInspector {...defaultProps} clip={{ ...defaultProps.clip, color: 'oklch(0.40 0.07 20)' }} />);
        const selected = screen.getByRole('button', { name: 'Set color muted coral' });
        expect(selected.style.outline).toBe('2px solid white');
        expect(selected.style.outlineStyle).toBe('solid');

        const otherChips = screen.getAllByRole('button', { name: /^Set color / }).filter((chip) => chip !== selected);
        expect(otherChips).toHaveLength(CLIP_COLOR_SWATCHES.length - 1);
        for (const chip of otherChips) {
            expect(chip.style.outlineStyle).toBe('none');
        }
    });

    it('renders Follow Action as "none" when clip.followAction is undefined and dispatches setClipFollowAction on change', () => {
        render(<ClipInspector {...defaultProps} />);
        const select = screen.getByLabelText<HTMLSelectElement>('Follow Action');
        expect(select).toBeInTheDocument();
        expect(select.value).toBe('none');

        fireEvent.change(select, { target: { value: 'stop' } });

        expect(commandMocks.executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'setClipFollowAction',
            payload: { clipId: 'clip-1', followAction: 'stop' },
        });
    });

    it('renders Follow Action when set and dispatches followAction: null when changed back to "none"', () => {
        render(<ClipInspector {...defaultProps} clip={{ ...defaultProps.clip, followAction: 'play_next' }} />);
        const select = screen.getByLabelText<HTMLSelectElement>('Follow Action');
        expect(select.value).toBe('play_next');

        fireEvent.change(select, { target: { value: 'none' } });

        expect(commandMocks.executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'setClipFollowAction',
            payload: { clipId: 'clip-1', followAction: null },
        });
    });
});
