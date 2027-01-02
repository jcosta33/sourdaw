import { type ReactNode } from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { CLIP_COLOR_SWATCHES } from '#/components/daw/colorPresets';
import { timeSignatureMapStore } from '#/modules/Transport/stores';
import { dbToGain } from '#/utils/audioLevelLaw';

import { ClipInspector } from '../ClipInspector';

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
        children: ReactNode;
    }) => (
        <select id={id} value={value} onChange={onChange} data-size={size} data-align={align} className={className}>
            {children}
        </select>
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

vi.mock('../../../components/Inspector/InspectorDetailHeader', () => ({
    InspectorDetailHeader: ({
        title,
        onBack,
        backLabel,
        parentName,
        kind,
    }: {
        title: ReactNode;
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
    ClipAnalyzeFoldRow: () => <div data-testid="analyze-fold-row">Analyze Clip</div>,
}));

vi.mock('../ClipAudioSourceRow', () => ({
    ClipAudioSourceRow: () => <div data-testid="audio-source-row">Audio Source</div>,
    useClipAudioPreview: () => ({
        buffer: null,
        peaks: [0.2, 0.7, 0.4, 0.9],
    }),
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

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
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

    it('reads the clip position and length as bars.beats.sixteenths, never raw floats', () => {
        render(
            <ClipInspector
                {...defaultProps}
                clip={{ ...defaultProps.clip, startBeat: 31.666666666666668, endBeat: 35.54133333333297 }}
            />
        );
        expect(screen.getByLabelText('Start')).toHaveTextContent('8.4.3');
        expect(screen.getByLabelText('End')).toHaveTextContent('9.4.3');
        expect(screen.getByText('0.3.3')).toBeInTheDocument();
        expect(screen.queryByText(/\d\.\d{4,}/)).not.toBeInTheDocument();
    });

    it('shows whole bar count with bar/bars unit and quarter notes for mixed meters', () => {
        const { rerender } = render(
            <ClipInspector {...defaultProps} clip={{ ...defaultProps.clip, startBeat: 0, endBeat: 32 }} />
        );
        expect(screen.getByText('8')).toBeInTheDocument();
        expect(screen.getByText('bars')).toBeInTheDocument();

        timeSignatureMapStore.set({ changes: [{ id: 'ts-1', beat: 6, numerator: 7, denominator: 8 }] });
        rerender(<ClipInspector {...defaultProps} clip={{ ...defaultProps.clip, startBeat: 4, endBeat: 8 }} />);

        expect(screen.getByLabelText('Start')).toHaveTextContent('2.1.1');
        expect(screen.getByLabelText('End')).toHaveTextContent('2.5.1');
        expect(screen.getByText('4')).toBeInTheDocument();
        expect(screen.getByText('quarter notes')).toBeInTheDocument();
        act(() => {
            timeSignatureMapStore.set({ changes: [] });
        });
    });

    it('re-reads the position and length when the project meter changes while open', () => {
        timeSignatureMapStore.set({ changes: [] });
        render(<ClipInspector {...defaultProps} clip={{ ...defaultProps.clip, startBeat: 9, endBeat: 18 }} />);
        expect(screen.getByLabelText('Start')).toHaveTextContent('3.2.1');
        expect(screen.getByText('2.1.0')).toBeInTheDocument();

        act(() => {
            timeSignatureMapStore.set({ changes: [{ id: 'ts-1', beat: 0, numerator: 3, denominator: 4 }] });
        });

        expect(screen.getByLabelText('Start')).toHaveTextContent('4.1.1');
        expect(screen.getByText('3')).toBeInTheDocument();
        expect(screen.getByText('bars')).toBeInTheDocument();
        timeSignatureMapStore.set({ changes: [] });
    });

    it('offers gain, waveform, fades, gain envelope, time stretch, audio AI, and audio source on audio clips', () => {
        render(<ClipInspector {...defaultProps} />);
        expect(screen.getByRole('spinbutton', { name: 'Clip gain value' })).toBeInTheDocument();
        expect(screen.getByRole('img', { name: /Test Audio/ })).toBeInTheDocument();
        expect(screen.getByRole('slider', { name: 'Fade in duration' })).toBeInTheDocument();
        expect(screen.getByRole('slider', { name: 'Fade out duration' })).toBeInTheDocument();
        expect(screen.getByTestId('gain-envelope-section')).toBeInTheDocument();
        expect(screen.getByLabelText('Time stretch')).toBeInTheDocument();
        expect(screen.getByTestId('audio-ai-section')).toBeInTheDocument();
        expect(screen.getByTestId('analyze-fold-row')).toBeInTheDocument();
        expect(screen.getByTestId('audio-source-row')).toBeInTheDocument();
    });

    it('renders MIDI clip view without gain, waveform preview, fades, gain envelope, or audio AI', () => {
        render(<ClipInspector {...defaultProps} clip={{ ...defaultProps.clip, type: 'midi' }} />);

        expect(screen.getByLabelText('Start')).toBeInTheDocument();
        expect(screen.getByLabelText('End')).toBeInTheDocument();
        expect(screen.getByRole('slider', { name: 'Trim clip start' })).toBeInTheDocument();
        expect(screen.getByRole('slider', { name: 'Trim clip end' })).toBeInTheDocument();
        expect(screen.getByLabelText('Follow action')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Mute clip' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Lock clip' })).toBeInTheDocument();

        expect(screen.queryByRole('spinbutton', { name: 'Clip gain value' })).not.toBeInTheDocument();
        expect(screen.queryByRole('slider', { name: 'Clip gain' })).not.toBeInTheDocument();
        expect(screen.queryByRole('slider', { name: 'Fade in duration' })).not.toBeInTheDocument();
        expect(screen.queryByRole('slider', { name: 'Fade out duration' })).not.toBeInTheDocument();
        expect(screen.queryByTestId('gain-envelope-section')).not.toBeInTheDocument();
        expect(screen.queryByTestId('audio-ai-section')).not.toBeInTheDocument();
        expect(screen.queryByLabelText('Time stretch')).not.toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: 'AI Actions' }));
        expect(screen.getByTestId('midi-ai-section')).toBeInTheDocument();
    });

    it('commits one guarded setClipFade per fade-in drag gesture and none while dragging', () => {
        render(<ClipInspector {...defaultProps} />);
        const slider = screen.getByRole('slider', { name: 'Fade in duration' });

        fireEvent.pointerDown(slider, { button: 0, pointerId: 1, clientX: 50 });
        fireEvent.pointerMove(slider, { pointerId: 1, clientX: 62 });
        fireEvent.pointerMove(slider, { pointerId: 1, clientX: 74 });
        expect(commandMocks.executeUserAppAction).not.toHaveBeenCalled();
        expect(slider).toHaveAttribute('aria-valuenow', '1.5');
        fireEvent.pointerUp(slider, { pointerId: 1, clientX: 74 });

        expect(commandMocks.executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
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

    it('commits one guarded setClipFade on fade-out keyboard step', () => {
        render(<ClipInspector {...defaultProps} />);
        const slider = screen.getByRole('slider', { name: 'Fade out duration' });

        fireEvent.keyDown(slider, { key: 'ArrowRight', shiftKey: true });

        expect(commandMocks.executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'setClipFade',
            payload: {
                clipId: 'clip-1',
                fadeInBeats: 0.5,
                fadeOutBeats: 1.5,
                expectedFadeInBeats: 0.5,
                expectedFadeOutBeats: 0.5,
            },
        });
    });

    it('dispatches no fade action when a drag returns to its starting value', () => {
        render(<ClipInspector {...defaultProps} />);
        const slider = screen.getByRole('slider', { name: 'Fade in duration' });

        fireEvent.pointerDown(slider, { button: 0, pointerId: 1, clientX: 50 });
        fireEvent.pointerMove(slider, { pointerId: 1, clientX: 68 });
        fireEvent.pointerMove(slider, { pointerId: 1, clientX: 50 });
        fireEvent.pointerUp(slider, { pointerId: 1, clientX: 50 });

        expect(commandMocks.executeUserAppAction).not.toHaveBeenCalled();
    });

    it('follows the stored fade after a drag that cancelled and committed nothing', () => {
        const { rerender } = render(<ClipInspector {...defaultProps} />);
        const slider = screen.getByRole('slider', { name: 'Fade in duration' });

        fireEvent.pointerDown(slider, { button: 0, pointerId: 1, clientX: 50 });
        fireEvent.pointerMove(slider, { pointerId: 1, clientX: 74 });
        expect(slider).toHaveAttribute('aria-valuenow', '1.5');
        fireEvent.pointerCancel(slider, { pointerId: 1 });
        rerender(<ClipInspector {...defaultProps} clip={{ ...defaultProps.clip, fadeInBeats: 1 }} />);

        expect(screen.getByRole('slider', { name: 'Fade in duration' })).toHaveAttribute('aria-valuenow', '1');
        expect(screen.getByRole('slider', { name: 'Fade in duration' })).toHaveTextContent('1 beat');
        expect(commandMocks.executeUserAppAction).not.toHaveBeenCalled();
    });

    it('commits fade-in from waveform preview handle drag once on pointerUp', () => {
        const { container } = render(<ClipInspector {...defaultProps} />);
        const svg = screen.getByRole('img', { name: /Test Audio/ });
        const handle = container.querySelector('[data-handle="fadeIn"]');
        if (handle === null) {
            throw new Error('Expected fadeIn handle');
        }

        fireEvent.pointerDown(handle, { button: 0, pointerId: 1, clientX: 20 });
        fireEvent.pointerMove(svg, { pointerId: 1, clientX: 49 });
        expect(commandMocks.executeUserAppAction).not.toHaveBeenCalled();
        fireEvent.pointerUp(svg, { pointerId: 1, clientX: 49 });

        expect(commandMocks.executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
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

    it('reads the clip gain back in decibels', () => {
        render(<ClipInspector {...defaultProps} clip={{ ...defaultProps.clip, gain: 1.4125 }} />);
        const readout = screen.getByRole('spinbutton', { name: 'Clip gain value' });
        expect(readout).toHaveTextContent('3.0dB');
    });

    it('reads a silent clip gain as -∞ dB', () => {
        render(<ClipInspector {...defaultProps} clip={{ ...defaultProps.clip, gain: 0 }} />);
        const readout = screen.getByRole('spinbutton', { name: 'Clip gain value' });
        expect(readout).toHaveTextContent('-∞dB');
    });

    it('commits one undoable setClipGain action per slider gesture, anchored on the pre-gesture gain', () => {
        render(<ClipInspector {...defaultProps} />);
        const slider = screen.getByLabelText('Clip gain');

        fireEvent.change(slider, { target: { value: '-12' } });
        fireEvent.change(slider, { target: { value: '-6' } });
        expect(commandMocks.executeUserAppAction).not.toHaveBeenCalled();
        fireEvent.blur(slider, { target: { value: '-6' } });

        expect(commandMocks.executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'setClipGain',
            payload: { clipId: 'clip-1', gain: dbToGain(-6), expectedGain: 1 },
        });
    });

    it('dispatches nothing when the gain gesture ends where it started', () => {
        render(<ClipInspector {...defaultProps} />);
        const slider = screen.getByLabelText('Clip gain');

        fireEvent.change(slider, { target: { value: '0' } });
        fireEvent.blur(slider, { target: { value: '0' } });

        expect(commandMocks.executeUserAppAction).not.toHaveBeenCalled();
    });

    it('treats the bottom of the gain slider travel as silence', () => {
        render(<ClipInspector {...defaultProps} />);
        const slider = screen.getByLabelText('Clip gain');

        fireEvent.change(slider, { target: { value: '-60' } });
        fireEvent.blur(slider, { target: { value: '-60' } });

        expect(commandMocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'setClipGain',
            payload: { clipId: 'clip-1', gain: 0, expectedGain: 1 },
        });
    });

    it('commits an exact dB entry via DawValueReadout typing', () => {
        render(<ClipInspector {...defaultProps} />);
        fireEvent.doubleClick(screen.getByRole('spinbutton', { name: 'Clip gain value' }));
        const input = screen.getByRole('textbox', { name: 'Clip gain value' });

        fireEvent.change(input, { target: { value: '-3' } });
        fireEvent.keyDown(input, { key: 'Enter' });

        expect(commandMocks.executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'setClipGain',
            payload: { clipId: 'clip-1', gain: dbToGain(-3), expectedGain: 1 },
        });
    });

    it('reads a true minus sign in DawValueReadout exact entry', () => {
        render(<ClipInspector {...defaultProps} />);
        fireEvent.doubleClick(screen.getByRole('spinbutton', { name: 'Clip gain value' }));
        const input = screen.getByRole('textbox', { name: 'Clip gain value' });

        fireEvent.change(input, { target: { value: '−3' } });
        fireEvent.keyDown(input, { key: 'Enter' });

        expect(commandMocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'setClipGain',
            payload: { clipId: 'clip-1', gain: dbToGain(-3), expectedGain: 1 },
        });
    });

    it('accepts -inf as silence in DawValueReadout exact entry', () => {
        render(<ClipInspector {...defaultProps} />);
        fireEvent.doubleClick(screen.getByRole('spinbutton', { name: 'Clip gain value' }));
        const input = screen.getByRole('textbox', { name: 'Clip gain value' });

        fireEvent.change(input, { target: { value: '-inf' } });
        fireEvent.keyDown(input, { key: 'Enter' });

        expect(commandMocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'setClipGain',
            payload: { clipId: 'clip-1', gain: 0, expectedGain: 1 },
        });
    });

    it('reverts an unparseable DawValueReadout entry without dispatching', () => {
        render(<ClipInspector {...defaultProps} />);
        fireEvent.doubleClick(screen.getByRole('spinbutton', { name: 'Clip gain value' }));
        const input = screen.getByRole('textbox', { name: 'Clip gain value' });

        fireEvent.change(input, { target: { value: 'loud' } });
        fireEvent.keyDown(input, { key: 'Enter' });

        expect(commandMocks.executeUserAppAction).not.toHaveBeenCalled();
    });

    it('routes a Trim Start drag edit through the registered trimClipStart action', () => {
        render(<ClipInspector {...defaultProps} />);
        const slider = screen.getByRole('slider', { name: 'Trim clip start' });

        fireEvent.pointerDown(slider, { button: 0, pointerId: 1, clientX: 50 });
        fireEvent.pointerMove(slider, { pointerId: 1, clientX: 98 });
        expect(commandMocks.executeUserAppAction).not.toHaveBeenCalled();
        fireEvent.pointerUp(slider, { pointerId: 1, clientX: 98 });

        expect(commandMocks.executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'trimClipStart',
            payload: { clipId: 'clip-1', newStartBeat: 2 },
        });
    });

    it('routes a Trim End drag edit through the registered trimClipEnd action', () => {
        render(<ClipInspector {...defaultProps} />);
        const slider = screen.getByRole('slider', { name: 'Trim clip end' });

        fireEvent.pointerDown(slider, { button: 0, pointerId: 1, clientX: 100 });
        fireEvent.pointerMove(slider, { pointerId: 1, clientX: 52 });
        expect(commandMocks.executeUserAppAction).not.toHaveBeenCalled();
        fireEvent.pointerUp(slider, { pointerId: 1, clientX: 52 });

        expect(commandMocks.executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'trimClipEnd',
            payload: { clipId: 'clip-1', newEndBeat: 6 },
        });
    });

    it('routes a one-step Trim Start keyboard commit through trimClipStart', () => {
        render(<ClipInspector {...defaultProps} clip={{ ...defaultProps.clip, startBeat: 2 }} />);
        const slider = screen.getByRole('slider', { name: 'Trim clip start' });

        fireEvent.keyDown(slider, { key: 'ArrowRight' });

        expect(commandMocks.executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'trimClipStart',
            payload: { clipId: 'clip-1', newStartBeat: 2.25 },
        });
    });

    it('routes a one-step Trim End keyboard commit through trimClipEnd', () => {
        render(<ClipInspector {...defaultProps} />);
        const slider = screen.getByRole('slider', { name: 'Trim clip end' });

        fireEvent.keyDown(slider, { key: 'ArrowLeft' });

        expect(commandMocks.executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'trimClipEnd',
            payload: { clipId: 'clip-1', newEndBeat: 7.75 },
        });
    });

    it('stops the Trim End slider where the clip source runs out', () => {
        arrangementMocks.getClipEndLimit.mockReturnValue(10.5);
        render(<ClipInspector {...defaultProps} />);
        const slider = screen.getByRole('slider', { name: 'Trim clip end' });

        expect(arrangementMocks.getClipEndLimit).toHaveBeenCalledWith('clip-1');
        expect(slider).toHaveAttribute('aria-valuemax', '10.5');
        expect(slider).toHaveAttribute('aria-valuemin', '1');
    });

    it('keeps the Trim End range 256 beats past the start when the end is unlimited', () => {
        render(<ClipInspector {...defaultProps} />);
        expect(screen.getByRole('slider', { name: 'Trim clip end' })).toHaveAttribute('aria-valuemax', '256');
    });

    it('keeps the Trim End range ordered when the source ends within a beat of the clip start', () => {
        arrangementMocks.getClipEndLimit.mockReturnValue(0.5);
        render(<ClipInspector {...defaultProps} clip={{ ...defaultProps.clip, endBeat: 0.5 }} />);
        const slider = screen.getByRole('slider', { name: 'Trim clip end' });

        expect(slider).toHaveAttribute('aria-valuemin', '0.5');
        expect(slider).toHaveAttribute('aria-valuemax', '0.5');
    });

    it('keeps the Trim End range around a 480-beat audio clip when source allows', () => {
        arrangementMocks.getClipEndLimit.mockReturnValue(500);
        render(<ClipInspector {...defaultProps} clip={{ ...defaultProps.clip, startBeat: 0, endBeat: 480 }} />);
        const slider = screen.getByRole('slider', { name: 'Trim clip end' });

        expect(slider).toHaveAttribute('aria-valuemin', '1');
        expect(slider).toHaveAttribute('aria-valuemax', '480');
        expect(slider).toHaveAttribute('aria-valuenow', '480');
    });

    it('keeps the Trim End range around a 480-beat audio clip starting at beat 16 when unlimited', () => {
        render(<ClipInspector {...defaultProps} clip={{ ...defaultProps.clip, startBeat: 16, endBeat: 496 }} />);
        const slider = screen.getByRole('slider', { name: 'Trim clip end' });

        expect(slider).toHaveAttribute('aria-valuemin', '17');
        expect(slider).toHaveAttribute('aria-valuemax', '496');
    });

    it('keeps the Trim End max at endBeat when source limit is shorter than the clip', () => {
        arrangementMocks.getClipEndLimit.mockReturnValue(400);
        render(<ClipInspector {...defaultProps} clip={{ ...defaultProps.clip, startBeat: 0, endBeat: 480 }} />);
        expect(screen.getByRole('slider', { name: 'Trim clip end' })).toHaveAttribute('aria-valuemax', '480');
    });

    it('keeps the Trim End range around a 480-beat MIDI clip', () => {
        render(
            <ClipInspector
                {...defaultProps}
                clip={{ ...defaultProps.clip, type: 'midi', startBeat: 0, endBeat: 480 }}
            />
        );
        const slider = screen.getByRole('slider', { name: 'Trim clip end' });

        expect(slider).toHaveAttribute('aria-valuemin', '1');
        expect(slider).toHaveAttribute('aria-valuemax', '480');
    });

    it.each([
        { endLimit: null, expectedMax: '256' },
        { endLimit: 10, expectedMax: '10' },
    ])(
        'keeps Trim End min at endBeat ($expectedMax max) for a clip shorter than 1 beat (limit=$endLimit)',
        ({ endLimit, expectedMax }) => {
            arrangementMocks.getClipEndLimit.mockReturnValue(endLimit);
            render(<ClipInspector {...defaultProps} clip={{ ...defaultProps.clip, startBeat: 0, endBeat: 0.5 }} />);
            const slider = screen.getByRole('slider', { name: 'Trim clip end' });

            expect(slider).toHaveAttribute('aria-valuemin', '0.5');
            expect(slider).toHaveAttribute('aria-valuemax', expectedMax);
        }
    );

    it.each([
        { startBeat: 0, endBeat: 0.5, expectedMax: '0' },
        { startBeat: 4, endBeat: 4.5, expectedMax: '4' },
    ])(
        'keeps Trim Start min at 0 and max at startBeat for a clip shorter than 1 beat ($startBeat..$endBeat)',
        ({ startBeat, endBeat, expectedMax }) => {
            render(<ClipInspector {...defaultProps} clip={{ ...defaultProps.clip, startBeat, endBeat }} />);
            const slider = screen.getByRole('slider', { name: 'Trim clip start' });

            expect(slider).toHaveAttribute('aria-valuemin', '0');
            expect(slider).toHaveAttribute('aria-valuemax', expectedMax);
        }
    );

    it('freezes Trim End bounds across rerenders while dragging and restores live bounds on commit', () => {
        arrangementMocks.getClipEndLimit.mockReturnValue(500);
        const { rerender } = render(
            <ClipInspector {...defaultProps} clip={{ ...defaultProps.clip, startBeat: 0, endBeat: 480 }} />
        );
        const slider = screen.getByRole('slider', { name: 'Trim clip end' });

        expect(slider).toHaveAttribute('aria-valuemin', '1');
        expect(slider).toHaveAttribute('aria-valuemax', '480');

        fireEvent.pointerDown(slider, { button: 0, pointerId: 1, clientX: 240 });
        fireEvent.pointerMove(slider, { pointerId: 1, clientX: 120 });

        arrangementMocks.getClipEndLimit.mockReturnValue(120);
        rerender(<ClipInspector {...defaultProps} clip={{ ...defaultProps.clip, startBeat: 0, endBeat: 100 }} />);

        expect(slider).toHaveAttribute('aria-valuemin', '1');
        expect(slider).toHaveAttribute('aria-valuemax', '480');
        expect(slider).toHaveAttribute('aria-valuenow', '475');

        fireEvent.pointerUp(slider, { pointerId: 1, clientX: 120 });

        expect(slider).toHaveAttribute('aria-valuemin', '1');
        expect(slider).toHaveAttribute('aria-valuemax', '120');
    });

    it('freezes Trim Start bounds across rerenders while dragging and restores live bounds on commit', () => {
        const { rerender } = render(
            <ClipInspector {...defaultProps} clip={{ ...defaultProps.clip, startBeat: 2, endBeat: 10 }} />
        );
        const slider = screen.getByRole('slider', { name: 'Trim clip start' });

        expect(slider).toHaveAttribute('aria-valuemin', '0');
        expect(slider).toHaveAttribute('aria-valuemax', '9');

        fireEvent.pointerDown(slider, { button: 0, pointerId: 1, clientX: 50 });
        fireEvent.pointerMove(slider, { pointerId: 1, clientX: 98 });

        rerender(<ClipInspector {...defaultProps} clip={{ ...defaultProps.clip, startBeat: 2, endBeat: 20 }} />);

        expect(slider).toHaveAttribute('aria-valuemin', '0');
        expect(slider).toHaveAttribute('aria-valuemax', '9');
        expect(slider).toHaveAttribute('aria-valuenow', '4');

        fireEvent.pointerUp(slider, { pointerId: 1, clientX: 98 });

        expect(slider).toHaveAttribute('aria-valuemin', '0');
        expect(slider).toHaveAttribute('aria-valuemax', '19');
    });

    it('dispatches no trimClipStart action when drag returns to current start bound', () => {
        render(<ClipInspector {...defaultProps} clip={{ ...defaultProps.clip, startBeat: 2 }} />);
        const slider = screen.getByRole('slider', { name: 'Trim clip start' });

        fireEvent.pointerDown(slider, { button: 0, pointerId: 1, clientX: 50 });
        fireEvent.pointerMove(slider, { pointerId: 1, clientX: 98 });
        fireEvent.pointerMove(slider, { pointerId: 1, clientX: 50 });
        fireEvent.pointerUp(slider, { pointerId: 1, clientX: 50 });

        expect(commandMocks.executeUserAppAction).not.toHaveBeenCalled();
        expect(slider).toHaveAttribute('aria-valuenow', '2');
    });

    it('dispatches no trimClipEnd action when drag returns to current end bound', () => {
        render(<ClipInspector {...defaultProps} />);
        const slider = screen.getByRole('slider', { name: 'Trim clip end' });

        fireEvent.pointerDown(slider, { button: 0, pointerId: 1, clientX: 100 });
        fireEvent.pointerMove(slider, { pointerId: 1, clientX: 52 });
        fireEvent.pointerMove(slider, { pointerId: 1, clientX: 100 });
        fireEvent.pointerUp(slider, { pointerId: 1, clientX: 100 });

        expect(commandMocks.executeUserAppAction).not.toHaveBeenCalled();
        expect(slider).toHaveAttribute('aria-valuenow', '8');
    });

    it('displays and parses audio trim offsets while keeping aria-valuenow in beat coordinates', () => {
        arrangementMocks.getClipEndLimit.mockReturnValue(13.5);
        render(
            <ClipInspector
                {...defaultProps}
                clip={{ ...defaultProps.clip, startBeat: 4, endBeat: 12, audioOffsetBeats: 2 }}
            />
        );

        const trimStart = screen.getByRole('slider', { name: 'Trim clip start' });
        const trimEnd = screen.getByRole('slider', { name: 'Trim clip end' });
        expect(trimStart).toHaveTextContent('2 beats');
        expect(trimStart).toHaveAttribute('aria-valuenow', '4');
        expect(trimEnd).toHaveTextContent('1.5 beats');
        expect(trimEnd).toHaveAttribute('aria-valuenow', '12');

        fireEvent.doubleClick(trimStart);
        const startInput = screen.getByRole('textbox', { name: 'Trim clip start' });
        expect(startInput).toHaveValue('2');
        fireEvent.change(startInput, { target: { value: '3' } });
        fireEvent.keyDown(startInput, { key: 'Enter' });

        expect(commandMocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'trimClipStart',
            payload: { clipId: 'clip-1', newStartBeat: 5 },
        });

        fireEvent.doubleClick(screen.getByRole('slider', { name: 'Trim clip end' }));
        const endInput = screen.getByRole('textbox', { name: 'Trim clip end' });
        expect(endInput).toHaveValue('1.5');
        fireEvent.change(endInput, { target: { value: '0.5' } });
        fireEvent.keyDown(endInput, { key: 'Enter' });

        expect(commandMocks.executeUserAppAction).toHaveBeenLastCalledWith({
            type: 'trimClipEnd',
            payload: { clipId: 'clip-1', newEndBeat: 13 },
        });
    });

    it('displays MIDI trim offsets as 0 beats at rest and translates typed trim offsets to clip beats', () => {
        render(
            <ClipInspector {...defaultProps} clip={{ ...defaultProps.clip, type: 'midi', startBeat: 8, endBeat: 16 }} />
        );

        const trimStart = screen.getByRole('slider', { name: 'Trim clip start' });
        const trimEnd = screen.getByRole('slider', { name: 'Trim clip end' });
        expect(trimStart).toHaveTextContent('0 beats');
        expect(trimStart).toHaveAttribute('aria-valuenow', '8');
        expect(trimEnd).toHaveTextContent('0 beats');
        expect(trimEnd).toHaveAttribute('aria-valuenow', '16');

        fireEvent.doubleClick(trimStart);
        const startInput = screen.getByRole('textbox', { name: 'Trim clip start' });
        expect(startInput).toHaveValue('0');
        fireEvent.change(startInput, { target: { value: '2' } });
        fireEvent.keyDown(startInput, { key: 'Enter' });

        expect(commandMocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'trimClipStart',
            payload: { clipId: 'clip-1', newStartBeat: 10 },
        });

        fireEvent.doubleClick(screen.getByRole('slider', { name: 'Trim clip end' }));
        const endInput = screen.getByRole('textbox', { name: 'Trim clip end' });
        expect(endInput).toHaveValue('0');
        fireEvent.change(endInput, { target: { value: '1.5' } });
        fireEvent.keyDown(endInput, { key: 'Enter' });

        expect(commandMocks.executeUserAppAction).toHaveBeenLastCalledWith({
            type: 'trimClipEnd',
            payload: { clipId: 'clip-1', newEndBeat: 14.5 },
        });
    });

    it('uses midiOffsetBeats for MIDI trim start display, inline input, and typed commit', () => {
        render(
            <ClipInspector
                {...defaultProps}
                clip={{ ...defaultProps.clip, type: 'midi', startBeat: 10, endBeat: 16, midiOffsetBeats: 2 }}
            />
        );

        const trimStart = screen.getByRole('slider', { name: 'Trim clip start' });
        expect(trimStart).toHaveTextContent('2 beats');
        expect(trimStart).toHaveAttribute('aria-valuenow', '10');

        fireEvent.doubleClick(trimStart);
        const startInput = screen.getByRole('textbox', { name: 'Trim clip start' });
        expect(startInput).toHaveValue('2');

        fireEvent.change(startInput, { target: { value: '0' } });
        fireEvent.keyDown(startInput, { key: 'Enter' });

        expect(commandMocks.executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'trimClipStart',
            payload: { clipId: 'clip-1', newStartBeat: 8 },
        });
    });

    it('moves only the left waveform trim line during trimStart drag preview', () => {
        arrangementMocks.getClipEndLimit.mockReturnValue(14);
        const { container } = render(
            <ClipInspector
                {...defaultProps}
                clip={{ ...defaultProps.clip, startBeat: 4, endBeat: 12, audioOffsetBeats: 2 }}
            />
        );

        const trimStartLine = container.querySelector('[data-handle="trimStart"] line');
        const trimEndLine = container.querySelector('[data-handle="trimEnd"] line');
        expect(trimStartLine).toHaveAttribute('x1', '38');
        expect(trimEndLine).toHaveAttribute('x1', '190');

        const slider = screen.getByRole('slider', { name: 'Trim clip start' });
        fireEvent.pointerDown(slider, { button: 0, pointerId: 1, clientX: 50 });
        fireEvent.pointerMove(slider, { pointerId: 1, clientX: 98 });

        expect(container.querySelector('[data-handle="trimStart"] line')).toHaveAttribute('x1', '76');
        expect(container.querySelector('[data-handle="trimEnd"] line')).toHaveAttribute('x1', '190');

        fireEvent.pointerCancel(slider, { pointerId: 1 });
    });

    it('renders Time stretch select for audio clips and dispatches setClipStretchMode on change', () => {
        render(<ClipInspector {...defaultProps} />);
        const select = screen.getByLabelText<HTMLSelectElement>('Time stretch');
        expect(select).toBeInTheDocument();
        expect(select.value).toBe('off');

        fireEvent.change(select, { target: { value: 'timestretch' } });

        expect(commandMocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'setClipStretchMode',
            payload: { clipId: 'clip-1', mode: 'timestretch' },
        });
    });

    it('does not render Time stretch select for midi clips', () => {
        render(<ClipInspector {...defaultProps} clip={{ ...defaultProps.clip, type: 'midi' }} />);
        expect(screen.queryByLabelText('Time stretch')).not.toBeInTheDocument();
    });

    it('renders Muted and Locked toggle pills and dispatches muteClip and lockClip when toggled', () => {
        render(<ClipInspector {...defaultProps} />);

        const muteButton = screen.getByRole('button', { name: 'Mute clip' });
        const lockButton = screen.getByRole('button', { name: 'Lock clip' });

        expect(muteButton).toHaveTextContent('Muted');
        expect(muteButton).toHaveAttribute('aria-pressed', 'false');
        expect(lockButton).toHaveTextContent('Locked');
        expect(lockButton).toHaveAttribute('aria-pressed', 'false');

        fireEvent.click(muteButton);
        expect(commandMocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'muteClip',
            payload: { clipId: 'clip-1', muted: true },
        });

        fireEvent.click(lockButton);
        expect(commandMocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'lockClip',
            payload: { clipId: 'clip-1', locked: true },
        });
    });

    it('renders Muted and Locked pills pressed and dispatches false when toggled from pressed', () => {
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

        const muteButton = screen.getByRole('button', { name: 'Mute clip' });
        const lockButton = screen.getByRole('button', { name: 'Lock clip' });

        expect(muteButton).toHaveAttribute('aria-pressed', 'true');
        expect(lockButton).toHaveAttribute('aria-pressed', 'true');

        fireEvent.click(muteButton);
        expect(commandMocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'muteClip',
            payload: { clipId: 'clip-1', muted: false },
        });

        fireEvent.click(lockButton);
        expect(commandMocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'lockClip',
            payload: { clipId: 'clip-1', locked: false },
        });
    });

    it('gives every clip color chip a distinct spoken label matching CLIP_COLOR_SWATCHES', () => {
        render(<ClipInspector {...defaultProps} />);
        const chips = screen.getAllByRole('radio', { name: /^Set color / });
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
        fireEvent.click(screen.getByRole('radio', { name: 'Set color muted coral' }));
        expect(commandMocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'setClipColor',
            payload: { clipId: 'clip-1', color: 'oklch(0.40 0.07 20)' },
        });
    });

    it('marks no color chip checked when clip.color is a custom color', () => {
        render(<ClipInspector {...defaultProps} clip={{ ...defaultProps.clip, color: '#123456' }} />);
        const chips = screen.getAllByRole('radio', { name: /^Set color / });
        expect(chips).toHaveLength(CLIP_COLOR_SWATCHES.length);
        for (const chip of chips) {
            expect(chip).toHaveAttribute('aria-checked', 'false');
            expect(chip.style.boxShadow).toBe('');
        }
    });

    it('marks only the matching clip color chip checked with inset box-shadow ring', () => {
        render(<ClipInspector {...defaultProps} clip={{ ...defaultProps.clip, color: 'oklch(0.40 0.07 20)' }} />);
        const selected = screen.getByRole('radio', { name: 'Set color muted coral' });
        expect(selected).toHaveAttribute('aria-checked', 'true');
        expect(selected.style.boxShadow).toContain('inset');

        const otherChips = screen.getAllByRole('radio', { name: /^Set color / }).filter((chip) => chip !== selected);
        expect(otherChips).toHaveLength(CLIP_COLOR_SWATCHES.length - 1);
        for (const chip of otherChips) {
            expect(chip).toHaveAttribute('aria-checked', 'false');
            expect(chip.style.boxShadow).toBe('');
        }
    });

    it('renders Follow action as "none" when unset and dispatches setClipFollowAction on change', () => {
        render(<ClipInspector {...defaultProps} />);
        const select = screen.getByLabelText<HTMLSelectElement>('Follow action');
        expect(select).toBeInTheDocument();
        expect(select.value).toBe('none');

        fireEvent.change(select, { target: { value: 'stop' } });

        expect(commandMocks.executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'setClipFollowAction',
            payload: { clipId: 'clip-1', followAction: 'stop' },
        });
    });

    it('renders Follow action when set and dispatches followAction: null when changed back to "none"', () => {
        render(<ClipInspector {...defaultProps} clip={{ ...defaultProps.clip, followAction: 'play_next' }} />);
        const select = screen.getByLabelText<HTMLSelectElement>('Follow action');
        expect(select.value).toBe('play_next');

        fireEvent.change(select, { target: { value: 'none' } });

        expect(commandMocks.executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'setClipFollowAction',
            payload: { clipId: 'clip-1', followAction: null },
        });
    });
});
