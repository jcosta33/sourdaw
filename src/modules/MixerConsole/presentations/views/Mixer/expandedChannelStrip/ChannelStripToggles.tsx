import { type ReactElement, type ReactNode } from 'react';

import { Ear, ShieldCheck } from 'lucide-react';

import { LatchButton } from '#/components/daw/LatchButton';
import { Row } from '#/components/layout';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { getTrackEligibility } from '#/modules/Arrangement/stores';
import { cn } from '#/utils/Styles/cn';

import { type Track } from '../../../../models/TrackViewTypes';
import { type ChannelStripActions } from '../../../hooks/useChannelStripActions';
import { HiddenChannelBadge } from '../HiddenChannelBadge';
import { type ChannelStripWidth } from '../MixerStripFrame';

type ToggleProps = {
    track: Track;
    actions: ChannelStripActions;
};

type MarksProps = { track: Track; width: ChannelStripWidth };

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

/** A bus shows the key only while armed; other strips that can arm keep it where their width has room. */
const keepsUnarmedKey = (track: Track): boolean => track.kind !== 'bus' && getTrackEligibility(track.kind).acceptsArm;

/** An armed track always has its key, wherever its width draws one. */
const showsArmKey = (track: Track): boolean => track.armed || keepsUnarmedKey(track);

/** The stylesheet sets this on a key that a short dock draws only while armed. */
const isLeftOutWhenOff = (key: HTMLElement): boolean =>
    window.getComputedStyle(key).getPropertyValue('--mixer-arm-left-out') !== '';

type ArmKeyProps = ToggleProps & {
    /** Whether disarming leaves no key where this one stands. */
    leavesOnDisarm: boolean;
    /** What the tooltip says after the key's name. */
    note?: string;
};

/** The record key: a ring while off, lit while the track is armed. */
export function ArmKey({ track, actions, leavesOnDisarm, note }: ArmKeyProps): ReactElement {
    let name = 'Arm';
    // A border, so that forced colours still draw the ring.
    let dotClassName = 'border-[1.2px] border-current';
    if (track.armed) {
        name = 'Disarm';
        dotClassName = 'bg-current';
    }
    const tooltip = [name, note].filter(Boolean).join(', ');

    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <LatchButton
                    active={track.armed}
                    variant="record"
                    size="icon-sm"
                    aria-label={name}
                    className={KEY_HIT_AREA}
                    onClick={(event) => {
                        event.stopPropagation();
                        const key = event.currentTarget;
                        if (track.armed && (leavesOnDisarm || isLeftOutWhenOff(key))) {
                            focusStrip(key);
                        }
                        actions.toggleArm();
                    }}
                >
                    <span aria-hidden="true" className={cn('size-[7px] rounded-full', dotClassName)} />
                </LatchButton>
            </TooltipTrigger>
            <TooltipContent>{tooltip}</TooltipContent>
        </Tooltip>
    );
}

type ArmRowProps = {
    children?: ReactNode;
    armed?: boolean;
    /** A level is being set, so a short dock shows it instead of the key. */
    setting?: boolean;
};

/** The row a narrow strip keeps above its value, empty on a strip with no key so all faders are one length. */
export const ArmRow = ({ children, armed = false, setting = false }: ArmRowProps): ReactElement => (
    <div
        className="mixer-arm-row relative flex w-full shrink-0 justify-center"
        data-armed={armed || undefined}
        data-setting={setting || undefined}
    >
        {children}
    </div>
);

type StripArmRowProps = ToggleProps & {
    setting: boolean;
    /** The set level as written, for the tooltip of a key that may stand in its place. */
    level: string;
};

/** A narrow strip's Arm row, with the key on a track that can be armed. */
export const StripArmRow = ({ track, actions, setting, level }: StripArmRowProps): ReactElement => {
    let note: string | undefined;
    if (track.armed) {
        note = `gain ${level} dB`;
    }
    let key: ReactNode = null;
    if (showsArmKey(track)) {
        const leavesOnDisarm = !keepsUnarmedKey(track);
        key = <ArmKey track={track} actions={actions} leavesOnDisarm={leavesOnDisarm} note={note} />;
    }
    return (
        <ArmRow armed={track.armed} setting={setting}>
            {key}
        </ArmRow>
    );
};

const isMonitoringOn = (track: Track): boolean => track.inputMonitoring === 'on';

export const hasStripMarks = (track: Track): boolean => track.soloSafe || track.hidden || isMonitoringOn(track);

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
 * The marks drawn before the value; the others are only read out. They hang off a number centred on the strip,
 * so the room beside "−12.3" is one mark on a narrow or normal strip and two on a wide one, and none on a
 * normal strip whose armed key stands there.
 */
export function visibleStripMarks(track: Track, width: ChannelStripWidth): StripMark[] {
    if (track.armed && width === 'normal') {
        return [];
    }
    const room = width === 'wide' ? 2 : 1;
    return trackMarks(track).slice(0, room);
}

/** What the name's tooltip says for the marks that are not drawn. */
export function describeUnseenMarks(track: Track, width: ChannelStripWidth): string[] {
    const visible = visibleStripMarks(track, width);
    return trackMarks(track)
        .filter((mark) => !visible.includes(mark))
        .map((mark) => MARK_NAMES[mark]);
}

/** What hangs before the value: solo safe, input monitoring and hidden. */
export const ChannelStripMarks = ({ track, width }: MarksProps): ReactElement => {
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

type MuteSoloProps = ToggleProps & {
    /** A wide strip has room for its Arm key after M and S. */
    width: ChannelStripWidth;
};

export const ChannelStripMuteSolo = ({ track, actions, width }: MuteSoloProps): ReactElement => {
    let armKey: ReactNode = null;
    if (width === 'wide' && showsArmKey(track)) {
        const leavesOnDisarm = !keepsUnarmedKey(track);
        armKey = <ArmKey track={track} actions={actions} leavesOnDisarm={leavesOnDisarm} />;
    }
    return (
        <Row justify="center" gap={2} className="shrink-0">
            <MuteToggle track={track} actions={actions} />
            <SoloToggle track={track} actions={actions} />
            {armKey}
        </Row>
    );
};
