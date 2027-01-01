import { type ReactElement, type ReactNode, useId, useState, useSyncExternalStore } from 'react';

import { DawInfoTip } from '#/components/daw/DawInfoTip';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import {
    buildLevainHall,
    type LevainHallBlock,
    type LevainHallPicture,
    type LevainHallSeat,
} from '../helpers/levainHallGeometry';
import { articulationPartClassName } from '../helpers/levainPartColours';

import type { LevainBankSummary, LevainLoadFailure } from '../../models/LevainBankSummary';
import type { ArticulationEntry, ArticulationType } from '../../models/LevainPatch';

/** The width drawn until the screen has been measured. */
const UNMEASURED_WIDTH = 792;

export type LevainHallProps = {
    /** The recordings to picture; null when no bank is known. */
    bank: LevainBankSummary | null;
    /** The display name of the instrument those recordings belong to. */
    instrumentName: string;
    articulations: readonly ArticulationEntry[];
    /** The articulations the patch's instrument offers; only their blocks can be chosen. */
    offered: readonly ArticulationEntry[];
    currentArticulation: ArticulationType;
    /** The Dynamics macro, 0 to 1. */
    dynamics: number;
    /** 0 to 1 while a bank loads, otherwise null. */
    loadProgress: number | null;
    loadFailure: LevainLoadFailure | null;
    /** The load and engine state, shown in the top right corner. */
    status: ReactNode;
    onChooseArticulation: (articulation: ArticulationType) => void;
};

type BlockProps = {
    block: LevainHallBlock;
    nameId: string;
    loadProgress: number | null;
    /** Absent for a block whose articulation cannot be chosen. */
    onChoose: (() => void) | undefined;
    onPoint: (seatId: string | null) => void;
};

function HallBlock({ block, nameId, loadProgress, onChoose, onPoint }: BlockProps): ReactElement {
    const seats = block.seats.filter((seat) => loadProgress === null || seat.start < loadProgress);
    // A resting seat takes the quiet tone of its family: that colour mixed into the screen.
    let seatClassName =
        'fill-[color-mix(in_srgb,var(--part-color)_var(--levain-rest-mix),var(--color-screen))] forced-colors:fill-[CanvasText]';
    let nameClassName = 'fill-screen-label text-caption forced-colors:fill-[CanvasText]';
    if (block.chosen) {
        seatClassName = 'fill-(--part-color) forced-colors:fill-[Highlight]';
        nameClassName = 'fill-text-primary text-caption forced-colors:fill-[CanvasText]';
    }

    return (
        <g className={cn(articulationPartClassName(block.type), onChoose ? 'cursor-pointer' : null)} onClick={onChoose}>
            <path d={block.area} fill="transparent" />
            {block.namePath !== null && (
                <>
                    <path d={block.namePath} fill="none" id={nameId} />
                    <text className={nameClassName}>
                        <textPath href={`#${nameId}`} startOffset="50%" textAnchor="middle">
                            {block.name}
                        </textPath>
                    </text>
                </>
            )}
            {seats.map((seat) => (
                <g
                    key={seat.id}
                    data-seat={seat.id}
                    onPointerEnter={() => onPoint(seat.id)}
                    onPointerLeave={() => onPoint(null)}
                >
                    <path className={seatClassName} d={seat.area} fillOpacity={seat.light} />
                    <path className={seatClassName} d={seat.line} />
                </g>
            ))}
        </g>
    );
}

type ScaleProps = { picture: LevainHallPicture; showChoice: boolean; idPrefix: string };

/** The axis, the key and loudness labels, and the chosen articulation's name and count. */
function HallScale({ picture, showChoice, idPrefix }: ScaleProps): ReactElement {
    const { choice } = picture;
    return (
        <g className="pointer-events-none">
            <path
                className="stroke-screen-grid-strong forced-colors:stroke-[CanvasText]"
                d={picture.axis}
                fill="none"
            />
            {picture.keyLabels.concat(picture.loudnessWords.map((word) => ({ ...word, tick: null }))).map((label) => (
                <g key={`${label.text}:${label.x}`}>
                    <text
                        className="fill-screen-label text-caption forced-colors:fill-[CanvasText]"
                        textAnchor={label.anchor}
                        x={label.x}
                        y={label.y}
                    >
                        {label.text}
                    </text>
                    {label.tick !== null && (
                        <path className="stroke-screen-label forced-colors:stroke-[CanvasText]" d={label.tick} />
                    )}
                </g>
            ))}
            {showChoice && (
                <g textAnchor="middle">
                    <text
                        className="fill-text-primary text-[26px] tracking-[-0.01em] [font-weight:var(--weight-large)] forced-colors:fill-[CanvasText]"
                        id={`${idPrefix}-name`}
                        x={choice.x}
                        y={choice.nameY}
                    >
                        {choice.name}
                    </text>
                    <text
                        className="fill-screen-label text-caption forced-colors:fill-[CanvasText]"
                        id={`${idPrefix}-detail`}
                        x={choice.x}
                        y={choice.detailY}
                    >
                        {choice.detail}
                    </text>
                </g>
            )}
        </g>
    );
}

function HallTooltip({ seat, onDismiss }: { seat: LevainHallSeat; onDismiss: () => void }): ReactElement {
    function handleOpenChange(open: boolean): void {
        if (!open) {
            onDismiss();
        }
    }

    return (
        <Tooltip open onOpenChange={handleOpenChange}>
            <TooltipTrigger asChild>
                <span
                    className="pointer-events-none absolute size-px"
                    style={{ left: seat.anchor.x, top: seat.anchor.y }}
                />
            </TooltipTrigger>
            <TooltipContent>{seat.label}</TooltipContent>
        </Tooltip>
    );
}

type ErrorProps = { failure: LevainLoadFailure; picture: LevainHallPicture | null };

/** The load error: in the middle of the hall when the playing bank failed, under it when only a render's did. */
function HallError({ failure, picture }: ErrorProps): ReactElement {
    if (failure.of === 'render') {
        return (
            <p className="px-3 pb-2 text-center text-caption wrap-anywhere text-state-danger">
                Last render: {failure.message}
            </p>
        );
    }

    let top: number | string = '50%';
    if (picture) {
        top = picture.choice.nameY - 18;
    }

    return (
        <p
            className="absolute inset-x-3 mx-auto w-fit max-w-80 rounded-[3px] bg-screen px-2 py-1 text-center text-caption wrap-anywhere text-state-danger"
            role="alert"
            style={{ top }}
        >
            {failure.message}
        </p>
    );
}

function useMeasuredWidth() {
    // State rather than a ref, so that measuring starts once the element is in the page.
    const [element, setElement] = useState<HTMLElement | null>(null);
    const width = useSyncExternalStore(
        (notify) => {
            if (!element) {
                return () => {};
            }
            const observer = new ResizeObserver(notify);
            observer.observe(element);
            return () => observer.disconnect();
        },
        () => element?.clientWidth ?? 0
    );

    return { measureRef: setElement, width };
}

type ImageProps = {
    picture: LevainHallPicture;
    recordingCount: number;
    instrumentName: string;
    offered: readonly ArticulationEntry[];
    /** False while a load error stands where the chosen articulation is named. */
    showChoice: boolean;
    loadProgress: number | null;
    onChooseArticulation: (articulation: ArticulationType) => void;
    onPoint: (seatId: string | null) => void;
};

/** The drawn hall: an image named by what it pictures and described by the chosen articulation it names. */
function HallImage({
    picture,
    recordingCount,
    instrumentName,
    offered,
    showChoice,
    loadProgress,
    onChooseArticulation,
    onPoint,
}: ImageProps): ReactElement {
    const id = useId();
    const choiceIds = `${id}-name ${id}-detail`;

    function chooserFor(type: ArticulationType): (() => void) | undefined {
        if (!offered.some((articulation) => articulation.type === type)) {
            return undefined;
        }
        return () => onChooseArticulation(type);
    }

    return (
        <svg
            aria-describedby={showChoice ? choiceIds : undefined}
            aria-label={`${recordingCount} recordings of ${instrumentName} by key, articulation and dynamic layer`}
            className="block"
            height={picture.height}
            role="img"
            viewBox={`0 0 ${picture.width} ${picture.height}`}
            width={picture.width}
        >
            {picture.blocks.map((block) => (
                <HallBlock
                    key={block.type}
                    block={block}
                    loadProgress={loadProgress}
                    nameId={`${id}-${block.type}`}
                    onChoose={chooserFor(block.type)}
                    onPoint={onPoint}
                />
            ))}
            <HallScale idPrefix={id} picture={picture} showChoice={showChoice} />
        </svg>
    );
}

/**
 * The loaded sample bank as a concert hall: one seat per recording, by key across, then articulation, loudness
 * layer and take outward. Clicking a block chooses its articulation.
 */
export function LevainHall({
    bank,
    instrumentName,
    articulations,
    offered,
    currentArticulation,
    dynamics,
    loadProgress,
    loadFailure,
    status,
    onChooseArticulation,
}: LevainHallProps): ReactElement {
    const { measureRef, width } = useMeasuredWidth();
    const [pointedId, setPointedId] = useState<string | null>(null);

    let picture: LevainHallPicture | null = null;
    if (bank && bank.recordings.length > 0) {
        picture = buildLevainHall({
            bank,
            articulations,
            currentArticulation,
            dynamics,
            width: width || UNMEASURED_WIDTH,
        });
    }
    const pointed = picture?.blocks.flatMap((block) => block.seats).find((seat) => seat.id === pointedId);
    const bankFailed = loadFailure?.of === 'live-bank';

    return (
        <div
            ref={measureRef}
            className={cn('daw-screen relative w-full min-w-0 overflow-hidden rounded-[3px]', FORCED_EDGE_CLASS_NAME)}
        >
            {picture && bank ? (
                <HallImage
                    picture={picture}
                    recordingCount={bank.recordings.length}
                    instrumentName={instrumentName}
                    offered={offered}
                    showChoice={!bankFailed}
                    loadProgress={loadProgress}
                    onChooseArticulation={onChooseArticulation}
                    onPoint={setPointedId}
                />
            ) : (
                <div className="flex h-[400px] items-center justify-center text-caption text-screen-label">
                    {!bankFailed && loadProgress === null && 'No recordings loaded'}
                </div>
            )}
            <div className="pointer-events-none absolute inset-x-3 top-2 flex justify-between gap-3 text-caption text-screen-label">
                <span className="pointer-events-auto flex shrink-0 items-center">
                    <DawInfoTip about="the seats">Each seat is one recording.</DawInfoTip>
                </span>
                <div className="pointer-events-auto shrink-0">{status}</div>
            </div>
            {loadFailure !== null && <HallError failure={loadFailure} picture={picture} />}
            {pointed && <HallTooltip key={pointed.id} seat={pointed} onDismiss={() => setPointedId(null)} />}
        </div>
    );
}
