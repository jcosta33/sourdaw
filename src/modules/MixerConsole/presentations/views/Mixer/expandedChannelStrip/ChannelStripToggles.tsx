import { type ReactElement } from 'react';

import { Ear, ShieldCheck } from 'lucide-react';

import { LatchButton } from '#/components/daw/LatchButton';
import { Row } from '#/components/layout';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';

import { type Track } from '../../../../models/TrackViewTypes';
import { type ChannelStripActions } from '../../../hooks/useChannelStripActions';
import { HiddenChannelBadge } from '../HiddenChannelBadge';

type ToggleProps = {
    track: Track;
    actions: ChannelStripActions;
};

/** M and S are drawn 20 by 18 and 8 apart: each takes 2 to either side and 3 above and below. */
const KEY_HIT_AREA = 'after:-inset-x-0.5 after:-inset-y-[3px]';

export function MuteToggle({ track, actions }: ToggleProps): ReactElement {
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <LatchButton
                    active={track.muted}
                    variant="mute"
                    size="icon-sm"
                    aria-label={track.muted ? 'Unmute' : 'Mute'}
                    data-testid={`channel-mute-${track.id}`}
                    className={KEY_HIT_AREA}
                    onClick={(event) => {
                        event.stopPropagation();
                        actions.toggleMute();
                    }}
                >
                    M
                </LatchButton>
            </TooltipTrigger>
            <TooltipContent>{track.muted ? 'Unmute' : 'Mute'}</TooltipContent>
        </Tooltip>
    );
}

function SoloToggle({ track, actions }: ToggleProps): ReactElement {
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <LatchButton
                    active={track.soloed}
                    variant="solo"
                    size="icon-sm"
                    aria-label={track.soloed ? 'Unsolo' : 'Solo'}
                    data-testid={`channel-solo-${track.id}`}
                    className={KEY_HIT_AREA}
                    onClick={(event) => {
                        event.stopPropagation();
                        actions.toggleSolo(event.metaKey || event.ctrlKey);
                    }}
                >
                    S
                </LatchButton>
            </TooltipTrigger>
            <TooltipContent>{track.soloed ? 'Unsolo' : 'Solo (⌘ click for additive)'}</TooltipContent>
        </Tooltip>
    );
}

/** The red key that stands beside the value while the track is armed. */
function DisarmKey({ actions }: { actions: ChannelStripActions }): ReactElement {
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <LatchButton
                    active
                    variant="record"
                    size="icon-sm"
                    aria-label="Disarm"
                    className={KEY_HIT_AREA}
                    onClick={(event) => {
                        event.stopPropagation();
                        // Disarming removes this key, so the strip takes the focus first.
                        event.currentTarget.closest<HTMLElement>('[role="row"]')?.focus();
                        actions.toggleArm();
                    }}
                >
                    <span aria-hidden="true" className="size-[7px] rounded-full bg-current" />
                </LatchButton>
            </TooltipTrigger>
            <TooltipContent>Disarm</TooltipContent>
        </Tooltip>
    );
}

const isMonitoringOn = (track: Track): boolean => track.inputMonitoring === 'on';

export const hasStripMarks = (track: Track): boolean =>
    track.armed || track.soloSafe || track.hidden || isMonitoringOn(track);

/** The marks that are only read out while the armed key stands in their place. */
export function describeHiddenMarks(track: Track): string[] {
    if (!track.armed) {
        return [];
    }
    const marks: string[] = [];
    if (track.soloSafe) {
        marks.push('Solo safe');
    }
    if (track.hidden) {
        marks.push('Hidden');
    }
    if (isMonitoringOn(track)) {
        marks.push('Input monitoring on');
    }
    return marks;
}

const markClassName = (armed: boolean): string => (armed ? 'sr-only' : 'size-[11px] shrink-0 text-state-active');

/** What stands before the value: the armed key, solo safe, input monitoring and hidden. */
export const ChannelStripMarks = ({ track, actions }: ToggleProps): ReactElement => (
    <>
        {track.armed ? <DisarmKey actions={actions} /> : null}
        {/* The line has room for the key and the value alone, so beside the key the others are only read out. */}
        {track.soloSafe ? (
            <ShieldCheck role="img" aria-label="Solo safe" className={markClassName(track.armed)} />
        ) : null}
        {isMonitoringOn(track) ? (
            <Ear role="img" aria-label="Input monitoring on" className={markClassName(track.armed)} />
        ) : null}
        <HiddenChannelBadge hidden={track.hidden} trackId={track.id} screenReaderOnly={track.armed} />
    </>
);

export const ChannelStripMuteSolo = ({ track, actions }: ToggleProps): ReactElement => (
    <Row justify="center" gap={2} className="shrink-0">
        <MuteToggle track={track} actions={actions} />
        <SoloToggle track={track} actions={actions} />
    </Row>
);
