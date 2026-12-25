import { type ReactElement } from 'react';

import { Repeat, Scissors, ListOrdered, Layers } from 'lucide-react';

import { LatchButton } from '#/components/daw/LatchButton';
import { Row } from '#/components/layout';
import { Slider } from '#/components/ui/slider';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { toggleOverdub, toggleMetronome, setMetronomeVolume } from '#/modules/Transport/useCases';

import { TransportValuePill } from '../../components/Transport/TransportValuePill';

type LoopAndOverdubKeysProps = {
    isLooping: boolean;
    overdubEnabled: boolean;
    showOverdub: boolean;
    compact: boolean;
    toggleLoop: () => void;
};

type MetronomeKeysProps = {
    metronomeEnabled: boolean;
    metronomeVolume: number;
    compact: boolean;
};

type PunchKeyProps = {
    punchInEnabled: boolean;
    isPlaying: boolean;
    isRecording: boolean;
    compact: boolean;
    setPunchEnabled: () => void;
};

type CountInKeysProps = {
    countInEnabled: boolean;
    countInBars: number;
    compact: boolean;
    toggleCountIn: () => void;
    cycleCountInBars: () => void;
};

type TransportToggleKeysProps = LoopAndOverdubKeysProps & MetronomeKeysProps & PunchKeyProps & CountInKeysProps;

const LoopAndOverdubKeys = ({
    isLooping,
    overdubEnabled,
    showOverdub,
    compact,
    toggleLoop,
}: LoopAndOverdubKeysProps): ReactElement => (
    <>
        <Tooltip>
            <TooltipTrigger asChild>
                <LatchButton
                    active={isLooping}
                    variant="lit"
                    size="icon"
                    aria-label="Loop"
                    aria-pressed={isLooping}
                    onClick={toggleLoop}
                    data-testid="transport-loop"
                >
                    <Repeat className="size-3.5" aria-hidden="true" />
                </LatchButton>
            </TooltipTrigger>
            <TooltipContent>Loop (L)</TooltipContent>
        </Tooltip>

        {!compact && showOverdub ? (
            <Tooltip>
                <TooltipTrigger asChild>
                    <LatchButton
                        active={overdubEnabled}
                        variant="lit"
                        size="icon"
                        aria-label="Overdub"
                        aria-pressed={overdubEnabled}
                        onClick={toggleOverdub}
                    >
                        <Layers className="size-3.5" aria-hidden="true" />
                    </LatchButton>
                </TooltipTrigger>
                <TooltipContent>MIDI Overdub (+)</TooltipContent>
            </Tooltip>
        ) : null}
    </>
);

const MetronomeKeys = ({ metronomeEnabled, metronomeVolume, compact }: MetronomeKeysProps): ReactElement => (
    <>
        {!compact ? (
            <Tooltip>
                <TooltipTrigger asChild>
                    <LatchButton
                        active={metronomeEnabled}
                        variant="lit"
                        size="icon"
                        aria-label="Metronome"
                        aria-pressed={metronomeEnabled}
                        onClick={toggleMetronome}
                        data-testid="transport-metronome"
                    >
                        <svg
                            className="size-3.5"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            aria-hidden="true"
                        >
                            <path d="M12 2L6 22h12L12 2z" />
                            <path d="M12 12l4-8" />
                        </svg>
                    </LatchButton>
                </TooltipTrigger>
                <TooltipContent>Metronome (M)</TooltipContent>
            </Tooltip>
        ) : null}

        {!compact && metronomeEnabled ? (
            <Tooltip>
                <TooltipTrigger asChild>
                    <Row className="px-2 py-1">
                        <Slider
                            min={0}
                            max={1}
                            step={0.01}
                            value={[metronomeVolume]}
                            onValueChange={(val) => setMetronomeVolume(val[0] ?? 0)}
                            className="w-16 h-3"
                            aria-label={`Metronome volume: ${Math.round(metronomeVolume * 100)}%`}
                        />
                    </Row>
                </TooltipTrigger>
                <TooltipContent>Metronome volume: {Math.round(metronomeVolume * 100)}%</TooltipContent>
            </Tooltip>
        ) : null}
    </>
);

const PunchKey = ({
    punchInEnabled,
    isPlaying,
    isRecording,
    compact,
    setPunchEnabled,
}: PunchKeyProps): ReactElement => (
    <>
        {!compact ? (
            <Tooltip>
                <TooltipTrigger asChild>
                    <LatchButton
                        active={punchInEnabled}
                        variant="lit"
                        size="icon"
                        aria-label="Punch in/out"
                        aria-pressed={punchInEnabled}
                        disabled={isPlaying || isRecording}
                        onClick={setPunchEnabled}
                        data-testid="transport-punch"
                    >
                        <Scissors className="size-3.5" aria-hidden="true" />
                    </LatchButton>
                </TooltipTrigger>
                <TooltipContent>Punch In/Out (I)</TooltipContent>
            </Tooltip>
        ) : null}
    </>
);

const CountInKeys = ({
    countInEnabled,
    countInBars,
    compact,
    toggleCountIn,
    cycleCountInBars,
}: CountInKeysProps): ReactElement => (
    <>
        {!compact ? (
            <Tooltip>
                <TooltipTrigger asChild>
                    <LatchButton
                        active={countInEnabled}
                        variant="lit"
                        size="icon"
                        aria-label="Count-in"
                        aria-pressed={countInEnabled}
                        onClick={toggleCountIn}
                        data-testid="transport-countin"
                    >
                        <ListOrdered className="size-3.5" aria-hidden="true" />
                    </LatchButton>
                </TooltipTrigger>
                <TooltipContent>Count-in</TooltipContent>
            </Tooltip>
        ) : null}

        {!compact && countInEnabled ? (
            <Tooltip>
                <TooltipTrigger asChild>
                    <TransportValuePill
                        active
                        onClick={cycleCountInBars}
                        aria-label={`Count-in bars: ${countInBars}. Click to cycle.`}
                    >
                        {countInBars}
                    </TransportValuePill>
                </TooltipTrigger>
                <TooltipContent>Count-in bars (click to cycle 1→2→4)</TooltipContent>
            </Tooltip>
        ) : null}
    </>
);

export const TransportToggleKeys = (props: TransportToggleKeysProps): ReactElement => (
    <>
        <LoopAndOverdubKeys {...props} />
        <MetronomeKeys {...props} />
        <PunchKey {...props} />
        <CountInKeys {...props} />
    </>
);
