import { type ReactElement } from 'react';

import { SlidersHorizontal } from 'lucide-react';

import { DawTransportCluster } from '#/components/daw/DawTransportCluster';
import { Button } from '#/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '#/components/ui/popover';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { toggleOverdub, toggleMetronome, setMetronomeVolume } from '#/modules/Transport/useCases';

import { TransportPrimaryKeys } from './TransportPrimaryKeys';
import { TransportSettingsContent } from './TransportSettings';
import { TransportToggleKeys } from './TransportToggleKeys';

type TransportControlsProps = {
    isPlaying: boolean;
    isRecording: boolean;
    isAudioRecording: boolean;
    isLooping: boolean;
    overdubEnabled: boolean;
    showOverdub: boolean;
    anyTrackArmed: boolean;
    metronomeEnabled: boolean;
    metronomeVolume: number;
    punchInEnabled: boolean;
    countInEnabled: boolean;
    countInBars: number;
    compact?: boolean;
};

export const TransportControls = ({
    isPlaying,
    isRecording,
    isAudioRecording,
    isLooping,
    overdubEnabled,
    showOverdub,
    anyTrackArmed,
    metronomeEnabled,
    metronomeVolume,
    punchInEnabled,
    countInEnabled,
    countInBars,
    compact = false,
}: TransportControlsProps): ReactElement => {
    const dispatchTransportAction = (action: Parameters<typeof executeUserAppAction>[0]): void => {
        void executeUserAppAction(action).catch(() => undefined);
    };
    const toggleLoop = (): void => {
        dispatchTransportAction({ type: 'toggleLoop' });
    };
    const setPunchEnabled = (): void => {
        dispatchTransportAction({ type: 'setPunchEnabled', payload: { enabled: !punchInEnabled } });
    };
    const toggleCountIn = (): void => {
        dispatchTransportAction({ type: 'toggleCountIn', payload: { enabled: !countInEnabled } });
    };
    const cycleCountInBars = (): void => {
        let next: number;
        if (countInBars >= 4) {
            next = 1;
        } else if (countInBars >= 2) {
            next = 4;
        } else if (countInBars >= 1) {
            next = 2;
        } else {
            next = 1;
        }
        dispatchTransportAction({ type: 'setCountInBars', payload: { bars: next } });
    };
    const statusAnnouncement = (): string => {
        if (isRecording) {
            return 'Recording';
        }
        if (isPlaying) {
            return 'Playing';
        }
        return 'Stopped';
    };
    const renderSettingsContent = (includeSecondaryActions: boolean): ReactElement => (
        <TransportSettingsContent
            includeSecondaryActions={includeSecondaryActions}
            overdubEnabled={overdubEnabled}
            showOverdub={showOverdub}
            metronomeEnabled={metronomeEnabled}
            metronomeVolume={metronomeVolume}
            punchInEnabled={punchInEnabled}
            countInEnabled={countInEnabled}
            countInBars={countInBars}
            isPlaying={isPlaying}
            isRecording={isRecording}
            onToggleOverdub={toggleOverdub}
            onToggleMetronome={toggleMetronome}
            onSetMetronomeVolume={setMetronomeVolume}
            onTogglePunch={setPunchEnabled}
            onToggleCountIn={toggleCountIn}
            onCycleCountInBars={cycleCountInBars}
        />
    );

    return (
        <DawTransportCluster tone="well" role="group" aria-label="Playback controls">
            <span className="sr-only" aria-live="polite" role="status">
                {statusAnnouncement()}
            </span>
            <TransportPrimaryKeys
                isPlaying={isPlaying}
                isRecording={isRecording}
                isAudioRecording={isAudioRecording}
                anyTrackArmed={anyTrackArmed}
            />
            <TransportToggleKeys
                isPlaying={isPlaying}
                isRecording={isRecording}
                isLooping={isLooping}
                overdubEnabled={overdubEnabled}
                showOverdub={showOverdub}
                metronomeEnabled={metronomeEnabled}
                metronomeVolume={metronomeVolume}
                punchInEnabled={punchInEnabled}
                countInEnabled={countInEnabled}
                countInBars={countInBars}
                compact={compact}
                toggleLoop={toggleLoop}
                setPunchEnabled={setPunchEnabled}
                toggleCountIn={toggleCountIn}
                cycleCountInBars={cycleCountInBars}
            />
            <Popover key="transport-settings">
                <Tooltip>
                    <TooltipTrigger asChild>
                        <PopoverTrigger asChild>
                            <Button
                                variant="ghost"
                                size="icon-sm"
                                aria-label="Transport settings"
                                data-testid="transport-settings"
                            >
                                <SlidersHorizontal className="size-3.5" aria-hidden="true" />
                            </Button>
                        </PopoverTrigger>
                    </TooltipTrigger>
                    <TooltipContent>Transport settings</TooltipContent>
                </Tooltip>
                <PopoverContent align="center" aria-label="Transport settings">
                    {renderSettingsContent(true)}
                </PopoverContent>
            </Popover>
        </DawTransportCluster>
    );
};
