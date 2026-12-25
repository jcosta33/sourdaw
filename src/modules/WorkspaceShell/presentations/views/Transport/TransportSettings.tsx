import { type ReactElement } from 'react';

import { Scissors, ListOrdered, Layers } from 'lucide-react';

import { LatchButton } from '#/components/daw/LatchButton';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Slider } from '#/components/ui/slider';

type PlaybackSettingsProps = {
    includeSecondaryActions: boolean;
    overdubEnabled: boolean;
    showOverdub: boolean;
    metronomeEnabled: boolean;
    metronomeVolume: number;
    onToggleOverdub: () => void;
    onToggleMetronome: () => void;
    onSetMetronomeVolume: (value: number) => void;
};

type TakeSettingsProps = {
    includeSecondaryActions: boolean;
    punchInEnabled: boolean;
    countInEnabled: boolean;
    countInBars: number;
    isPlaying: boolean;
    isRecording: boolean;
    onTogglePunch: () => void;
    onToggleCountIn: () => void;
    onCycleCountInBars: () => void;
};

type TransportSettingsContentProps = PlaybackSettingsProps & TakeSettingsProps;

const PlaybackSettings = ({
    includeSecondaryActions,
    overdubEnabled,
    showOverdub,
    metronomeEnabled,
    metronomeVolume,
    onToggleOverdub,
    onToggleMetronome,
    onSetMetronomeVolume,
}: PlaybackSettingsProps): ReactElement => (
    <>
        {includeSecondaryActions && showOverdub ? (
            <LatchButton
                active={overdubEnabled}
                variant="lit"
                size="sm"
                aria-label="Overdub"
                aria-pressed={overdubEnabled}
                onClick={onToggleOverdub}
                className="w-full justify-start"
            >
                <Layers className="size-3.5" aria-hidden="true" />
                Overdub
            </LatchButton>
        ) : null}
        {includeSecondaryActions ? (
            <LatchButton
                active={metronomeEnabled}
                variant="lit"
                size="sm"
                aria-label="Metronome"
                aria-pressed={metronomeEnabled}
                onClick={onToggleMetronome}
                className="w-full justify-start"
            >
                Metronome
            </LatchButton>
        ) : null}
        {metronomeEnabled ? (
            <Row className="gap-2 px-1 py-1">
                <span className="text-[11px] text-text-secondary">Volume</span>
                <Slider
                    min={0}
                    max={1}
                    step={0.01}
                    value={[metronomeVolume]}
                    onValueChange={(val) => onSetMetronomeVolume(val[0] ?? 0)}
                    className="w-24 h-3"
                    aria-label={`Metronome volume: ${Math.round(metronomeVolume * 100)}%`}
                />
            </Row>
        ) : null}
    </>
);

const TakeSettings = ({
    includeSecondaryActions,
    punchInEnabled,
    countInEnabled,
    countInBars,
    isPlaying,
    isRecording,
    onTogglePunch,
    onToggleCountIn,
    onCycleCountInBars,
}: TakeSettingsProps): ReactElement => (
    <>
        {includeSecondaryActions ? (
            <LatchButton
                active={punchInEnabled}
                variant="lit"
                size="sm"
                aria-label="Punch in/out"
                aria-pressed={punchInEnabled}
                disabled={isPlaying || isRecording}
                onClick={onTogglePunch}
                className="w-full justify-start"
            >
                <Scissors className="size-3.5" aria-hidden="true" />
                Punch in/out
            </LatchButton>
        ) : null}
        {includeSecondaryActions ? (
            <LatchButton
                active={countInEnabled}
                variant="lit"
                size="sm"
                aria-label="Count-in"
                aria-pressed={countInEnabled}
                onClick={onToggleCountIn}
                className="w-full justify-start"
            >
                <ListOrdered className="size-3.5" aria-hidden="true" />
                Count-in
            </LatchButton>
        ) : null}
        {countInEnabled ? (
            <Button
                variant="ghost"
                size="sm"
                onClick={onCycleCountInBars}
                aria-label={`Count-in bars: ${countInBars}. Click to cycle.`}
                className="w-full justify-between"
            >
                Count-in bars <span>{countInBars}</span>
            </Button>
        ) : null}
    </>
);

export const TransportSettingsContent = (props: TransportSettingsContentProps): ReactElement => (
    <div className="space-y-2">
        <p className="px-1 text-[10px] font-semibold uppercase tracking-[0.18em] text-text-tertiary">
            Transport settings
        </p>
        <PlaybackSettings {...props} />
        <TakeSettings {...props} />
    </div>
);
