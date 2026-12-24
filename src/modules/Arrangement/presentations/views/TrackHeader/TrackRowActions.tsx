import { type ReactElement, type ReactNode } from 'react';

import { Circle, Ellipsis } from 'lucide-react';

import { LatchButton } from '#/components/daw/LatchButton';
import { Button } from '#/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { cn } from '#/utils/Styles/cn';

import { type InputMonitoring, type Track } from '../../../models/Track';
import { setInputMonitoring } from '../../../useCases/setTrackGainPan/setInputMonitoring';
import { INPUT_MONITORING_CYCLE } from '../../../useCases/toggleTrackState/toggleInputMonitoring';
import { toggleVariationLanes } from '../../../useCases/toggleTrackState/toggleVariationLanes';

import { focusTrackRow, openTrackMenu } from './openTrackMenu';
import { VariationLanesButton } from './VariationLanesButton';

const INPUT_MONITORING_LABEL: Record<InputMonitoring, string> = {
    auto: 'Auto',
    on: 'On',
    off: 'Off',
};

/** A latch key draws its own shadow, so its focus ring is an outline. */
export const ROW_KEY_CLASS =
    'shrink-0 focus-visible:outline-1 focus-visible:outline-solid focus-visible:outline-offset-1 focus-visible:outline-border-focus';

type SlotProps = {
    shownAtRest: boolean;
    /** Marks the More button's place, which a touch screen draws on the selected row. */
    holdsMore?: boolean;
    /** Marks the variation key's place, which a narrow column leaves out when the other keys are drawn. */
    holdsVariation?: boolean;
    children: ReactNode;
};

/** A control's place beside the name; `main.css` sizes it and draws it for the row that is pointed at. */
const Slot = ({ shownAtRest, holdsMore, holdsVariation, children }: SlotProps): ReactElement => (
    <span
        data-rest={shownAtRest ? 'shown' : 'hidden'}
        data-more={holdsMore ? true : undefined}
        data-variation={holdsVariation ? true : undefined}
        // Above the resize handle, which wrapped controls reach in a column too tight for one line.
        className="track-row-slot z-1 flex h-5 shrink-0 justify-center"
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

function MoreButton({ track }: { track: Track }): ReactElement {
    return (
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
                // A pointer's click counts its presses; one the keyboard made counts none.
                if (event.detail > 0) {
                    focusTrackRow(event.currentTarget);
                }
                openTrackMenu(event.currentTarget);
            }}
        >
            <Ellipsis aria-hidden="true" />
        </Button>
    );
}

/** The menu button's place, drawn for the row that is pointed at, holds the keyboard or, on touch, is selected. */
export const MoreSlot = ({ track }: { track: Track }): ReactElement => (
    <Slot shownAtRest={false} holdsMore>
        <MoreButton track={track} />
    </Slot>
);

/**
 * The row's secondary controls, after the name, which shortens to make room for the ones drawn.
 * It takes back the line's gap, so it lies against the name. The keys can wrap in a column too tight
 * for them; `main.css` holds them to one line under 140px.
 */
export const TrackRowActions = ({ track }: { track: Track }): ReactElement => (
    <div className="track-row-actions -ml-2 flex max-w-full min-w-0 flex-wrap content-center items-center justify-end">
        {track.showVariationLanes === true ? (
            <Slot shownAtRest holdsVariation>
                <VariationLanesButton trackName={track.name} onHide={() => toggleVariationLanes(track.id)} />
            </Slot>
        ) : null}
        {track.kind === 'audio' || track.kind === 'midi' ? (
            <Slot shownAtRest={track.inputMonitoring === 'on'}>
                <MonitorButton track={track} />
            </Slot>
        ) : null}
        <Slot shownAtRest={track.armed}>
            <ArmButton track={track} />
        </Slot>
        <MoreSlot track={track} />
    </div>
);
