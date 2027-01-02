import { Fragment, type KeyboardEvent, type ReactElement, useId, useRef, useState } from 'react';

import { DawSearchInput } from '#/components/daw/DawSearchInput';
import { Button } from '#/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '#/components/ui/popover';
import { cn } from '#/utils/Styles/cn';
import { DEVICE_EDITOR_SELECTOR } from '#/utils/UI/isDeviceEditorControlTarget';

import { type LevainLoadFailure } from '../../models/LevainBankSummary';
import { type InstrumentId, type MicPositionType } from '../../models/LevainPatch';
import {
    LEVAIN_PLAN_HEIGHT,
    LEVAIN_PLAN_WIDTH,
    LEVAIN_SEATING_FAMILIES,
    LEVAIN_SEATING_GROUPS,
    LEVAIN_SEATING_WEDGES,
    type LevainSeatingDot,
    type LevainSeatingFamily,
    type LevainSeatingWedge,
    type LevainSeatStroke,
    matchesSeatingFilter,
} from '../helpers/levainSeatingPlanGeometry';

type LevainInstrumentListProps = {
    instrumentId: InstrumentId;
    sampleLoadProgress: number | null;
    loadedMicPositions: readonly (MicPositionType | null)[] | null;
    loadFailure: LevainLoadFailure | null;
    onChooseInstrument: (id: InstrumentId, name: string) => void;
};

type SampleStatusReadout = {
    text: string;
    isError: boolean;
};

function getSampleStatusReadout(
    sampleLoadProgress: number | null,
    loadedMicPositions: readonly (MicPositionType | null)[] | null,
    loadFailure: LevainLoadFailure | null
): SampleStatusReadout {
    if (loadFailure !== null) {
        return { text: 'Samples: Error', isError: true };
    }
    if (sampleLoadProgress !== null) {
        return { text: `Samples: ${Math.round(sampleLoadProgress * 100)}%`, isError: false };
    }
    if (loadedMicPositions === null) {
        return { text: 'Samples: No bank', isError: false };
    }
    return { text: 'Samples: Ready', isError: false };
}

function escapeKeepsList(event: globalThis.KeyboardEvent): boolean {
    const clearsSearch = event.target instanceof HTMLInputElement && event.target.value !== '';
    return clearsSearch || event.repeat;
}

function nextButtonIndex(currentIndex: number, count: number, key: string): number | null {
    if (key === 'ArrowRight' || key === 'ArrowDown') {
        return (currentIndex + 1) % count;
    }
    if (key === 'ArrowLeft' || key === 'ArrowUp') {
        return (currentIndex - 1 + count) % count;
    }
    if (key === 'Home') {
        return 0;
    }
    if (key === 'End') {
        return count - 1;
    }
    return null;
}

function handleListKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    if (!(event.target instanceof HTMLButtonElement)) {
        return;
    }
    const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button')];
    const currentIndex = buttons.indexOf(event.target);
    if (currentIndex === -1 || buttons.length === 0) {
        return;
    }
    const nextIndex = nextButtonIndex(currentIndex, buttons.length, event.key);
    if (nextIndex === null) {
        return;
    }
    event.preventDefault();
    buttons[nextIndex]?.focus();
}

const LIT_STROKE_CLASS: Record<LevainSeatStroke, string> = {
    held: 'fill-(--color-part-sage) forced-colors:fill-[Highlight]',
    short: 'fill-(--color-device-levain) forced-colors:fill-[Highlight]',
    pluck: 'fill-(--color-part-amber) forced-colors:fill-[Highlight]',
};

type WedgeFlags = {
    isSelected: boolean;
    isHovered: boolean;
    isFocused: boolean;
    isAway: boolean;
    isLit: boolean;
    isFiltered: boolean;
};

function dotFillClass(dot: LevainSeatingDot, readyCount: number, flags: WedgeFlags): string {
    if (flags.isLit) {
        if (dot.index >= readyCount) {
            return 'fill-(--levain-seat-wait) forced-colors:fill-[GrayText]';
        }
        return LIT_STROKE_CLASS[dot.stroke];
    }
    if (flags.isAway) {
        return 'fill-(--levain-seat-dim) forced-colors:fill-[GrayText]';
    }
    return 'fill-(--levain-seat) forced-colors:fill-[CanvasText]';
}

function wedgeFillClass(flags: WedgeFlags): string {
    if (flags.isAway) {
        return flags.isSelected ? 'fill-choice-fill-hover' : 'fill-transparent';
    }
    if (flags.isSelected) {
        return 'fill-choice-fill';
    }
    return flags.isHovered ? 'fill-choice-fill-hover' : 'fill-transparent';
}

function wedgeStrokeClass(flags: WedgeFlags): string {
    if (flags.isFocused) {
        return 'stroke-ring stroke-1 forced-colors:stroke-[Highlight] forced-colors:stroke-2';
    }
    if (flags.isSelected) {
        return 'stroke-none forced-colors:stroke-[Highlight]';
    }
    return 'stroke-none forced-colors:stroke-[CanvasText]';
}

function wedgeLabelClass(flags: WedgeFlags): string {
    if (flags.isAway) {
        return 'text-[12.5px] [font-weight:var(--weight-small)] fill-choice-idle forced-colors:fill-[GrayText]';
    }
    if (flags.isSelected || flags.isHovered || flags.isFiltered) {
        return 'text-[12.5px] [font-weight:var(--weight-small)] fill-text-primary forced-colors:fill-[CanvasText]';
    }
    return 'text-[12.5px] [font-weight:var(--weight-small)] fill-text-secondary forced-colors:fill-[CanvasText]';
}

type ReadyDotCountInput = {
    wedge: LevainSeatingWedge;
    isSelected: boolean;
    sampleLoadProgress: number | null;
    loadFailure: LevainLoadFailure | null;
};

function computeReadyDotCount({ wedge, isSelected, sampleLoadProgress, loadFailure }: ReadyDotCountInput): number {
    if (!isSelected) {
        return wedge.dots.length;
    }
    if (loadFailure?.of === 'live-bank') {
        return 0;
    }
    if (sampleLoadProgress !== null) {
        return Math.round(wedge.dots.length * sampleLoadProgress);
    }
    return wedge.dots.length;
}

function findSeatingWedge(tipId: InstrumentId | null): LevainSeatingWedge | null {
    if (tipId === null) {
        return null;
    }
    return LEVAIN_SEATING_WEDGES.find((wedge) => wedge.id === tipId) ?? null;
}

type SeatingPlanFamiliesProps = {
    family: 'All' | LevainSeatingFamily;
    onSelectFamily: (family: 'All' | LevainSeatingFamily) => void;
};

const FAMILY_BUTTON_BASE =
    'h-7 rounded-[3px] px-2.5 text-xs leading-4 cursor-pointer outline-none focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-ring focus-visible:outline-solid forced-colors:aria-pressed:bg-[Highlight] forced-colors:aria-pressed:text-[HighlightText]';

const SeatingPlanFamilies = ({ family, onSelectFamily }: SeatingPlanFamiliesProps): ReactElement => (
    <div
        role="group"
        aria-label="Filter instruments by family"
        className="absolute top-2 left-[216px] z-10 flex gap-0.5"
    >
        {LEVAIN_SEATING_FAMILIES.map((item) => {
            const isChosen = family === item;
            const toneClass = isChosen
                ? 'bg-choice-fill text-choice'
                : 'text-choice-idle hover:bg-choice-fill-hover hover:text-choice';
            return (
                <button
                    key={item}
                    type="button"
                    aria-pressed={isChosen}
                    className={cn(FAMILY_BUTTON_BASE, toneClass)}
                    onClick={() => onSelectFamily(item)}
                >
                    {item}
                </button>
            );
        })}
    </div>
);

type SeatingStatusNoteProps = {
    noResults: boolean;
    loadFailure: LevainLoadFailure | null;
};

const SeatingStatusNote = ({ noResults, loadFailure }: SeatingStatusNoteProps): ReactElement | null => {
    if (noResults) {
        return (
            <p
                role="status"
                className="pointer-events-none absolute top-[42px] left-2 z-10 px-2.5 text-xs leading-4 text-text-tertiary"
            >
                No instruments match.
            </p>
        );
    }
    if (loadFailure !== null) {
        return (
            <p
                role="alert"
                className="pointer-events-none absolute top-[42px] left-2 z-10 w-[206px] px-2.5 text-xs leading-4 wrap-anywhere text-state-danger"
            >
                {loadFailure.message}
            </p>
        );
    }
    return null;
};

type SeatingPlanWedgeProps = {
    wedge: LevainSeatingWedge;
    idPrefix: string;
    flags: WedgeFlags;
    readyCount: number;
    onHoverChange: (id: InstrumentId, entering: boolean) => void;
    onChoose: (id: InstrumentId, name: string) => void;
};

const SeatingPlanWedge = ({
    wedge,
    idPrefix,
    flags,
    readyCount,
    onHoverChange,
    onChoose,
}: SeatingPlanWedgeProps): ReactElement => (
    <g
        data-wedge={wedge.id}
        className="cursor-pointer"
        onPointerEnter={() => onHoverChange(wedge.id, true)}
        onPointerLeave={() => onHoverChange(wedge.id, false)}
        onClick={() => onChoose(wedge.id, wedge.name)}
    >
        <path d={wedge.wedgePath} className={cn(wedgeFillClass(flags), wedgeStrokeClass(flags))} />
        {wedge.dots.map((dot) => (
            <circle key={dot.index} cx={dot.cx} cy={dot.cy} r={1.25} className={dotFillClass(dot, readyCount, flags)} />
        ))}
        <text textAnchor="middle" className={wedgeLabelClass(flags)}>
            <textPath href={`#${idPrefix}-n-${wedge.id}`} startOffset="50%">
                {wedge.name}
            </textPath>
        </text>
    </g>
);

type SeatingPlanSvgProps = {
    idPrefix: string;
    instrumentId: InstrumentId;
    hoveredId: InstrumentId | null;
    focusedId: InstrumentId | null;
    family: 'All' | LevainSeatingFamily;
    search: string;
    sampleLoadProgress: number | null;
    loadFailure: LevainLoadFailure | null;
    onHoverChange: (id: InstrumentId, entering: boolean) => void;
    onChoose: (id: InstrumentId, name: string) => void;
};

const SeatingPlanSvg = ({
    idPrefix,
    instrumentId,
    hoveredId,
    focusedId,
    family,
    search,
    sampleLoadProgress,
    loadFailure,
    onHoverChange,
    onChoose,
}: SeatingPlanSvgProps): ReactElement => {
    const isFiltered = family !== 'All' || search.trim() !== '';
    return (
        <svg
            viewBox={`0 0 ${LEVAIN_PLAN_WIDTH} ${LEVAIN_PLAN_HEIGHT}`}
            className="block h-full w-full select-none"
            aria-hidden="true"
        >
            <defs>
                {LEVAIN_SEATING_WEDGES.map((wedge) => (
                    <path key={wedge.id} id={`${idPrefix}-n-${wedge.id}`} d={wedge.labelPath} />
                ))}
            </defs>
            {LEVAIN_SEATING_WEDGES.map((wedge) => {
                const isSelected = wedge.id === instrumentId;
                const isHovered = hoveredId === wedge.id;
                const isAway = isFiltered && !matchesSeatingFilter(wedge, family, search);
                const flags: WedgeFlags = {
                    isSelected,
                    isHovered,
                    isFocused: focusedId === wedge.id,
                    isAway,
                    isLit: (isSelected || isHovered) && !isAway,
                    isFiltered,
                };
                const readyCount = computeReadyDotCount({ wedge, isSelected, sampleLoadProgress, loadFailure });
                return (
                    <SeatingPlanWedge
                        key={wedge.id}
                        wedge={wedge}
                        idPrefix={idPrefix}
                        flags={flags}
                        readyCount={readyCount}
                        onHoverChange={onHoverChange}
                        onChoose={onChoose}
                    />
                );
            })}
        </svg>
    );
};

const HIT_BUTTON_CLASS =
    'pointer-events-auto absolute h-8 w-14 -translate-x-1/2 -translate-y-1/2 cursor-pointer overflow-hidden border-0 bg-transparent p-0 text-[1px] whitespace-nowrap text-transparent outline-none select-none';

type SeatingPlanAccessibleListProps = {
    idPrefix: string;
    instrumentId: InstrumentId;
    family: 'All' | LevainSeatingFamily;
    search: string;
    onHoverChange: (id: InstrumentId, entering: boolean) => void;
    onFocusChange: (id: InstrumentId, focused: boolean) => void;
    onChoose: (id: InstrumentId, name: string) => void;
};

const SeatingPlanAccessibleList = ({
    idPrefix,
    instrumentId,
    family,
    search,
    onHoverChange,
    onFocusChange,
    onChoose,
}: SeatingPlanAccessibleListProps): ReactElement => (
    <div
        role="group"
        aria-label="Instruments"
        className="pointer-events-none absolute inset-0"
        onKeyDown={handleListKeyDown}
    >
        {LEVAIN_SEATING_GROUPS.map((group) => {
            const wedges = group.wedges.filter((wedge) => matchesSeatingFilter(wedge, family, search));
            if (wedges.length === 0) {
                return null;
            }
            return (
                <div key={group.family} role="group" aria-label={group.family} className="contents">
                    {wedges.map((wedge) => (
                        <Fragment key={wedge.id}>
                            <button
                                type="button"
                                data-instrument-id={wedge.id}
                                aria-pressed={wedge.id === instrumentId}
                                aria-describedby={`${idPrefix}-desc-${wedge.id}`}
                                className={HIT_BUTTON_CLASS}
                                style={{
                                    left: `${(wedge.hitCenter.x / LEVAIN_PLAN_WIDTH) * 100}%`,
                                    top: `${(wedge.hitCenter.y / LEVAIN_PLAN_HEIGHT) * 100}%`,
                                }}
                                onPointerEnter={() => onHoverChange(wedge.id, true)}
                                onPointerLeave={() => onHoverChange(wedge.id, false)}
                                onFocus={() => onFocusChange(wedge.id, true)}
                                onBlur={() => onFocusChange(wedge.id, false)}
                                onClick={() => onChoose(wedge.id, wedge.name)}
                            >
                                {wedge.name}
                            </button>
                            <span id={`${idPrefix}-desc-${wedge.id}`} hidden>
                                {`${wedge.family}. ${wedge.articulationSummary}. ${wedge.dots.length} recordings.`}
                            </span>
                        </Fragment>
                    ))}
                </div>
            );
        })}
    </div>
);

const POPOVER_SURFACE_CLASS =
    'relative h-[400px] w-[760px] max-h-[min(400px,var(--radix-popover-content-available-height))] max-w-[calc(100vw-1.5rem)] overflow-hidden p-0 [--levain-seat:#6f6a64] [--levain-seat-dim:#4a4642] [--levain-seat-wait:#79736d] [.light_&]:[--levain-seat:#5f5750] [.light_&]:[--levain-seat-dim:#7f766d] [.light_&]:[--levain-seat-wait:#6b625a]';

const TIP_SURFACE_CLASS =
    'daw-floating-surface pointer-events-none absolute z-20 -translate-x-1/2 -translate-y-full rounded-[5px] px-[7px] py-1 text-[11px] leading-[14px] whitespace-nowrap text-text-primary [--sheet-edge:var(--color-edge-sheet)] [--sheet-shadow:var(--shadow-sheet-tooltip)]';

const SeatingPlanTip = ({ wedge }: { wedge: LevainSeatingWedge | null }): ReactElement | null => {
    if (wedge === null) {
        return null;
    }
    return (
        <div
            aria-hidden="true"
            className={TIP_SURFACE_CLASS}
            style={{
                left: `${(wedge.tipAnchor.x / LEVAIN_PLAN_WIDTH) * 100}%`,
                top: `${(wedge.tipAnchor.y / LEVAIN_PLAN_HEIGHT) * 100}%`,
            }}
        >
            {wedge.articulationSummary}
        </div>
    );
};

type SeatingPlanPopoverBodyProps = {
    idPrefix: string;
    instrumentId: InstrumentId;
    hoveredId: InstrumentId | null;
    focusedId: InstrumentId | null;
    family: 'All' | LevainSeatingFamily;
    search: string;
    sampleLoadProgress: number | null;
    loadedMicPositions: readonly (MicPositionType | null)[] | null;
    loadFailure: LevainLoadFailure | null;
    onSearchChange: (search: string) => void;
    onSelectFamily: (family: 'All' | LevainSeatingFamily) => void;
    onHoverChange: (id: InstrumentId, entering: boolean) => void;
    onFocusChange: (id: InstrumentId, focused: boolean) => void;
    onChooseInstrument: (id: InstrumentId, name: string) => void;
};

const SeatingPlanPopoverBody = ({
    idPrefix,
    instrumentId,
    hoveredId,
    focusedId,
    family,
    search,
    sampleLoadProgress,
    loadedMicPositions,
    loadFailure,
    onSearchChange,
    onSelectFamily,
    onHoverChange,
    onFocusChange,
    onChooseInstrument,
}: SeatingPlanPopoverBodyProps): ReactElement => {
    const noResults = !LEVAIN_SEATING_WEDGES.some((wedge) => matchesSeatingFilter(wedge, family, search));
    const status = getSampleStatusReadout(sampleLoadProgress, loadedMicPositions, loadFailure);
    const tipWedge = findSeatingWedge(hoveredId ?? focusedId);

    return (
        <>
            <div className="absolute top-2 left-2 z-10 w-[196px]">
                <DawSearchInput
                    value={search}
                    onChange={onSearchChange}
                    placeholder="Find an instrument"
                    aria-label="Search Levain instruments"
                />
            </div>
            <SeatingPlanFamilies family={family} onSelectFamily={onSelectFamily} />
            <p
                aria-live="polite"
                className={cn(
                    'pointer-events-none absolute top-[15px] right-[18px] z-10 w-[170px] text-right text-[11px] leading-[14px]',
                    status.isError ? 'text-state-danger' : 'text-text-tertiary'
                )}
            >
                {status.text}
            </p>
            <SeatingStatusNote noResults={noResults} loadFailure={loadFailure} />
            <SeatingPlanSvg
                idPrefix={idPrefix}
                instrumentId={instrumentId}
                hoveredId={hoveredId}
                focusedId={focusedId}
                family={family}
                search={search}
                sampleLoadProgress={sampleLoadProgress}
                loadFailure={loadFailure}
                onHoverChange={onHoverChange}
                onChoose={onChooseInstrument}
            />
            <SeatingPlanTip wedge={tipWedge} />
            <SeatingPlanAccessibleList
                idPrefix={idPrefix}
                instrumentId={instrumentId}
                family={family}
                search={search}
                onHoverChange={onHoverChange}
                onFocusChange={onFocusChange}
                onChoose={onChooseInstrument}
            />
        </>
    );
};

/** The Instruments button and the orchestral seating plan popover it opens. */
export const LevainInstrumentList = ({
    instrumentId,
    sampleLoadProgress,
    loadedMicPositions,
    loadFailure,
    onChooseInstrument,
}: LevainInstrumentListProps): ReactElement => {
    const [isOpen, setIsOpen] = useState(false);
    const [belongsToDeviceEditor, setBelongsToDeviceEditor] = useState(false);
    const [search, setSearch] = useState('');
    const [family, setFamily] = useState<'All' | LevainSeatingFamily>('All');
    const [hoveredId, setHoveredId] = useState<InstrumentId | null>(null);
    const [focusedId, setFocusedId] = useState<InstrumentId | null>(null);
    const triggerRef = useRef<HTMLButtonElement>(null);
    const listId = useId();

    const handleOpenChange = (open: boolean): void => {
        setBelongsToDeviceEditor(open && Boolean(triggerRef.current?.closest(DEVICE_EDITOR_SELECTOR)));
        if (!open) {
            setHoveredId(null);
            setFocusedId(null);
        }
        setIsOpen(open);
    };

    const handleHoverChange = (id: InstrumentId, entering: boolean): void => {
        if (entering) {
            setHoveredId(id);
            return;
        }
        setHoveredId((prev) => (prev === id ? null : prev));
    };

    const handleFocusChange = (id: InstrumentId, focused: boolean): void => {
        if (focused) {
            setFocusedId(id);
            return;
        }
        setFocusedId((prev) => (prev === id ? null : prev));
    };

    return (
        <Popover open={isOpen} onOpenChange={handleOpenChange}>
            <PopoverTrigger asChild>
                <Button ref={triggerRef} type="button" size="panel">
                    Instruments
                </Button>
            </PopoverTrigger>
            <PopoverContent
                align="start"
                sideOffset={6}
                aria-label="Levain instruments"
                data-device-editor-popover={belongsToDeviceEditor ? '' : undefined}
                className={POPOVER_SURFACE_CLASS}
                onEscapeKeyDown={(event) => {
                    if (escapeKeepsList(event)) {
                        event.preventDefault();
                    }
                }}
            >
                <SeatingPlanPopoverBody
                    idPrefix={listId}
                    instrumentId={instrumentId}
                    hoveredId={hoveredId}
                    focusedId={focusedId}
                    family={family}
                    search={search}
                    sampleLoadProgress={sampleLoadProgress}
                    loadedMicPositions={loadedMicPositions}
                    loadFailure={loadFailure}
                    onSearchChange={setSearch}
                    onSelectFamily={setFamily}
                    onHoverChange={handleHoverChange}
                    onFocusChange={handleFocusChange}
                    onChooseInstrument={onChooseInstrument}
                />
            </PopoverContent>
        </Popover>
    );
};
