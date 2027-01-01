import { Profiler } from 'react';

import { act, render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';

import { PlayheadDisplay } from '../PlayheadDisplay';

const playheadPosition = vi.hoisted(() => ({ current: 0 }));
const { transportState, timeSignatureState, tempoMapState, markerState } = vi.hoisted(() => {
    function createTestStore<T>(initial: T) {
        let value = initial;
        const listeners = new Set<() => void>();
        function subscribe(listener: () => void): () => void {
            listeners.add(listener);
            return () => listeners.delete(listener);
        }
        return {
            get value() {
                return value;
            },
            set value(next: T) {
                value = next;
                for (const listener of listeners) {
                    listener();
                }
            },
            getSnapshot: () => value,
            subscribe,
            subscribeReact: subscribe,
        };
    }
    return {
        transportState: createTestStore({
            isPlaying: false,
            isRecording: false,
            playheadPosition: 0,
            timeSignatureNumerator: 4,
            timeSignatureDenominator: 4,
            tempo: 120,
            loopStart: 0,
            loopEnd: 0,
        }),
        timeSignatureState: createTestStore<{
            changes: Array<{ id: string; beat: number; numerator: number; denominator: number }>;
        }>({ changes: [] }),
        tempoMapState: createTestStore<{
            changes: Array<{ id: string; beat: number; tempo: number; curve: 'instant' | 'linear' }>;
        }>({ changes: [] }),
        markerState: createTestStore<{
            markers: never[];
            sections: Array<{ id: string; name: string; startBeat: number; endBeat: number; color: string }>;
        }>({ markers: [], sections: [] }),
    };
});
const toggleTimeDisplayMode = vi.hoisted(() => vi.fn());

vi.mock('#/modules/Arrangement/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/stores')>()),
    markerStore: markerState,
}));

vi.mock('#/modules/Transport/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/stores')>()),
    transportStore: transportState,
    timeSignatureMapStore: timeSignatureState,
    tempoMapStore: tempoMapState,
    playheadPositionRef: playheadPosition,
    readBarStartBeat: vi.fn(() => {
        throw new Error('Unexpected named-bar lookup in a PlayheadDisplay test');
    }),
}));

vi.mock('#/modules/Transport/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Transport/useCases')>();
    return {
        defaultTransportState: actual.defaultTransportState,
        createMusicalPositionProjector: actual.createMusicalPositionProjector,
    };
});

vi.mock('#/modules/WorkspaceShell/useCases/togglePanel/panelToggles/toggleTimeDisplayMode', () => ({
    toggleTimeDisplayMode,
}));

const renderWithTooltip = (ui: React.ReactElement) => {
    return render(<TooltipProvider>{ui}</TooltipProvider>);
};

describe('PlayheadDisplay', () => {
    beforeEach(() => {
        playheadPosition.current = 0;
        transportState.value = {
            isPlaying: false,
            isRecording: false,
            playheadPosition: 0,
            timeSignatureNumerator: 4,
            timeSignatureDenominator: 4,
            tempo: 120,
            loopStart: 0,
            loopEnd: 0,
        };
        timeSignatureState.value = { changes: [] };
        tempoMapState.value = { changes: [] };
        markerState.value = { markers: [], sections: [] };
        vi.clearAllMocks();
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    describe('musical mode (bars.beats.ticks)', () => {
        it('computes bar 1 / beat 1 / tick 000 for position 0 in 4/4', () => {
            renderWithTooltip(<PlayheadDisplay tempo={120} timeDisplayMode="musical" />);

            // Position 0 → bar 1 (Math.floor(0/4)+1), beat 1, tick 000.
            // bar and beat are both 1 at position 0 → two occurrences.
            expect(screen.getAllByText('1')).toHaveLength(2);
            expect(screen.getByText('000')).toBeInTheDocument();
        });

        it('computes bar/beat from a position spanning beats in 4/4', () => {
            // Position 5.5 beats: 4/4 → bar = floor(5/4)+1 = 2, beat = (5%4)+1 = 2.
            playheadPosition.current = 5.5;
            renderWithTooltip(<PlayheadDisplay tempo={120} timeDisplayMode="musical" />);

            // bar 2 (first 2 render as "2" then beat "2")
            const twos = screen.getAllByText('2');
            expect(twos.length).toBeGreaterThanOrEqual(2);
            // tick = floor(0.5 * 480) = 240
            expect(screen.getByText('240')).toBeInTheDocument();
        });

        it('preserves the canonical tick when the projector fraction rescales just below its integer', () => {
            playheadPosition.current = 0.257;
            renderWithTooltip(<PlayheadDisplay tempo={120} timeDisplayMode="musical" />);

            expect(screen.getByTestId('transport-playhead')).toHaveTextContent('1.1.123');
        });

        it('reads eighth-note beats and ticks in 7/8', () => {
            transportState.value = { ...transportState.value, timeSignatureNumerator: 7, timeSignatureDenominator: 8 };
            playheadPosition.current = 7.25;
            renderWithTooltip(<PlayheadDisplay tempo={120} timeDisplayMode="musical" />);

            expect(screen.getByTestId('transport-playhead')).toHaveTextContent('3.1.240');
        });

        it('starts bar 2 after three quarter notes in 6/8', () => {
            transportState.value = { ...transportState.value, timeSignatureNumerator: 6, timeSignatureDenominator: 8 };
            playheadPosition.current = 3;
            renderWithTooltip(<PlayheadDisplay tempo={120} timeDisplayMode="musical" />);
            expect(screen.getByTestId('transport-playhead')).toHaveTextContent('2.1.000');
        });

        it('reads shifted on-beat material from the canonical fractional meter grid', () => {
            timeSignatureState.value = {
                changes: [
                    { id: 'base', beat: 0, numerator: 3, denominator: 4 },
                    { id: 'carry', beat: 6 + 10 / 3, numerator: 3, denominator: 4 },
                ],
            };
            playheadPosition.current = 13 + 10 / 3;
            renderWithTooltip(<PlayheadDisplay tempo={120} timeDisplayMode="musical" />);
            expect(screen.getByTestId('transport-playhead')).toHaveTextContent('6.2.000');
        });

        it('repaints a paused readout when its meter map or default denominator changes', () => {
            playheadPosition.current = 5.5;
            renderWithTooltip(<PlayheadDisplay tempo={120} timeDisplayMode="musical" />);
            expect(screen.getByTestId('transport-playhead')).toHaveTextContent('2.2.240');
            act(() => {
                timeSignatureState.value = { changes: [{ id: 'change', beat: 5, numerator: 3, denominator: 8 }] };
            });
            expect(screen.getByTestId('transport-playhead')).toHaveTextContent('2.2.000');
            act(() => {
                timeSignatureState.value = { changes: [] };
                transportState.value = { ...transportState.value, timeSignatureDenominator: 8 };
            });
            expect(screen.getByTestId('transport-playhead')).toHaveTextContent('3.4.000');
        });

        it('switches the display mode when the readout is clicked', () => {
            renderWithTooltip(<PlayheadDisplay tempo={120} timeDisplayMode="musical" />);

            fireEvent.click(screen.getByRole('button', { name: /switch to wall-clock time/i }));
            expect(toggleTimeDisplayMode).toHaveBeenCalledTimes(1);
        });
    });

    describe('wall-clock mode (mm:ss.ms)', () => {
        it('formats 0:00.000 at position 0 with tempo 120', () => {
            renderWithTooltip(<PlayheadDisplay tempo={120} timeDisplayMode="time" />);

            // seconds = 0 / (120/60) = 0 → min 00, sec 00, ms 000
            // min and sec are both "00", so assert there are two of them.
            expect(screen.getAllByText('00')).toHaveLength(2);
            expect(screen.getByText('000')).toBeInTheDocument();
        });

        it('converts beats to seconds using tempo, then splits into m/s/ms', () => {
            // tempo 120 → 2 beats/sec. Position 125 beats = 62.5 seconds.
            // 62.5s → min 01, sec 02, ms 500.
            playheadPosition.current = 125;
            renderWithTooltip(<PlayheadDisplay tempo={120} timeDisplayMode="time" />);

            expect(screen.getByText('01')).toBeInTheDocument(); // min
            expect(screen.getByText('02')).toBeInTheDocument(); // sec
            expect(screen.getByText('500')).toBeInTheDocument(); // ms
        });

        it('uses the tempo to scale the conversion (tempo 60 = 1 beat/sec)', () => {
            // tempo 60 → 1 beat/sec. Position 65.25 beats = 65.25s → 1m 5s 250ms.
            playheadPosition.current = 65.25;
            renderWithTooltip(<PlayheadDisplay tempo={60} timeDisplayMode="time" />);

            expect(screen.getByText('01')).toBeInTheDocument(); // min
            expect(screen.getByText('05')).toBeInTheDocument(); // secs
            expect(screen.getByText('250')).toBeInTheDocument(); // ms
        });
    });

    describe('playing state', () => {
        it('updates fractional musical coordinates through the live frame callback', () => {
            const frameStart = 1_000;
            vi.spyOn(performance, 'now').mockReturnValue(frameStart);
            let animationFrameCallback: FrameRequestCallback | null = null;
            vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
                animationFrameCallback = callback;
                return 1;
            });
            vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
            transportState.value = { ...transportState.value, isPlaying: true };
            timeSignatureState.value = {
                changes: [
                    { id: 'base', beat: 0, numerator: 3, denominator: 4 },
                    { id: 'carry', beat: 6 + 10 / 3, numerator: 3, denominator: 4 },
                ],
            };
            renderWithTooltip(<PlayheadDisplay tempo={120} timeDisplayMode="musical" />);

            playheadPosition.current = 13 + 10 / 3;
            act(() => {
                animationFrameCallback!(frameStart + 17);
            });
            expect(screen.getByTestId('transport-playhead')).toHaveTextContent('6.2.000');
            playheadPosition.current = 14 + 10 / 3;
            act(() => {
                animationFrameCallback!(frameStart + 34);
            });
            expect(screen.getByTestId('transport-playhead')).toHaveTextContent('6.3.000');
        });

        it('requests no animation frame while stopped', () => {
            const request = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 7);

            renderWithTooltip(<PlayheadDisplay tempo={120} timeDisplayMode="musical" />);

            expect(request).not.toHaveBeenCalled();
        });

        it('cancels the pending frame and requests no other when playback stops', () => {
            const request = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 7);
            const cancel = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
            transportState.value = { ...transportState.value, isPlaying: true };
            renderWithTooltip(<PlayheadDisplay tempo={120} timeDisplayMode="musical" />);
            expect(request).toHaveBeenCalled();
            request.mockClear();
            cancel.mockClear();

            act(() => {
                transportState.value = { ...transportState.value, isPlaying: false };
            });

            expect(cancel).toHaveBeenCalledWith(7);
            expect(request).not.toHaveBeenCalled();
        });

        it('playing changes no colour', () => {
            renderWithTooltip(<PlayheadDisplay tempo={120} timeDisplayMode="musical" />);
            const readout = screen.getByTestId('transport-playhead');
            const stoppedClassName = readout.className;

            act(() => {
                transportState.value = { ...transportState.value, isPlaying: true };
            });

            expect(readout).toHaveClass('text-lit');
            expect(readout.className).toBe(stoppedClassName);
            expect(readout).not.toHaveAttribute('style');
        });

        it('bounds live position writes to 60 Hz without replacing segment text nodes', () => {
            const frameStart = 1_000;
            vi.spyOn(performance, 'now').mockReturnValue(frameStart);
            let animationFrameCallback: FrameRequestCallback | null = null;
            vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
                animationFrameCallback = callback;
                return 1;
            });
            vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
            transportState.value = { ...transportState.value, isPlaying: true, playheadPosition: 0 };
            renderWithTooltip(<PlayheadDisplay tempo={120} timeDisplayMode="musical" />);
            const segment = screen.getByText('000');
            const initialTextNode = segment.firstChild;

            playheadPosition.current = 0.25;
            act(() => {
                animationFrameCallback!(frameStart + 8);
            });
            expect(segment.textContent).toBe('000');

            playheadPosition.current = 0.5;
            act(() => {
                animationFrameCallback!(frameStart + 17);
            });
            expect(segment.textContent).toBe('240');
            expect(segment.firstChild).toBe(initialTextNode);
        });
    });

    describe('section at the playhead', () => {
        const intro = { id: 'intro', name: 'Intro', startBeat: 0, endBeat: 4, color: '' };
        const drop = { id: 'drop', name: 'Drop', startBeat: 8, endBeat: 16, color: '' };

        it('names the section at the playhead, with the full name as its title, and a dash in a gap', () => {
            markerState.value = { markers: [], sections: [intro, drop] };
            playheadPosition.current = 8;
            renderWithTooltip(<PlayheadDisplay tempo={120} timeDisplayMode="musical" />);
            const section = screen.getByTestId('transport-section');
            expect(section).toHaveTextContent('Drop');
            expect(section).toHaveAttribute('title', 'Drop');

            act(() => {
                playheadPosition.current = 4;
                transportState.value = { ...transportState.value, playheadPosition: 4 };
            });

            expect(section).toHaveTextContent('–');
            expect(section).toHaveAttribute('title', '–');
        });

        it.each([
            { state: 'no section', sections: [], shown: '–' },
            { state: 'a long name', sections: [{ ...intro, name: 'Second chorus, half time' }], shown: null },
        ])('keeps its width and truncates with $state at the playhead', ({ sections, shown }) => {
            markerState.value = { markers: [], sections };
            renderWithTooltip(<PlayheadDisplay tempo={120} timeDisplayMode="musical" />);

            const section = screen.getByTestId('transport-section');
            expect(section).toHaveTextContent(shown ?? 'Second chorus, half time');
            expect(section).toHaveClass('min-w-0', 'truncate', 'font-medium');
            expect(section.parentElement).toHaveClass('w-[74px]', 'shrink-0');
        });

        it('follows playback in the position frame loop without a React render', () => {
            const frameStart = 1_000;
            vi.spyOn(performance, 'now').mockReturnValue(frameStart);
            let animationFrameCallback: FrameRequestCallback | null = null;
            const request = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
                animationFrameCallback = callback;
                return 1;
            });
            vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
            markerState.value = { markers: [], sections: [intro, drop] };
            transportState.value = { ...transportState.value, isPlaying: true };
            const onRender = vi.fn();
            render(
                <Profiler id="playhead" onRender={onRender}>
                    <TooltipProvider>
                        <PlayheadDisplay tempo={120} timeDisplayMode="musical" />
                    </TooltipProvider>
                </Profiler>
            );
            const rendersAtStart = onRender.mock.calls.length;
            const section = screen.getByTestId('transport-section');
            expect(section).toHaveTextContent('Intro');

            playheadPosition.current = 9;
            act(() => {
                animationFrameCallback!(frameStart + 17);
            });

            expect(section).toHaveTextContent('Drop');
            expect(section).toHaveAttribute('title', 'Drop');
            expect(screen.getByTestId('transport-playhead')).toHaveTextContent('3.2.000');
            expect(onRender).toHaveBeenCalledTimes(rendersAtStart);
            // One loop: the start request, then one more from its only callback.
            expect(request).toHaveBeenCalledTimes(2);
        });

        it('returns to the first section when stopped while paused', () => {
            markerState.value = { markers: [], sections: [intro, drop] };
            playheadPosition.current = 9;
            transportState.value = { ...transportState.value, playheadPosition: 9 };
            renderWithTooltip(<PlayheadDisplay tempo={120} timeDisplayMode="musical" />);
            expect(screen.getByTestId('transport-section')).toHaveTextContent('Drop');

            act(() => {
                playheadPosition.current = 0;
                transportState.value = { ...transportState.value, playheadPosition: 0 };
            });

            expect(screen.getByTestId('transport-section')).toHaveTextContent('Intro');
            expect(screen.getByTestId('transport-playhead')).toHaveTextContent('1.1.000');
        });
    });

    describe('recording', () => {
        it.each([
            { isRecording: true, tone: 'text-state-record', other: 'text-lit' },
            { isRecording: false, tone: 'text-lit', other: 'text-state-record' },
        ])('draws the position in $tone when recording is $isRecording', ({ isRecording, tone, other }) => {
            transportState.value = { ...transportState.value, isRecording };
            renderWithTooltip(<PlayheadDisplay tempo={120} timeDisplayMode="musical" />);

            expect(screen.getByTestId('transport-playhead')).toHaveClass(tone);
            expect(screen.getByTestId('transport-playhead')).not.toHaveClass(other);
        });
    });

    describe('wall-clock identity', () => {
        const stepped = [
            { id: 'base', beat: 0, tempo: 120, curve: 'instant' as const },
            { id: 'step', beat: 8, tempo: 60, curve: 'instant' as const },
        ];

        it.each([
            { beat: 0, text: '00:00.000' },
            { beat: 4, text: '00:02.000' },
            { beat: 8, text: '00:04.000' },
            { beat: 16, text: '00:12.000' },
        ])('integrates the stepped clock at beat $beat', ({ beat, text }) => {
            tempoMapState.value = { changes: stepped };
            playheadPosition.current = beat;
            renderWithTooltip(<PlayheadDisplay tempo={120} timeDisplayMode="time" />);
            expect(screen.getByTestId('transport-playhead')).toHaveTextContent(text);
        });

        it.each([
            { beat: 0, text: '00:00.000' },
            { beat: 4, text: '00:02.301' },
            { beat: 8, text: '00:05.545' },
            { beat: 12, text: '00:09.545' },
        ])('integrates a linear ramp at beat $beat', ({ beat, text }) => {
            tempoMapState.value = {
                changes: [
                    { id: 'base', beat: 0, tempo: 120, curve: 'linear' },
                    { id: 'target', beat: 8, tempo: 60, curve: 'instant' },
                ],
            };
            playheadPosition.current = beat;
            renderWithTooltip(<PlayheadDisplay tempo={120} timeDisplayMode="time" />);
            expect(screen.getByTestId('transport-playhead')).toHaveTextContent(text);
        });

        it('repaints the parked clock when the tempo map changes', () => {
            playheadPosition.current = 16;
            renderWithTooltip(<PlayheadDisplay tempo={120} timeDisplayMode="time" />);
            const readout = screen.getByTestId('transport-playhead');
            expect(readout).toHaveTextContent('00:08.000');
            act(() => {
                tempoMapState.value = { changes: stepped };
            });
            expect(readout).toHaveTextContent('00:12.000');
        });

        it('reads the tempo map on playback frames without a React render', () => {
            const frameStart = 1_000;
            vi.spyOn(performance, 'now').mockReturnValue(frameStart);
            let animationFrameCallback: FrameRequestCallback | null = null;
            vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
                animationFrameCallback = callback;
                return 1;
            });
            vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
            tempoMapState.value = { changes: stepped };
            transportState.value = { ...transportState.value, isPlaying: true };
            const onRender = vi.fn();
            render(
                <Profiler id="playhead" onRender={onRender}>
                    <TooltipProvider>
                        <PlayheadDisplay tempo={120} timeDisplayMode="time" />
                    </TooltipProvider>
                </Profiler>
            );
            const rendersAtStart = onRender.mock.calls.length;
            playheadPosition.current = 16;
            act(() => {
                animationFrameCallback!(frameStart + 17);
            });
            expect(screen.getByTestId('transport-playhead')).toHaveTextContent('00:12.000');
            expect(onRender).toHaveBeenCalledTimes(rendersAtStart);
        });

        it('keeps the playhead test id in wall-clock mode', () => {
            playheadPosition.current = 125;
            renderWithTooltip(<PlayheadDisplay tempo={120} timeDisplayMode="time" />);

            expect(screen.getByTestId('transport-playhead')).toHaveTextContent('01:02.500');
        });
    });

    describe('stop while paused', () => {
        it('repaints to 1.1.000 when the store resets playheadPosition while not playing', () => {
            // Reproduces the stop-while-paused defect: the rAF loop is gated on
            // isPlaying, so once paused it never repaints again. A later Stop
            // sets the store's discrete playheadPosition to 0, and the component
            // must react to that write and snap the readout back to 1.1.000 —
            // not stay frozen at the paused beat.
            playheadPosition.current = 3.25;
            transportState.value = { ...transportState.value, isPlaying: false, playheadPosition: 3.25 };
            const { rerender } = renderWithTooltip(<PlayheadDisplay tempo={120} timeDisplayMode="musical" />);

            // Paused at 3.25: bar 1, beat 4, tick 120.
            expect(screen.getByText('120')).toBeInTheDocument();

            // Stop fires: ref and store both reset to 0.
            playheadPosition.current = 0;
            act(() => {
                transportState.value = { ...transportState.value, isPlaying: false, playheadPosition: 0 };
            });
            rerender(
                <TooltipProvider>
                    <PlayheadDisplay tempo={120} timeDisplayMode="musical" />
                </TooltipProvider>
            );

            // Readout snaps back to the start. tick 000 present, tick 120 gone.
            expect(screen.getByText('000')).toBeInTheDocument();
            expect(screen.queryByText('120')).not.toBeInTheDocument();
        });
    });
});
