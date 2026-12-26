import { type ReactElement, type ReactNode } from 'react';

import { Row } from '#/components/layout';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { toggleMetronome } from '#/modules/Transport/useCases';

import { PlaybackOptions } from './PlaybackOptions';
import { TransportPrimaryKeys } from './TransportPrimaryKeys';
import { TransportToggleKeys } from './TransportToggleKeys';

type TransportControlsProps = {
    isPlaying: boolean;
    isRecording: boolean;
    isAudioRecording: boolean;
    isLooping: boolean;
    overdubEnabled: boolean;
    /** A MIDI track is armed, so there is something to overdub onto. */
    showOverdub: boolean;
    anyTrackArmed: boolean;
    metronomeEnabled: boolean;
    metronomeVolume: number;
    punchInEnabled: boolean;
    countInEnabled: boolean;
    countInBars: number;
    /** Leaves Loop as the only toggle in the row; the playback options keep them all. */
    loopOnly?: boolean;
    /** The row has no Ripple and Follow keys, so the playback options hold them. */
    holdsRippleAndFollow?: boolean;
    hasTimelineSurface?: boolean;
    /** The readouts that sit between the transport keys and the toggles. */
    readouts?: ReactNode;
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
    holdsRippleAndFollow = false,
    hasTimelineSurface = false,
    readouts,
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
    const punchLocked = isPlaying || isRecording;
    const narrowToggles = [
        { label: 'Metronome', pressed: metronomeEnabled, onToggle: toggleMetronome },
        { label: 'Punch', pressed: punchInEnabled, disabled: punchLocked, onToggle: setPunchEnabled },
        { label: 'Count-in', pressed: countInEnabled, onToggle: toggleCountIn },
    ];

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
                <PlaybackOptions
                    barToggles={loopOnly ? narrowToggles : []}
                    holdsRippleAndFollow={holdsRippleAndFollow}
                    hasTimelineSurface={hasTimelineSurface}
                    overdubEnabled={overdubEnabled}
                    overdubAvailable={showOverdub}
                    metronomeVolume={metronomeVolume}
                    countInBars={countInBars}
                />
            </Row>
        </Row>
    );
};
