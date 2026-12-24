import { type ReactElement, type ReactNode } from 'react';

import { AudioLines, Circle, Ellipsis, Monitor, Music, Radio } from 'lucide-react';

import { LatchButton } from '#/components/daw/LatchButton';
import { Button } from '#/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { cn } from '#/utils/Styles/cn';

import { type InputMonitoring, type Track } from '../../../models/Track';
import { setInputMonitoring } from '../../../useCases/setTrackGainPan/setInputMonitoring';
import { INPUT_MONITORING_CYCLE } from '../../../useCases/toggleTrackState/toggleInputMonitoring';
import { toggleVariationLanes } from '../../../useCases/toggleTrackState/toggleVariationLanes';

import { openTrackMenu } from './openTrackMenu';
import { VariationLanesButton } from './VariationLanesButton';

const TRACK_KIND_ICON: Partial<Record<Track['kind'], typeof Music>> = {
    audio: AudioLines,
    midi: Music,
    bus: Radio,
    master: Monitor,
};

const INPUT_MONITORING_LABEL: Record<InputMonitoring, string> = {
    auto: 'Auto',
    on: 'On',
    off: 'Off',
};

/** A latch key draws its own shadow, so its focus ring is an outline. */
export const ROW_KEY_CLASS =
    'shrink-0 focus-visible:outline-1 focus-visible:outline-solid focus-visible:outline-offset-1 focus-visible:outline-border-focus';

/** Width of one drawn control and the gap after it, which the name leaves free while it is on. */
const SLOT_PITCH_PX = 22;

/** How many of the row's secondary controls are switched on and so stay drawn at rest. */
function countSwitchedOn(track: Track): number {
    const switches = [track.showVariationLanes === true, track.inputMonitoring === 'on', track.armed];
    return switches.filter(Boolean).length;
}

/** The room the name gives up to the controls that stay drawn. */
export const TrackRowActionsSpace = ({ track }: { track: Track }): ReactElement => (
    <span aria-hidden="true" style={{ width: countSwitchedOn(track) * SLOT_PITCH_PX }} />
);

/**
 * A place in the group. At rest it takes no room unless what it holds is switched on; it stays in the
 * tab order either way, and pointing at the row or keyboard focus inside it draws it.
 */
const Slot = ({ shownAtRest, children }: { shownAtRest: boolean; children: ReactNode }): ReactElement => (
    <span
        data-rest={shownAtRest ? 'shown' : 'hidden'}
        className={cn(
            'flex h-5 shrink-0 justify-center',
            shownAtRest
                ? '*:pointer-events-auto mr-0.5 w-5'
                : 'w-0 overflow-clip opacity-0 row-reveal:*:pointer-events-auto row-reveal:mr-0.5 row-reveal:w-5 row-reveal:overflow-visible row-reveal:opacity-100'
        )}
    >
        {children}
    </span>
);

function MonitorButton({ track }: { track: Track }): ReactElement {
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <LatchButton
                    active={track.inputMonitoring === 'on'}
                    variant="play"
                    size="icon-sm"
                    className={ROW_KEY_CLASS}
                    aria-label={`Input monitoring for ${track.name}: ${INPUT_MONITORING_LABEL[track.inputMonitoring]}`}
                    onClick={(event) => {
                        event.stopPropagation();
                        setInputMonitoring(track.id, INPUT_MONITORING_CYCLE[track.inputMonitoring]);
                    }}
                >
                    {INPUT_MONITORING_LABEL[track.inputMonitoring][0]}
                </LatchButton>
            </TooltipTrigger>
            <TooltipContent side="bottom">
                Input monitoring: {INPUT_MONITORING_LABEL[track.inputMonitoring]}
            </TooltipContent>
        </Tooltip>
    );
}

function ArmButton({ track }: { track: Track }): ReactElement {
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <LatchButton
                    active={track.armed}
                    variant="record"
                    size="icon-sm"
                    className={ROW_KEY_CLASS}
                    aria-label={track.armed ? `Disarm ${track.name}` : `Arm ${track.name}`}
                    data-testid={`track-arm-${track.id}`}
                    onClick={(event) => {
                        event.stopPropagation();
                        void executeUserAppAction({
                            type: 'armTrack',
                            payload: { trackId: track.id, armed: !track.armed },
                        });
                    }}
                >
                    <Circle className={cn('size-2.5', track.armed ? 'fill-state-record' : '')} aria-hidden="true" />
                </LatchButton>
            </TooltipTrigger>
            <TooltipContent side="bottom">{track.armed ? 'Disarm' : 'Arm for recording'}</TooltipContent>
        </Tooltip>
    );
}

function MoreButton({ track, isSelected }: { track: Track; isSelected: boolean }): ReactElement {
    return (
        <span
            className={cn(
                'flex h-5 w-0 shrink-0 justify-center overflow-clip opacity-0',
                'row-reveal:*:pointer-events-auto row-reveal:w-5 row-reveal:overflow-visible row-reveal:opacity-100',
                // Without a pointer that can hover, the selected row is how the menu is reached.
                isSelected
                    ? '[@media(hover:none)]:*:pointer-events-auto [@media(hover:none)]:w-5 [@media(hover:none)]:opacity-100'
                    : ''
            )}
        >
            <Button
                variant="ghost"
                size="icon-xs"
                type="button"
                aria-label={`More actions for ${track.name}`}
                aria-haspopup="menu"
                data-testid={`track-more-${track.id}`}
                className="size-5 text-text-secondary"
                onClick={(event) => {
                    event.stopPropagation();
                    openTrackMenu(event.currentTarget);
                }}
            >
                <Ellipsis aria-hidden="true" />
            </Button>
        </span>
    );
}

/**
 * The row's secondary controls, laid over the end of the name so that drawing them never moves it.
 * In a column too narrow for one line they wrap.
 */
export const TrackRowActions = ({ track, isSelected }: { track: Track; isSelected: boolean }): ReactElement => {
    const KindIcon = TRACK_KIND_ICON[track.kind];

    return (
        // Only the buttons take the pointer, so a double-click beside them still reaches the name.
        <div className="track-row-actions pointer-events-none absolute inset-y-0 right-0 flex max-w-full flex-wrap content-center items-center justify-end">
            {KindIcon ? (
                <span className="flex *:*:pointer-events-none! @max-[199px]/track-header:hidden">
                    <Slot shownAtRest={false}>
                        <KindIcon className="size-3 self-center text-text-tertiary" aria-hidden="true" />
                    </Slot>
                </span>
            ) : null}
            <Slot shownAtRest={track.showVariationLanes === true}>
                <VariationLanesButton
                    trackName={track.name}
                    pressed={track.showVariationLanes === true}
                    onToggle={() => toggleVariationLanes(track.id)}
                />
            </Slot>
            {track.kind === 'audio' || track.kind === 'midi' ? (
                <Slot shownAtRest={track.inputMonitoring === 'on'}>
                    <MonitorButton track={track} />
                </Slot>
            ) : null}
            <Slot shownAtRest={track.armed}>
                <ArmButton track={track} />
            </Slot>
            <MoreButton track={track} isSelected={isSelected} />
        </div>
    );
};
