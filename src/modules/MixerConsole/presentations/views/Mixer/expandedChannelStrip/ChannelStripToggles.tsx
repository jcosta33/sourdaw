import { type ReactElement } from 'react';

import { Circle, Ear, ShieldCheck } from 'lucide-react';

import { LatchButton } from '#/components/daw/LatchButton';
import { Row } from '#/components/layout';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { cn } from '#/utils/Styles/cn';

import { type Track } from '../../../../models/TrackViewTypes';
import { type ChannelStripActions } from '../../../hooks/useChannelStripActions';

type ToggleProps = {
    track: Track;
    actions: ChannelStripActions;
};

function MuteToggle({ track, actions }: ToggleProps): ReactElement {
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <LatchButton
                    active={track.muted}
                    size="icon-sm"
                    aria-label={track.muted ? 'Unmute' : 'Mute'}
                    data-testid={`channel-mute-${track.id}`}
                    className={cn(
                        'font-bold text-[10px] focus-visible:[outline:2px_solid_var(--color-state-selection)] focus-visible:outline-offset-1',
                        'data-[active=true]:bg-state-mute! data-[active=true]:bg-none! data-[active=true]:shadow-none! data-[active=true]:[&>span]:text-primary-foreground'
                    )}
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
                    variant="cyan"
                    size="icon-sm"
                    aria-label={track.soloed ? 'Unsolo' : 'Solo'}
                    data-testid={`channel-solo-${track.id}`}
                    className="font-bold text-[10px]"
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

function ArmToggle({ track, actions }: ToggleProps): ReactElement {
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <LatchButton
                    active={track.armed}
                    variant="red"
                    size="icon-sm"
                    aria-label={track.armed ? 'Disarm' : 'Arm'}
                    className=""
                    onClick={(event) => {
                        event.stopPropagation();
                        actions.toggleArm();
                    }}
                >
                    <Circle className={cn('size-3', track.armed && 'fill-state-record')} />
                </LatchButton>
            </TooltipTrigger>
            <TooltipContent>{track.armed ? 'Disarm' : 'Arm for recording'}</TooltipContent>
        </Tooltip>
    );
}

function MonitoringToggle({ track, actions }: ToggleProps): ReactElement {
    const isMonitoring = track.inputMonitoring === 'on';
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <LatchButton
                    active={isMonitoring}
                    variant="mint"
                    size="icon-sm"
                    aria-label={isMonitoring ? 'Disable monitoring' : 'Enable monitoring'}
                    className=""
                    onClick={(event) => {
                        event.stopPropagation();
                        actions.toggleMonitoring();
                    }}
                >
                    <Ear className={cn('size-3', isMonitoring && 'fill-state-play/30')} />
                </LatchButton>
            </TooltipTrigger>
            <TooltipContent>Input monitoring</TooltipContent>
        </Tooltip>
    );
}

export const ChannelStripToggles = ({ track, actions }: ToggleProps): ReactElement => (
    <Row wrap align="stretch" justify="center" gap={1}>
        <MuteToggle track={track} actions={actions} />
        <SoloToggle track={track} actions={actions} />
        <ArmToggle track={track} actions={actions} />
        {track.kind === 'audio' ? <MonitoringToggle track={track} actions={actions} /> : null}
        {track.soloSafe ? <ShieldCheck className="size-3 text-state-active" aria-label="Solo safe" /> : null}
    </Row>
);
