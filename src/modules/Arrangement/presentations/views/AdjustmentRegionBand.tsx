import type {
    CSSProperties,
    HTMLAttributes,
    KeyboardEvent as ReactKeyboardEvent,
    MouseEvent as ReactMouseEvent,
    ReactElement,
    Ref,
} from 'react';

import { SIGNAL_SECTION_TINT_CLASS, SIGNAL_SHEER_BASE_CLASS } from '#/components/daw/signalTintStyle';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';
import { FILLED_SHAPE_EDGE_CLASS_NAME } from '#/utils/UI/forcedColourEdge';
import { HEADER_ITEM_PROPS } from '#/utils/UI/keepFocusOnPress';

import {
    getMaxFadeBeats,
    handleRegionFadeKeyDown,
    MIN_REGION_BEATS,
    type RegionEdge,
    type RegionFade,
} from './adjustmentLayerKeyboard';

import type { AdjustmentRegion } from '../../stores/adjustmentLayer';

export type FadePreview = { regionId: string; fadeInBeats: number; fadeOutBeats: number };

/**
 * A short region's grips would cover the layer's name, so at rest they are unseen. They keep their
 * hit area, and show under the pointer, with the focus inside the region and where there is no hover.
 */
const GRIP_REVEAL_CLASS =
    'opacity-0 group-hover/region:opacity-100 group-focus-within/region:opacity-100 [@media(hover:none)]:opacity-100';

type AdjustmentRegionBandProps = {
    /** The band's button, which the focus is passed to by id. */
    buttonRef: Ref<HTMLButtonElement>;
    region: AdjustmentRegion;
    /** Shown on hover over the band, since the name drawn over it may be cut. */
    layerName: string;
    /** The region's beats as drawn, a drag preview's while one is live. */
    liveRegion: { startBeat: number; endBeat: number };
    style: CSSProperties;
    pixelsPerBeat: number;
    width: number;
    fadePreview: FadePreview | null;
    /** The pointer may leave the region during a drag, and its grips stay shown. */
    isDragged: boolean;
    onContextMenu: (e: ReactMouseEvent) => void;
    onDoubleClick: (e: ReactMouseEvent) => void;
    onDragStart: (e: ReactMouseEvent, kind: 'move' | 'resizeStart' | 'resizeEnd') => void;
    onFadeDragStart: (e: ReactMouseEvent, kind: 'fadeIn' | 'fadeOut') => void;
    onKeyDown: (e: ReactKeyboardEvent<HTMLButtonElement>) => void;
    onEdgeKeyDown: (e: ReactKeyboardEvent<HTMLDivElement>, edge: RegionEdge) => void;
    onSetRegionFades: (fadeInBeats: number, fadeOutBeats: number) => void;
};

export const AdjustmentRegionBand = ({
    buttonRef,
    region,
    layerName,
    liveRegion,
    style,
    pixelsPerBeat,
    width,
    fadePreview,
    isDragged,
    onContextMenu,
    onDoubleClick,
    onDragStart,
    onFadeDragStart,
    onKeyDown,
    onEdgeKeyDown,
    onSetRegionFades,
}: AdjustmentRegionBandProps): ReactElement => {
    const gripClass = cn(GRIP_REVEAL_CLASS, isDragged && 'opacity-100');
    const rangeLabel = `${liveRegion.startBeat.toFixed(2)} to ${liveRegion.endBeat.toFixed(2)}`;
    return (
        <div
            role="gridcell"
            data-region-id={region.id}
            className="group/region absolute top-px bottom-px"
            style={style}
        >
            {/* The band body, edges and fades each open the region's menu and inspector. The cell is handler-free
                so a click on it focuses the layer row, and so owns no border box that those elements do not cover. */}
            <Button
                ref={buttonRef}
                variant="bare"
                size="bare"
                type="button"
                aria-label={`Adjustment region, beats ${rangeLabel}`}
                aria-keyshortcuts="Enter ArrowLeft ArrowRight Delete ContextMenu Shift+F10"
                // The row clips at its ends, so the ring and the forced-colours outline are drawn inside.
                className={cn(
                    'absolute inset-0 cursor-grab active:cursor-grabbing focus-visible:ring-inset',
                    FILLED_SHAPE_EDGE_CLASS_NAME,
                    'forced-colors:-outline-offset-1 focus-visible:-outline-offset-2',
                    SIGNAL_SECTION_TINT_CLASS,
                    SIGNAL_SHEER_BASE_CLASS
                )}
                onContextMenu={onContextMenu}
                onDoubleClick={onDoubleClick}
                onMouseDown={(e) => onDragStart(e, 'move')}
                onKeyDown={onKeyDown}
                {...HEADER_ITEM_PROPS}
            >
                {/* Inside the button, so a press on it is the button's; hidden, so the name is not read twice. */}
                <span className="absolute inset-0" title={layerName} aria-hidden="true" />
            </Button>
            <RegionEdges
                liveRegion={liveRegion}
                gripClass={gripClass}
                onContextMenu={onContextMenu}
                onDoubleClick={onDoubleClick}
                onDragStart={onDragStart}
                onEdgeKeyDown={onEdgeKeyDown}
            />
            <FadeTriangles
                region={region}
                liveRegion={liveRegion}
                pixelsPerBeat={pixelsPerBeat}
                width={width}
                fadePreview={fadePreview}
                gripClass={gripClass}
                onContextMenu={onContextMenu}
                onDoubleClick={onDoubleClick}
                onFadeDragStart={onFadeDragStart}
                onSetRegionFades={onSetRegionFades}
            />
        </div>
    );
};

/** Regions are see-through and can overlap, so each grip carries its own 1px edge to be read against. */
const EDGE_CLASS = cn(
    'absolute top-0 bottom-0 w-1 cursor-ew-resize bg-timeline-edge-grip forced-colors:bg-[CanvasText]',
    'shadow-[0_0_0_1px_var(--color-timeline-header-slot)]',
    'focus-visible:outline-hidden focus-visible:-outline-offset-2',
    'focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring'
);

type RegionEdgesProps = Pick<
    AdjustmentRegionBandProps,
    'liveRegion' | 'onContextMenu' | 'onDoubleClick' | 'onDragStart' | 'onEdgeKeyDown'
> & { gripClass: string };

// A window splitter separator is focusable even though aria-query lists `separator` as a structure role.
const SPLITTER_FOCUS_PROPS: Pick<HTMLAttributes<HTMLDivElement>, 'tabIndex'> = { tabIndex: 0 };

const RegionEdges = ({
    liveRegion,
    gripClass,
    onContextMenu,
    onDoubleClick,
    onDragStart,
    onEdgeKeyDown,
}: RegionEdgesProps): ReactElement => (
    <>
        <div
            role="separator"
            {...SPLITTER_FOCUS_PROPS}
            aria-orientation="vertical"
            aria-label="Region start"
            aria-valuenow={liveRegion.startBeat}
            aria-valuemin={0}
            aria-valuemax={liveRegion.endBeat - MIN_REGION_BEATS}
            aria-valuetext={`Beat ${liveRegion.startBeat.toFixed(2)}`}
            className={cn(EDGE_CLASS, 'left-0', gripClass)}
            onContextMenu={onContextMenu}
            onDoubleClick={onDoubleClick}
            onMouseDown={(e) => onDragStart(e, 'resizeStart')}
            onKeyDown={(e) => onEdgeKeyDown(e, 'start')}
            {...HEADER_ITEM_PROPS}
        />
        <div
            role="separator"
            {...SPLITTER_FOCUS_PROPS}
            aria-orientation="vertical"
            aria-label="Region end"
            aria-valuenow={liveRegion.endBeat}
            aria-valuemin={liveRegion.startBeat + MIN_REGION_BEATS}
            aria-valuetext={`Beat ${liveRegion.endBeat.toFixed(2)}`}
            className={cn(EDGE_CLASS, 'right-0', gripClass)}
            onContextMenu={onContextMenu}
            onDoubleClick={onDoubleClick}
            onMouseDown={(e) => onDragStart(e, 'resizeEnd')}
            onKeyDown={(e) => onEdgeKeyDown(e, 'end')}
            {...HEADER_ITEM_PROPS}
        />
    </>
);

type FadeTrianglesProps = {
    region: AdjustmentRegion;
    liveRegion: { startBeat: number; endBeat: number };
    pixelsPerBeat: number;
    width: number;
    fadePreview: FadePreview | null;
    gripClass: string;
    onContextMenu: (e: ReactMouseEvent) => void;
    onDoubleClick: (e: ReactMouseEvent) => void;
    onFadeDragStart: (e: ReactMouseEvent, kind: 'fadeIn' | 'fadeOut') => void;
    onSetRegionFades: (fadeInBeats: number, fadeOutBeats: number) => void;
};

const FADE_HANDLE_SIZE = 8;
const FADE_KEY_SHORTCUTS = 'ArrowLeft ArrowRight ArrowUp ArrowDown Home End';
const FADE_GRIP_CLASS = cn(
    'absolute top-0 cursor-col-resize',
    // The triangle's clip path would cut a box shadow away, so the handle's filter draws its edge.
    '[filter:drop-shadow(1px_0_0_var(--color-timeline-header-slot))_drop-shadow(-1px_0_0_var(--color-timeline-header-slot))_drop-shadow(0_1px_0_var(--color-timeline-header-slot))_drop-shadow(0_-1px_0_var(--color-timeline-header-slot))]',
    'forced-colors:filter-none',
    'focus-visible:outline-hidden focus-visible:-outline-offset-2',
    'focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring'
);
const FADE_TRIANGLE_CLASS = 'pointer-events-none absolute inset-0 bg-timeline-fade-grip forced-colors:bg-[CanvasText]';

const formatFadeBeats = (beats: number): string => `${beats.toFixed(2)} beats`;

/** The region's fades as drawn, a fade drag preview's while one is live on it. */
const readLiveFade = (
    region: AdjustmentRegion,
    fadePreview: FadePreview | null
): { fadeInBeats: number; fadeOutBeats: number } => {
    if (fadePreview && fadePreview.regionId === region.id) {
        return { fadeInBeats: fadePreview.fadeInBeats, fadeOutBeats: fadePreview.fadeOutBeats };
    }
    return { fadeInBeats: region.fadeInBeats, fadeOutBeats: region.fadeOutBeats };
};

type FadeGripProps = {
    fade: RegionFade;
    label: string;
    value: number;
    max: number;
    positionStyle: CSSProperties;
    clipPath: string;
    region: AdjustmentRegion;
    gripClass: string;
    onContextMenu: (e: ReactMouseEvent) => void;
    onDoubleClick: (e: ReactMouseEvent) => void;
    onFadeDragStart: (e: ReactMouseEvent, kind: RegionFade) => void;
    onSetRegionFades: (fadeInBeats: number, fadeOutBeats: number) => void;
};

const FadeGrip = ({
    fade,
    label,
    value,
    max,
    positionStyle,
    clipPath,
    region,
    gripClass,
    onContextMenu,
    onDoubleClick,
    onFadeDragStart,
    onSetRegionFades,
}: FadeGripProps): ReactElement => (
    <div
        role="slider"
        tabIndex={0}
        aria-orientation="horizontal"
        aria-label={label}
        aria-valuenow={value}
        aria-valuemin={0}
        aria-valuemax={max}
        aria-valuetext={formatFadeBeats(value)}
        aria-keyshortcuts={FADE_KEY_SHORTCUTS}
        className={cn(FADE_GRIP_CLASS, gripClass)}
        style={{ ...positionStyle, width: FADE_HANDLE_SIZE, height: FADE_HANDLE_SIZE }}
        onContextMenu={onContextMenu}
        onDoubleClick={onDoubleClick}
        onMouseDown={(e) => onFadeDragStart(e, fade)}
        onKeyDown={(e) => handleRegionFadeKeyDown(e, region, fade, onSetRegionFades)}
        {...HEADER_ITEM_PROPS}
    >
        <span aria-hidden="true" className={FADE_TRIANGLE_CLASS} style={{ clipPath }} />
    </div>
);

const FadeTriangles = ({
    region,
    liveRegion,
    pixelsPerBeat,
    width,
    fadePreview,
    gripClass,
    onContextMenu,
    onDoubleClick,
    onFadeDragStart,
    onSetRegionFades,
}: FadeTrianglesProps): ReactElement => {
    const liveFade = readLiveFade(region, fadePreview);
    const fadeInPx = Math.max(0, Math.min(width, liveFade.fadeInBeats * pixelsPerBeat));
    const fadeOutPx = Math.max(0, Math.min(width, liveFade.fadeOutBeats * pixelsPerBeat));
    const maxFadeIn = getMaxFadeBeats(liveRegion, liveFade.fadeOutBeats);
    const maxFadeOut = getMaxFadeBeats(liveRegion, liveFade.fadeInBeats);

    return (
        <>
            {fadeInPx > 0 ? (
                <svg
                    className="pointer-events-none absolute left-0 top-0 h-full"
                    width={fadeInPx}
                    height="100%"
                    viewBox={`0 0 ${fadeInPx} 20`}
                    preserveAspectRatio="none"
                    aria-hidden="true"
                >
                    <polygon points={`0,20 ${fadeInPx},20 ${fadeInPx},0`} className="fill-text-primary/20" />
                </svg>
            ) : null}
            {fadeOutPx > 0 ? (
                <svg
                    className="pointer-events-none absolute top-0 h-full"
                    style={{ right: 0 }}
                    width={fadeOutPx}
                    height="100%"
                    viewBox={`0 0 ${fadeOutPx} 20`}
                    preserveAspectRatio="none"
                    aria-hidden="true"
                >
                    <polygon points={`0,20 ${fadeOutPx},20 0,0`} className="fill-text-primary/20" />
                </svg>
            ) : null}
            <FadeGrip
                fade="fadeIn"
                label="Fade in"
                value={liveFade.fadeInBeats}
                max={maxFadeIn}
                positionStyle={{ left: Math.max(0, fadeInPx - FADE_HANDLE_SIZE / 2) }}
                clipPath="polygon(0 0, 100% 0, 100% 100%)"
                region={region}
                gripClass={gripClass}
                onContextMenu={onContextMenu}
                onDoubleClick={onDoubleClick}
                onFadeDragStart={onFadeDragStart}
                onSetRegionFades={onSetRegionFades}
            />
            <FadeGrip
                fade="fadeOut"
                label="Fade out"
                value={liveFade.fadeOutBeats}
                max={maxFadeOut}
                positionStyle={{ right: Math.max(0, fadeOutPx - FADE_HANDLE_SIZE / 2) }}
                clipPath="polygon(0 0, 100% 0, 0 100%)"
                region={region}
                gripClass={gripClass}
                onContextMenu={onContextMenu}
                onDoubleClick={onDoubleClick}
                onFadeDragStart={onFadeDragStart}
                onSetRegionFades={onSetRegionFades}
            />
        </>
    );
};
