import { type ReactElement, type RefObject, useRef, useState } from 'react';

import { Check, ChevronDown, Circle, Ellipsis } from 'lucide-react';
import { RadioGroup } from 'radix-ui';

import { DawMenuButton, DawMenuSeparator } from '#/components/daw/DawMenuParts';
import { Button } from '#/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '#/components/ui/popover';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { cn } from '#/utils/Styles/cn';
import { MENU_CONTROL_ROW_CLASS_NAME } from '#/utils/Styles/menuShape';

import { TOOL_ROW_PART_WIDTH } from '../../../helpers/fitPianoRollToolbar';
import { MPE_EXPRESSION_LANES, type MpeExpressionLane } from '../../../helpers/mpeAvailability';

import { PianoRollScaleSlot, type PianoRollScaleSlotProps } from './PianoRollScaleSlot';
import { PianoRollSnapSlot, type PianoRollSnapSlotProps } from './PianoRollSnapSlot';
import { type PianoRollZoomProps, PianoRollZoomSlider } from './PianoRollZoomSlider';

type PianoRollSecondLane = 'velocity' | MpeExpressionLane;

const SECOND_LANE_LABELS: Record<PianoRollSecondLane, string> = {
    velocity: 'Velocity',
    pressure: 'Pressure',
    slide: 'Slide',
    pitchBend: 'Pitch Bend',
};

type TickRowProps = {
    label: string;
    checked: boolean;
    onToggle: () => void;
    detail?: string;
    testId?: string;
    ref?: RefObject<HTMLButtonElement | null>;
};

function TickRow({ label, checked, onToggle, detail, testId, ref }: TickRowProps): ReactElement {
    return (
        <DawMenuButton
            ref={ref}
            role="checkbox"
            aria-checked={checked}
            onClick={onToggle}
            leadingContent={checked ? <Check className="size-3" aria-hidden="true" /> : null}
            trailingContent={detail}
            data-testid={testId}
        >
            {label}
        </DawMenuButton>
    );
}

/** What the row's zoom sliders and slots take, which Options needs once it holds them. */
type MovableControlProps = PianoRollZoomProps & PianoRollSnapSlotProps & PianoRollScaleSlotProps;

export type PianoRollOptionsProps = MovableControlProps & {
    triggerRef: RefObject<HTMLButtonElement | null>;
    slidersInOptions: boolean;
    constrainInOptions: boolean;
    foldInOptions: boolean;
    scaleInOptions: boolean;
    snapInOptions: boolean;
    optionsAsIcon: boolean;
    constrainToScale: boolean;
    onToggleConstrainToScale: () => void;
    isFolded: boolean;
    onToggleFolded: () => void;
    showGhostNotes: boolean;
    onToggleGhostNotes: () => void;
    notePreviewEnabled: boolean;
    onToggleNotePreview: () => void;
    firstLane: { shown: boolean; name: string; onToggle: () => void };
    showExpressionView: boolean;
    onToggleExpressionView: () => void;
    activeExpressionLane: PianoRollSecondLane;
    onActiveExpressionLaneChange: (lane: PianoRollSecondLane) => void;
    mpeExpressionLanes: readonly MpeExpressionLane[];
    onOpenNavigator: () => void;
};

function SecondLaneChoice({
    activeExpressionLane,
    onActiveExpressionLaneChange,
    mpeExpressionLanes,
}: Pick<
    PianoRollOptionsProps,
    'activeExpressionLane' | 'onActiveExpressionLaneChange' | 'mpeExpressionLanes'
>): ReactElement {
    const lanes: PianoRollSecondLane[] = [
        'velocity',
        ...MPE_EXPRESSION_LANES.filter((lane) => mpeExpressionLanes.includes(lane)),
    ];
    return (
        <RadioGroup.Root
            aria-label="Second lane shows"
            value={activeExpressionLane}
            onValueChange={(value) => {
                const next = lanes.find((lane) => lane === value);
                if (next !== undefined) {
                    onActiveExpressionLaneChange(next);
                }
            }}
            className="pl-4"
        >
            {lanes.map((lane) => (
                <RadioGroup.Item key={lane} value={lane} asChild>
                    <DawMenuButton
                        leadingContent={
                            lane === activeExpressionLane ? (
                                <Circle className="icon-dot h-2 w-2 fill-current" aria-hidden="true" />
                            ) : null
                        }
                    >
                        {SECOND_LANE_LABELS[lane]}
                    </DawMenuButton>
                </RadioGroup.Item>
            ))}
        </RadioGroup.Root>
    );
}

function NarrowRows(props: PianoRollOptionsProps): ReactElement | null {
    const { slidersInOptions, constrainInOptions, foldInOptions, scaleInOptions, snapInOptions } = props;
    const takesRowControls = slidersInOptions || constrainInOptions || foldInOptions || scaleInOptions || snapInOptions;
    if (!takesRowControls) {
        return null;
    }
    return (
        <>
            {snapInOptions ? (
                <PianoRollSnapSlot gridSnap={props.gridSnap} onGridSnapChange={props.onGridSnapChange} inOptions />
            ) : null}
            {scaleInOptions ? (
                <PianoRollScaleSlot
                    scaleRoot={props.scaleRoot}
                    onScaleRootChange={props.onScaleRootChange}
                    scaleType={props.scaleType}
                    onScaleTypeChange={props.onScaleTypeChange}
                    inOptions
                />
            ) : null}
            {foldInOptions ? (
                <TickRow
                    label="Fold"
                    checked={props.isFolded}
                    onToggle={props.onToggleFolded}
                    testId="toolbar-fold-to-scale"
                />
            ) : null}
            {constrainInOptions ? (
                <TickRow
                    label="Constrain"
                    checked={props.constrainToScale}
                    onToggle={props.onToggleConstrainToScale}
                    testId="toolbar-constrain"
                />
            ) : null}
            {slidersInOptions ? <ZoomRows {...props} /> : null}
            <DawMenuSeparator />
        </>
    );
}

const ZOOM_ROWS = [
    { axis: 'horizontal', label: 'Horizontal zoom', testId: 'toolbar-zoom' },
    { axis: 'vertical', label: 'Vertical zoom', testId: 'toolbar-vertical-zoom' },
] as const;

/** One grid for both rows: the longer label sets the column, so the two tracks start and end together. */
function ZoomRows(props: PianoRollZoomProps): ReactElement {
    return (
        <div className="grid grid-cols-[auto_minmax(0,1fr)]">
            {ZOOM_ROWS.map(({ axis, label, testId }) => (
                <div
                    key={axis}
                    className={cn(MENU_CONTROL_ROW_CLASS_NAME, 'col-span-2 grid grid-cols-subgrid')}
                    data-testid={testId}
                >
                    <span className="text-caption text-text-tertiary">{label}</span>
                    <PianoRollZoomSlider {...props} axis={axis} className="w-full min-w-0" />
                </div>
            ))}
        </div>
    );
}

function LaneRows(props: PianoRollOptionsProps): ReactElement {
    const offersSecondLaneChoice =
        props.showExpressionView && (props.mpeExpressionLanes.length > 0 || props.activeExpressionLane !== 'velocity');
    const secondLaneRef = useRef<HTMLButtonElement | null>(null);
    const chooseSecondLane = (lane: PianoRollSecondLane): void => {
        // With Velocity the only lane left, choosing it removes the choice that holds the focus.
        if (lane === 'velocity' && props.mpeExpressionLanes.length === 0) {
            secondLaneRef.current?.focus();
        }
        props.onActiveExpressionLaneChange(lane);
    };
    return (
        <>
            <TickRow
                label="First lane"
                checked={props.firstLane.shown}
                onToggle={props.firstLane.onToggle}
                detail={props.firstLane.shown ? props.firstLane.name : undefined}
                testId="toggle-automation-tray-button"
            />
            <TickRow
                ref={secondLaneRef}
                label="Second lane"
                checked={props.showExpressionView}
                onToggle={props.onToggleExpressionView}
                detail={props.showExpressionView ? SECOND_LANE_LABELS[props.activeExpressionLane] : undefined}
                testId="toolbar-expression"
            />
            {offersSecondLaneChoice ? (
                <SecondLaneChoice {...props} onActiveExpressionLaneChange={chooseSecondLane} />
            ) : null}
        </>
    );
}

type OptionsKeyProps = {
    asIcon: boolean;
    triggerRef: RefObject<HTMLButtonElement | null>;
};

/** The word, or an ellipsis in a narrow row. It is one button either way, so it keeps the focus it has. */
function OptionsKey({ asIcon, triggerRef }: OptionsKeyProps): ReactElement {
    const [tooltipOpen, setTooltipOpen] = useState(false);
    // A closed tooltip reports no blur or pointer leave, so what the word key was told is dropped at once.
    if (!asIcon && tooltipOpen) {
        setTooltipOpen(false);
    }
    let content = (
        <>
            Options
            <ChevronDown aria-hidden="true" className="size-3 text-text-tertiary" />
        </>
    );
    if (asIcon) {
        content = <Ellipsis aria-hidden="true" className="size-3.5" />;
    }

    return (
        <Tooltip open={asIcon && tooltipOpen} onOpenChange={setTooltipOpen}>
            <PopoverTrigger asChild>
                <TooltipTrigger asChild>
                    <Button
                        ref={triggerRef}
                        type="button"
                        variant={asIcon ? 'ghost' : undefined}
                        size={asIcon ? 'icon-sm' : 'bar'}
                        lamp={false}
                        // The flat key has no pressed-in look of its own for an open list.
                        className={cn(
                            'ml-auto shrink-0 gap-1.5',
                            asIcon && 'aria-expanded:daw-key-on aria-expanded:text-text-primary'
                        )}
                        style={{ width: asIcon ? TOOL_ROW_PART_WIDTH.optionsIcon : TOOL_ROW_PART_WIDTH.options }}
                        aria-label={asIcon ? 'Options' : undefined}
                        data-testid="toolbar-options"
                    >
                        {content}
                    </Button>
                </TooltipTrigger>
            </PopoverTrigger>
            {asIcon ? <TooltipContent>Options</TooltipContent> : null}
        </Tooltip>
    );
}

export function PianoRollOptions(props: PianoRollOptionsProps): ReactElement {
    const [open, setOpen] = useState(false);
    const openingNavigatorRef = useRef(false);

    return (
        <Popover open={open} onOpenChange={setOpen}>
            <OptionsKey asIcon={props.optionsAsIcon} triggerRef={props.triggerRef} />
            <PopoverContent
                align="end"
                aria-label="Options"
                className="w-[204px] p-1"
                data-toolbar-options=""
                onCloseAutoFocus={(event) => {
                    // The note list has taken the focus; returning it to Options would close the list.
                    if (openingNavigatorRef.current) {
                        openingNavigatorRef.current = false;
                        event.preventDefault();
                    }
                }}
            >
                <NarrowRows {...props} />
                <TickRow
                    label="Ghost notes"
                    checked={props.showGhostNotes}
                    onToggle={props.onToggleGhostNotes}
                    testId="toolbar-ghost"
                />
                <TickRow
                    label="Preview on hover"
                    checked={props.notePreviewEnabled}
                    onToggle={props.onToggleNotePreview}
                />
                <DawMenuSeparator />
                <LaneRows {...props} />
                <DawMenuSeparator />
                <DawMenuButton
                    onClick={() => {
                        openingNavigatorRef.current = true;
                        setOpen(false);
                        props.onOpenNavigator();
                    }}
                >
                    Note navigator…
                </DawMenuButton>
            </PopoverContent>
        </Popover>
    );
}
