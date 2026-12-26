import { type ReactElement, type ReactNode } from 'react';

import { Row } from '#/components/layout';
import { executeUserAppAction } from '#/modules/Command/useCases';

import { TransportPrimaryKeys } from './TransportPrimaryKeys';
import { TransportSettings } from './TransportSettings';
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
    /** Leaves Loop as the only toggle in the row; the settings popover keeps them all. */
    loopOnly?: boolean;
    /** The readouts that sit between the transport keys and the toggles. */
    readouts?: ReactNode;
    /** Controls the shell adds below the transport settings. */
    settingsExtras?: ReactNode;
};

const getStatusAnnouncement = ({ isPlaying, isRecording }: { isPlaying: boolean; isRecording: boolean }): string => {
    if (isRecording) {
        return 'Recording';
    }
    if (isPlaying) {
        return 'Playing';
    }
    return 'Stopped';
};

const getNextCountInBars = (bars: number): number => {
    if (bars >= 4) {
        return 1;
    }
    if (bars >= 2) {
        return 4;
    }
    if (bars >= 1) {
        return 2;
    }
    return 1;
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
    loopOnly = false,
    readouts,
    settingsExtras,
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
        dispatchTransportAction({ type: 'setCountInBars', payload: { bars: getNextCountInBars(countInBars) } });
    };
    const punchLocked = isPlaying || isRecording;

    return (
        <Row shrink={false} className="transport-bar__keys" role="group" aria-label="Playback controls">
            <span className="sr-only" aria-live="polite" role="status">
                {getStatusAnnouncement({ isPlaying, isRecording })}
            </span>
            <TransportPrimaryKeys
                isPlaying={isPlaying}
                isRecording={isRecording}
                isAudioRecording={isAudioRecording}
                anyTrackArmed={anyTrackArmed}
            />
            {readouts}
            <Row gap={2} shrink={false} className="transport-bar__toggles">
                <TransportToggleKeys
                    isLooping={isLooping}
                    metronomeEnabled={metronomeEnabled}
                    punchInEnabled={punchInEnabled}
                    countInEnabled={countInEnabled}
                    punchLocked={punchLocked}
                    loopOnly={loopOnly}
                    onToggleLoop={toggleLoop}
                    onTogglePunch={setPunchEnabled}
                    onToggleCountIn={toggleCountIn}
                />
                <TransportSettings
                    overdubEnabled={overdubEnabled}
                    showOverdub={showOverdub}
                    metronomeEnabled={metronomeEnabled}
                    metronomeVolume={metronomeVolume}
                    punchInEnabled={punchInEnabled}
                    countInEnabled={countInEnabled}
                    countInBars={countInBars}
                    punchLocked={punchLocked}
                    onTogglePunch={setPunchEnabled}
                    onToggleCountIn={toggleCountIn}
                    onCycleCountInBars={cycleCountInBars}
                >
                    {settingsExtras}
                </TransportSettings>
            </Row>
        </Row>
    );
};
