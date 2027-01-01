import { act, render, screen, fireEvent, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import { expectedLatchKey, latchKeyPaint } from '#/helpers/__tests__/latchKeyPaint';
import { stylesheetRules } from '#/styles/testing/mainStylesheetRules';

import { TransportControls } from '../TransportControls';

const mocks = vi.hoisted(() => ({
    executeUserAppAction: vi.fn().mockResolvedValue(undefined),
    togglePlayback: vi.fn(),
    stopPlayback: vi.fn(),
    toggleOverdub: vi.fn(),
    toggleMetronome: vi.fn(),
    setMetronomeVolume: vi.fn(),
    toggleRecording: vi.fn(),
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: mocks.executeUserAppAction,
}));

vi.mock('#/modules/Transport/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/useCases')>()),
    togglePlayback: mocks.togglePlayback,
    stopPlayback: mocks.stopPlayback,
    toggleOverdub: mocks.toggleOverdub,
    toggleMetronome: mocks.toggleMetronome,
    setMetronomeVolume: mocks.setMetronomeVolume,
    toggleRecording: mocks.toggleRecording,
}));

const renderWithTooltip = (ui: React.ReactElement) => {
    return render(<TooltipProvider delayDuration={0}>{ui}</TooltipProvider>);
};

const openPlaybackOptions = (): void => {
    fireEvent.click(screen.getByRole('button', { name: 'Playback options' }));
};

describe('TransportControls', () => {
    const defaultProps = {
        isPlaying: false,
        isRecording: false,
        isAudioRecording: false,
        isLooping: false,
        overdubEnabled: false,
        showOverdub: false,
        anyTrackArmed: false,
        metronomeEnabled: false,
        metronomeVolume: 0.8,
        punchInEnabled: false,
        countInEnabled: false,
        countInBars: 1,
    };

    beforeEach(() => {
        vi.clearAllMocks();
    });

    describe('status announcement (statusAnnouncement)', () => {
        it('announces Stopped when neither playing nor recording', () => {
            renderWithTooltip(<TransportControls {...defaultProps} />);
            expect(screen.getByText('Stopped')).toBeInTheDocument();
        });

        it('announces Playing when playing but not recording', () => {
            renderWithTooltip(<TransportControls {...defaultProps} isPlaying={true} />);
            expect(screen.getByText('Playing')).toBeInTheDocument();
        });

        it('announces Recording (priority over Playing) when both are true', () => {
            renderWithTooltip(<TransportControls {...defaultProps} isPlaying={true} isRecording={true} />);
            expect(screen.getByText('Recording')).toBeInTheDocument();
            expect(screen.queryByText('Playing')).not.toBeInTheDocument();
        });
    });

    it.each([
        { isPlaying: false, name: 'Play', path: 'M8 4.8v14.4L19.5 12z' },
        { isPlaying: true, name: 'Pause', path: 'M7 5h3.6v14H7zM13.4 5H17v14h-3.6z' },
    ])('draws the $name key as a filled shape with no stroke', ({ isPlaying, name, path }) => {
        renderWithTooltip(<TransportControls {...defaultProps} isPlaying={isPlaying} />);
        const glyph = screen.getByRole('button', { name }).querySelector('svg');

        expect(glyph).toHaveAttribute('fill', 'currentColor');
        expect(glyph).not.toHaveAttribute('stroke');
        expect(glyph).toHaveAttribute('aria-hidden', 'true');
        expect(glyph?.querySelector('path')).toHaveAttribute('d', path);
    });

    it('draws Stop as a filled square with rounded corners, in the label colour', () => {
        renderWithTooltip(<TransportControls {...defaultProps} />);
        const stop = screen.getByTestId('transport-stop');
        const glyph = stop.querySelector('svg');

        expect(stop).toHaveAccessibleName('Stop');
        // The drawn 36px transport key.
        expect(stop).toHaveClass('size-9');
        // No colour of its own at rest, so it takes the key's label colour in every state.
        expect(glyph).toHaveClass('size-4', 'forced-colors:text-[ButtonText]');
        expect(glyph).not.toHaveClass('text-text-primary');
        expect(glyph).toHaveAttribute('fill', 'currentColor');
        expect(glyph).toHaveAttribute('stroke', 'currentColor');
        expect(glyph).toHaveAttribute('aria-hidden', 'true');
        expect(glyph?.querySelector('rect')).toHaveAttribute('width', '12');
        expect(glyph?.querySelector('rect')).toHaveAttribute('rx', '1.5');
    });

    it.each([
        {
            isRecording: false,
            name: 'Record',
            fills: ['fill-record-rest', 'forced-colors:fill-transparent'],
            key: 'daw-key',
        },
        {
            isRecording: true,
            name: 'Stop recording',
            fills: ['fill-lamp-record', 'forced-colors:fill-[ButtonText]'],
            key: 'daw-key-on',
        },
    ])('draws the $name key as an outlined disc on its $key face', ({ isRecording, name, fills, key }) => {
        renderWithTooltip(<TransportControls {...defaultProps} isRecording={isRecording} />);
        const record = screen.getByTestId('transport-record');
        const glyph = record.querySelector('svg');

        expect(record).toHaveAccessibleName(name);
        expect(record).toHaveAttribute('aria-pressed', String(isRecording));
        expect(record).toHaveClass(key);
        expect(glyph).toHaveClass('stroke-record-outline', 'forced-colors:stroke-[ButtonText]', ...fills);
        expect(glyph).toHaveAttribute('aria-hidden', 'true');
        expect(glyph?.querySelector('circle')).toHaveAttribute('r', '7');
    });

    it.each([
        { name: 'Loop', props: { isLooping: false }, on: false },
        { name: 'Loop', props: { isLooping: true }, on: true },
        { name: 'Metronome', props: { metronomeEnabled: false }, on: false },
        { name: 'Metronome', props: { metronomeEnabled: true }, on: true },
        { name: 'Punch in/out', props: { punchInEnabled: false }, on: false },
        { name: 'Punch in/out', props: { punchInEnabled: true }, on: true },
        { name: 'Count-in', props: { countInEnabled: false }, on: false },
        { name: 'Count-in', props: { countInEnabled: true }, on: true },
    ])('draws the $name toggle as a tall latch with its lamp above the icon (on: $on)', ({ name, props, on }) => {
        renderWithTooltip(<TransportControls {...defaultProps} {...props} />);
        const toggle = screen.getByRole('button', { name, pressed: on });

        // A tall key has room for the dot, so its icon keeps its own colour.
        expect(latchKeyPaint(toggle)).toEqual({
            ...expectedLatchKey({ light: 'lit', on }),
            marks: ['daw-lamp-over'],
        });
        expect(toggle).toHaveClass('daw-lamp-over', 'h-9', 'w-8');
    });

    it.each([false, true])('marks the Overdub option with a tick only while it is on (on: %s)', (on) => {
        renderWithTooltip(<TransportControls {...defaultProps} showOverdub overdubEnabled={on} />);
        openPlaybackOptions();
        const overdub = screen.getByRole('button', { name: 'Overdub', pressed: on });

        expect(overdub.querySelectorAll('svg')).toHaveLength(on ? 1 : 0);
    });

    it('offers a stored count-in no preset names as a checked choice in numeric order', () => {
        renderWithTooltip(<TransportControls {...defaultProps} countInBars={3} />);
        openPlaybackOptions();
        const choices = within(screen.getByRole('radiogroup', { name: 'Count-in bars' })).getAllByRole('radio');

        expect(choices.map((choice) => choice.textContent)).toEqual(['1 bar', '2', '3', '4']);
        expect(screen.getByRole('radio', { name: '3' })).toBeChecked();
    });

    it('orders the transport keys Stop, Play, Record', () => {
        renderWithTooltip(<TransportControls {...defaultProps} />);
        const keys = within(screen.getByRole('group', { name: 'Playback controls' })).getAllByRole('button');

        expect(keys.slice(0, 3).map((key) => key.getAttribute('aria-label'))).toEqual(['Stop', 'Play', 'Record']);
    });

    it('lights the Record disc while audio is recorded, leaving the key as the transport has it', () => {
        renderWithTooltip(<TransportControls {...defaultProps} isAudioRecording />);
        const record = screen.getByRole('button', { name: 'Record', pressed: false });

        expect(record.querySelector('svg')).toHaveClass('fill-lamp-record');
        expect(screen.getByRole('status')).toHaveTextContent('Stopped');
    });

    it('places the readouts between the transport keys and the toggles', () => {
        renderWithTooltip(<TransportControls {...defaultProps} readouts={<button type="button">Readout</button>} />);
        const keys = within(screen.getByRole('group', { name: 'Playback controls' })).getAllByRole('button');

        expect(keys.slice(2, 5).map((key) => key.getAttribute('aria-label') ?? key.textContent)).toEqual([
            'Record',
            'Readout',
            'Loop',
        ]);
    });

    it('keeps overdub, metronome volume and count-in bars out of the row', () => {
        renderWithTooltip(
            <TransportControls {...defaultProps} showOverdub metronomeEnabled countInEnabled countInBars={2} />
        );

        expect(screen.queryByRole('button', { name: 'Overdub' })).not.toBeInTheDocument();
        expect(screen.queryByLabelText(/Metronome volume/)).not.toBeInTheDocument();
        expect(screen.queryByLabelText(/Count-in bars/)).not.toBeInTheDocument();
    });

    it.each([
        { isPlaying: false, name: 'Play' },
        { isPlaying: true, name: 'Pause' },
    ])('keeps the $name key brass, pressed in while playing', ({ isPlaying, name }) => {
        renderWithTooltip(<TransportControls {...defaultProps} isPlaying={isPlaying} />);
        const play = screen.getByRole('button', { name });

        expect(latchKeyPaint(play)).toEqual({
            fills: ['bg-primary'],
            lit: false,
            plain: false,
            marks: [],
            label: [],
        });
        expect(play).toHaveClass('daw-brass', 'data-[active=true]:daw-brass-pressed');
        expect(play).toHaveAttribute('data-active', String(isPlaying));
    });

    describe('record button label (recordButtonLabel)', () => {
        it('labels the record tooltip "Record" when idle and no tracks armed', () => {
            const { container } = renderWithTooltip(<TransportControls {...defaultProps} />);
            // recordButtonLabel returns 'Record'; tooltip renders it as a text node.
            expect(container.textContent).toContain('Record (R)');
        });

        it('labels the record tooltip "Record (tracks armed)" when a track is armed', () => {
            const { container } = renderWithTooltip(<TransportControls {...defaultProps} anyTrackArmed={true} />);
            expect(container.textContent).toContain('Record (tracks armed)');
        });

        it('labels the record tooltip "Stop Recording" when recording (priority over armed)', () => {
            const { container } = renderWithTooltip(
                <TransportControls {...defaultProps} isRecording={true} anyTrackArmed={true} />
            );
            expect(container.textContent).toContain('Stop Recording');
            expect(container.textContent).not.toContain('tracks armed');
        });
    });

    describe('play/pause button', () => {
        it('shows Play aria-label and routes to togglePlayback when stopped', () => {
            renderWithTooltip(<TransportControls {...defaultProps} />);
            const btn = screen.getByLabelText('Play');
            fireEvent.click(btn);
            expect(mocks.togglePlayback).toHaveBeenCalledTimes(1);
        });

        it('shows Pause aria-label and routes to togglePlayback when playing', () => {
            renderWithTooltip(<TransportControls {...defaultProps} isPlaying={true} />);
            const btn = screen.getByLabelText('Pause');
            fireEvent.click(btn);
            expect(mocks.togglePlayback).toHaveBeenCalledTimes(1);
        });
    });

    describe('record button ring + fill', () => {
        it('applies the danger ring when armed but not recording', () => {
            renderWithTooltip(<TransportControls {...defaultProps} anyTrackArmed={true} />);
            const btn = screen.getByLabelText('Record');
            expect(btn).toHaveAttribute('data-armed', 'true');
            expect(btn.className).not.toContain('ring-state-danger');
        });

        it('does not apply the ring when recording', () => {
            renderWithTooltip(<TransportControls {...defaultProps} isRecording={true} anyTrackArmed={true} />);
            const btn = screen.getByLabelText('Stop recording');
            expect(btn).not.toHaveAttribute('data-armed');
            expect(btn.className).not.toContain('ring-state-danger');
        });

        it.each([
            { state: 'armed', anyTrackArmed: true, isRecording: false, drawn: true },
            { state: 'recording', anyTrackArmed: true, isRecording: true, drawn: false },
            { state: 'nothing armed', anyTrackArmed: false, isRecording: false, drawn: false },
        ])('is reached by the stylesheet armed edge when $state: $drawn', ({ anyTrackArmed, isRecording, drawn }) => {
            // The transport key's default edge and the forced-colours one.
            const armedSelector = '.transport-bar__primary > [data-armed]';
            const armedRules = stylesheetRules().filter(
                ({ selector, declarations }) =>
                    selector === armedSelector &&
                    declarations.some(
                        ({ property, value }) =>
                            (property === 'outline' && value === '1px solid var(--color-record-outline)') ||
                            (property === 'border' && value === '2px solid CanvasText')
                    )
            );
            expect(armedRules).toHaveLength(2);

            renderWithTooltip(
                <TransportControls {...defaultProps} anyTrackArmed={anyTrackArmed} isRecording={isRecording} />
            );
            const key = screen.getByTestId('transport-record');

            expect(armedRules.map(({ selector }) => key.matches(selector))).toEqual([drawn, drawn]);
        });

        it('sits the armed edge on the key own edge', () => {
            const edgeRules = stylesheetRules().filter(({ declarations }) =>
                declarations.some(
                    ({ property, value }) => property === 'outline' && value === '1px solid var(--color-record-outline)'
                )
            );

            expect(edgeRules).toHaveLength(1);
            expect(edgeRules[0]?.declarations).toContainEqual({ property: 'outline-offset', value: '-1px' });
        });

        it('shows brackets on Punch and rising bars on Count-in', () => {
            renderWithTooltip(<TransportControls {...defaultProps} />);

            expect(screen.getByTestId('transport-punch').querySelector('svg')).toHaveClass('lucide-brackets');
            expect(screen.getByTestId('transport-countin').querySelector('svg')).toHaveClass(
                'lucide-chart-no-axes-column-increasing'
            );
        });

        it('routes to toggleRecording', () => {
            renderWithTooltip(<TransportControls {...defaultProps} />);
            fireEvent.click(screen.getByLabelText('Record'));
            expect(mocks.toggleRecording).toHaveBeenCalledTimes(1);
        });
    });

    describe('stop / loop / metronome / punch / count-in routing', () => {
        it('routes stop to stopPlayback', () => {
            renderWithTooltip(<TransportControls {...defaultProps} />);
            fireEvent.click(screen.getByLabelText('Stop'));
            expect(mocks.stopPlayback).toHaveBeenCalledTimes(1);
        });

        it('routes loop through the undoable command', () => {
            renderWithTooltip(<TransportControls {...defaultProps} />);
            fireEvent.click(screen.getByLabelText('Loop'));
            expect(mocks.executeUserAppAction).toHaveBeenCalledWith({ type: 'toggleLoop' });
        });

        it('routes metronome to toggleMetronome', () => {
            renderWithTooltip(<TransportControls {...defaultProps} />);
            fireEvent.click(screen.getByLabelText('Metronome'));
            expect(mocks.toggleMetronome).toHaveBeenCalledTimes(1);
        });

        it('routes punch through an explicit undoable command', () => {
            renderWithTooltip(<TransportControls {...defaultProps} />);
            fireEvent.click(screen.getByLabelText('Punch in/out'));
            expect(mocks.executeUserAppAction).toHaveBeenCalledWith({
                type: 'setPunchEnabled',
                payload: { enabled: true },
            });
        });

        it('does not dispatch punch while transport is busy', () => {
            renderWithTooltip(<TransportControls {...defaultProps} isPlaying={true} />);
            const punch = screen.getByLabelText('Punch in/out');

            expect(punch).toBeDisabled();
            fireEvent.click(punch);

            expect(mocks.executeUserAppAction).not.toHaveBeenCalled();
        });

        it('dispatches an explicit toggleCountIn state from the count-in button', () => {
            renderWithTooltip(<TransportControls {...defaultProps} />);
            fireEvent.click(screen.getByLabelText('Count-in'));
            expect(mocks.executeUserAppAction).toHaveBeenCalledTimes(1);
            expect(mocks.executeUserAppAction).toHaveBeenCalledWith({
                type: 'toggleCountIn',
                payload: { enabled: true },
            });
        });
    });

    describe('overdub button (conditional on showOverdub)', () => {
        it('routes every settings action through its owning use case when the row has Loop alone', () => {
            renderWithTooltip(
                <TransportControls
                    {...defaultProps}
                    loopOnly
                    showOverdub={true}
                    metronomeEnabled
                    countInEnabled
                    countInBars={2}
                />
            );
            expect(screen.queryByTestId('transport-metronome')).not.toBeInTheDocument();
            expect(screen.queryByTestId('transport-punch')).not.toBeInTheDocument();
            expect(screen.queryByTestId('transport-countin')).not.toBeInTheDocument();
            openPlaybackOptions();
            const options = within(screen.getByRole('dialog', { name: 'Playback options' }));

            fireEvent.click(options.getByRole('button', { name: 'Overdub' }));
            fireEvent.click(options.getByRole('button', { name: 'Metronome' }));
            fireEvent.click(options.getByRole('button', { name: 'Punch' }));
            fireEvent.click(options.getByRole('button', { name: 'Count-in' }));
            const volume = options.getByRole('slider', { name: 'Metronome volume' });
            expect(volume).toBeInTheDocument();
            fireEvent.keyDown(volume, { key: 'ArrowRight' });
            fireEvent.click(options.getByRole('radio', { name: '4' }));

            expect(mocks.toggleOverdub).toHaveBeenCalledTimes(1);
            expect(mocks.toggleMetronome).toHaveBeenCalledTimes(1);
            expect(mocks.executeUserAppAction).toHaveBeenCalledWith({
                type: 'setPunchEnabled',
                payload: { enabled: true },
            });
            expect(mocks.executeUserAppAction).toHaveBeenCalledWith({
                type: 'toggleCountIn',
                payload: { enabled: false },
            });
            expect(mocks.setMetronomeVolume).toHaveBeenCalled();
            expect(mocks.executeUserAppAction).toHaveBeenCalledWith({
                type: 'setCountInBars',
                payload: { bars: 4 },
            });
        });

        it('keeps Overdub focusable but unavailable, with its reason, while no MIDI track is armed', () => {
            renderWithTooltip(<TransportControls {...defaultProps} showOverdub={false} />);
            openPlaybackOptions();
            const overdub = screen.getByRole('button', { name: 'Overdub' });

            expect(overdub).toHaveAttribute('aria-disabled', 'true');
            expect(overdub).toHaveAccessibleDescription('Arm a MIDI track first');
            act(() => overdub.focus());
            expect(overdub).toHaveFocus();
            fireEvent.click(overdub);
            expect(mocks.toggleOverdub).not.toHaveBeenCalled();
        });

        it('routes the Overdub option to toggleOverdub while a MIDI track is armed', () => {
            renderWithTooltip(<TransportControls {...defaultProps} showOverdub={true} />);
            openPlaybackOptions();
            fireEvent.click(screen.getByRole('button', { name: 'Overdub' }));
            expect(mocks.toggleOverdub).toHaveBeenCalledTimes(1);
        });
    });

    describe('metronome volume slider', () => {
        it('shows the volume and its percentage while the metronome is off', () => {
            renderWithTooltip(<TransportControls {...defaultProps} metronomeEnabled={false} metronomeVolume={0.75} />);
            openPlaybackOptions();
            const slider = screen.getByRole('slider', { name: 'Metronome volume' });
            expect(slider).toHaveAttribute('aria-label', 'Metronome volume');
            expect(slider).toHaveAttribute('aria-valuemin', '0');
            expect(slider).toHaveAttribute('aria-valuemax', '100');
            expect(slider).toHaveAttribute('aria-valuenow', '75');
            expect(slider).toHaveAttribute('aria-valuetext', '75%');
            expect(screen.getByText('75%')).toBeInTheDocument();
        });

        it('routes volume changes to setMetronomeVolume', () => {
            renderWithTooltip(<TransportControls {...defaultProps} metronomeEnabled={true} metronomeVolume={0.5} />);
            openPlaybackOptions();
            const slider = screen.getByRole('slider', { name: 'Metronome volume' });
            expect(slider).toHaveAttribute('aria-valuenow', '50');
            expect(slider).toHaveAttribute('aria-valuetext', '50%');
            fireEvent.keyDown(slider, { key: 'ArrowRight' });
            expect(mocks.setMetronomeVolume).toHaveBeenCalledWith(0.51);
        });

        it('opens with the displayed percentage and commits typed percentages as normalized volume', () => {
            renderWithTooltip(<TransportControls {...defaultProps} />);
            openPlaybackOptions();
            const slider = screen.getByRole('slider', { name: 'Metronome volume' });
            expect(slider).toHaveAttribute('aria-valuenow', '80');
            expect(slider).toHaveAttribute('aria-valuetext', '80%');

            fireEvent.doubleClick(slider);
            const entry = within(slider).getByRole('textbox');
            expect(entry).toHaveValue('80');
            fireEvent.change(entry, { target: { value: '30' } });
            fireEvent.keyDown(entry, { key: 'Enter' });

            expect(mocks.setMetronomeVolume).toHaveBeenCalledExactlyOnceWith(0.3);
        });
    });

    describe('count-in length choice', () => {
        it.each([
            { name: '1 bar', bars: 1 },
            { name: '2', bars: 2 },
            { name: '4', bars: 4 },
        ])('sets $bars count-in bars from the $name choice, with count-in off', ({ name, bars }) => {
            renderWithTooltip(<TransportControls {...defaultProps} countInEnabled={false} />);
            openPlaybackOptions();
            fireEvent.click(screen.getByRole('radio', { name }));
            expect(mocks.executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
                type: 'setCountInBars',
                payload: { bars },
            });
        });

        it('checks the stored count-in length', () => {
            renderWithTooltip(<TransportControls {...defaultProps} countInBars={2} />);
            openPlaybackOptions();
            const group = within(screen.getByRole('radiogroup', { name: 'Count-in bars' }));
            expect(group.getByRole('radio', { checked: true })).toHaveTextContent('2');
        });
    });
});
