import { type ReactElement } from 'react';

import { Ear, ShieldCheck } from 'lucide-react';

import { LatchButton } from '#/components/daw/LatchButton';
import { Row } from '#/components/layout';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { cn } from '#/utils/Styles/cn';

import { type Track } from '../../../../models/TrackViewTypes';
import { type ChannelStripActions } from '../../../hooks/useChannelStripActions';
import { HiddenChannelBadge } from '../HiddenChannelBadge';
import { type ChannelStripWidth } from '../MixerStripFrame';

type ToggleProps = {
    track: Track;
    actions: ChannelStripActions;
};

type MarksProps = ToggleProps & { width: ChannelStripWidth };

/** M and S are drawn 20 by 18 and 8 apart: each takes 2 to either side and 3 above and below. */
const KEY_HIT_AREA = 'after:-inset-x-0.5 after:-inset-y-[3px]';

/** Takes the focus to the strip before a key removes itself, so it is not left on nothing. */
const focusStrip = (key: HTMLElement): void => {
    key.closest<HTMLElement>('[role="row"]')?.focus();
};

type MuteToggleProps = ToggleProps & {
    /** For a strip that shows the key only while muted. */
    leavesOnUnmute?: boolean;
};

export function MuteToggle({ track, actions, leavesOnUnmute = false }: MuteToggleProps): ReactElement {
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
                        if (leavesOnUnmute) {
                            focusStrip(event.currentTarget);
                        }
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
                        // Disarming removes this key.
                        focusStrip(event.currentTarget);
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

export type StripMark = 'soloSafe' | 'monitoring' | 'hidden';

const MARK_NAMES: Record<StripMark, string> = {
    soloSafe: 'Solo safe',
    monitoring: 'Input monitoring on',
    hidden: 'Hidden',
};

/** The marks a track carries, the one to keep longest first. */
function trackMarks(track: Track): StripMark[] {
    const marks: StripMark[] = [];
    if (track.soloSafe) {
        marks.push('soloSafe');
    }
    if (isMonitoringOn(track)) {
        marks.push('monitoring');
    }
    if (track.hidden) {
        marks.push('hidden');
    }
    return marks;
}

/**
 * The marks drawn before the value; the others are only read out. The line has room beside "-12.3" for one
 * mark on a narrow strip and two on a wider one, and for none beside the armed key.
 */
export function visibleStripMarks(track: Track, width: ChannelStripWidth): StripMark[] {
    if (track.armed) {
        return [];
    }
    const room = width === 'narrow' ? 1 : 2;
    return trackMarks(track).slice(0, room);
}

/** What the name's tooltip says for the marks that are not drawn. */
export function describeUnseenMarks(track: Track, width: ChannelStripWidth): string[] {
    const visible = visibleStripMarks(track, width);
    return trackMarks(track)
        .filter((mark) => !visible.includes(mark))
        .map((mark) => MARK_NAMES[mark]);
}

/** What stands before the value: the armed key, solo safe, input monitoring and hidden. */
export const ChannelStripMarks = ({ track, actions, width }: MarksProps): ReactElement => {
    const visible = visibleStripMarks(track, width);
    const markClassName = (mark: StripMark): string =>
        visible.includes(mark) ? 'size-[11px] shrink-0 text-state-active' : 'sr-only';
    // The shield is drawn in the number's tone. Alone it is what stands beside the number, and its drawing
    // sits far enough inside its box to need a pixel closer.
    let shieldClassName = markClassName('soloSafe');
    if (visible.includes('soloSafe')) {
        shieldClassName = cn(shieldClassName, 'text-text-secondary', visible.length === 1 && 'translate-x-px');
    }

    return (
        <>
            {track.armed ? <DisarmKey actions={actions} /> : null}
            {track.soloSafe ? (
                <ShieldCheck role="img" aria-label={MARK_NAMES.soloSafe} className={shieldClassName} />
            ) : null}
            {isMonitoringOn(track) ? (
                <Ear role="img" aria-label={MARK_NAMES.monitoring} className={markClassName('monitoring')} />
            ) : null}
            <HiddenChannelBadge
                hidden={track.hidden}
                trackId={track.id}
                screenReaderOnly={!visible.includes('hidden')}
            />
        </>
    );
};

export const ChannelStripMuteSolo = ({ track, actions }: ToggleProps): ReactElement => (
    <Row justify="center" gap={2} className="shrink-0">
        <MuteToggle track={track} actions={actions} />
        <SoloToggle track={track} actions={actions} />
    </Row>
);
