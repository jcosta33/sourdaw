import {
    type FocusEvent as ReactFocusEvent,
    type KeyboardEvent as ReactKeyboardEvent,
    type ReactElement,
    type MouseEvent as ReactMouseEvent,
    type PointerEvent as ReactPointerEvent,
    useState,
} from 'react';

import { SIGNAL_TINT_CLASS, SIGNAL_TOP_LINE_CLASS, signalColorStyle } from '#/components/daw/signalTintStyle';
import { type LongPressPoint, useLongPress } from '#/components/daw/useLongPress';
import { cn } from '#/utils/Styles/cn';
import { FILLED_SHAPE_EDGE_CLASS_NAME } from '#/utils/UI/forcedColourEdge';

import { type AdjustmentLayer, type AdjustmentRegion } from '../../stores/adjustmentLayer';

import {
    computeLayerBands,
    EMPTY_RANGE_SENTINEL,
    type LayerBand,
    findNameSpan,
    isKeySpaceCovered,
    type RegionDragPreview,
} from './adjustmentLayerBands';
import { AdjustmentLayerControls } from './AdjustmentLayerControls';
import { type RegionEdge } from './adjustmentLayerKeyboard';
import { AdjustmentLayerName } from './AdjustmentLayerName';
import { DISABLED_BAND_OPACITY, ROW_HEIGHT } from './adjustmentLayerStripMetrics';
import { AdjustmentRegionBand, type FadePreview } from './AdjustmentRegionBand';
import { type AdjustmentLayerFocus } from './useAdjustmentLayerFocus';
import { useLaneAltClick } from './useLaneAltClick';

/** A tooltip of a row's keys is portalled out of the row, yet React still bubbles its events there. */
const isFromPortal = (event: { target: EventTarget; currentTarget: Element }): boolean =>
    event.target instanceof Node && !event.currentTarget.contains(event.target);

type AdjustmentLayerRowProps = {
    layer: AdjustmentLayer;
    yOffset: number;
    pixelsPerBeat: number;
    scrollX: number;
    /** Measured width of the strip, used to cull off-screen regions. */
    laneWidth: number;
    dragPreview: RegionDragPreview | null;
    fadePreview: FadePreview | null;
    draggedRegionId: string | null;
    focus: AdjustmentLayerFocus;
    isTabStop: boolean;
    onRowFocus: () => void;
    onAddRegionAtBeat: (layerId: string, beat: number) => void;
    readBeatAt: (row: HTMLElement, clientX: number) => number;
    onLayerContextMenu: (e: ReactMouseEvent<HTMLDivElement>, layer: AdjustmentLayer) => void;
    onLayerLongPress: (layer: AdjustmentLayer, row: HTMLElement, point: LongPressPoint) => void;
    onRegionLongPress: (layer: AdjustmentLayer, region: AdjustmentRegion, point: LongPressPoint) => void;
    onLayerRowKeyDown: (e: ReactKeyboardEvent<HTMLDivElement>, layer: AdjustmentLayer) => void;
    onRegionContextMenu: (e: ReactMouseEvent, layer: AdjustmentLayer, region: AdjustmentRegion) => void;
    onRegionDoubleClick: (e: ReactMouseEvent, layer: AdjustmentLayer) => void;
    onRegionKeyDown: (
        e: ReactKeyboardEvent<HTMLButtonElement>,
        layer: AdjustmentLayer,
        region: AdjustmentRegion
    ) => void;
    onRegionEdgeKeyDown: (e: ReactKeyboardEvent<HTMLDivElement>, region: AdjustmentRegion, edge: RegionEdge) => void;
    onSetRegionFades: (regionId: string, fadeInBeats: number, fadeOutBeats: number) => void;
    onRegionDragStart: (
        e: ReactMouseEvent,
        region: AdjustmentRegion,
        kind: 'move' | 'resizeStart' | 'resizeEnd'
    ) => void;
    onFadeDragStart: (e: ReactMouseEvent, region: AdjustmentRegion, kind: 'fadeIn' | 'fadeOut') => void;
    onToggleEnabled: () => void;
    onRemoveLayer: (byKey: boolean) => void;
    onOpenAffectedTracks: () => void;
};

type AdjustmentLayerBandListProps = Pick<
    AdjustmentLayerRowProps,
    | 'layer'
    | 'focus'
    | 'pixelsPerBeat'
    | 'fadePreview'
    | 'draggedRegionId'
    | 'onRegionContextMenu'
    | 'onRegionDoubleClick'
    | 'onRegionDragStart'
    | 'onFadeDragStart'
    | 'onRegionKeyDown'
    | 'onRegionEdgeKeyDown'
    | 'onSetRegionFades'
> & {
    bands: LayerBand[];
    focusedRegionId: string | null;
    longPress: ReturnType<typeof useLongPress>;
};

function AdjustmentLayerBandList({
    layer,
    focus,
    pixelsPerBeat,
    fadePreview,
    draggedRegionId,
    onRegionContextMenu,
    onRegionDoubleClick,
    onRegionDragStart,
    onFadeDragStart,
    onRegionKeyDown,
    onRegionEdgeKeyDown,
    onSetRegionFades,
    bands,
    focusedRegionId,
    longPress,
}: AdjustmentLayerBandListProps): ReactElement {
    return (
        <>
            {bands.map(({ region, liveRegion, left, width, isInView }) => {
                if (!isInView && region.id !== focusedRegionId && region.id !== focus.requestedRegionId) {
                    return null;
                }
                // A disabled layer dims its bands; its name and controls stay readable.
                const bandStyle = {
                    ...signalColorStyle(layer.color),
                    left,
                    width,
                    opacity: layer.enabled ? undefined : DISABLED_BAND_OPACITY,
                };
                if (region === EMPTY_RANGE_SENTINEL) {
                    return (
                        <div
                            key={`${layer.id}-full`}
                            data-full-range=""
                            className={cn(
                                'pointer-events-none absolute top-px bottom-px rounded-sm forced-colors:-outline-offset-1',
                                FILLED_SHAPE_EDGE_CLASS_NAME,
                                SIGNAL_TINT_CLASS,
                                SIGNAL_TOP_LINE_CLASS
                            )}
                            style={{ ...bandStyle, opacity: layer.enabled ? 0.5 : DISABLED_BAND_OPACITY / 2 }}
                        />
                    );
                }
                return (
                    <AdjustmentRegionBand
                        key={region.id}
                        buttonRef={focus.registerRegion(region.id)}
                        region={region}
                        layerName={layer.name}
                        liveRegion={liveRegion}
                        style={bandStyle}
                        pixelsPerBeat={pixelsPerBeat}
                        width={width}
                        fadePreview={fadePreview}
                        isDragged={region.id === draggedRegionId}
                        onContextMenu={(e) => {
                            longPress.settle();
                            onRegionContextMenu(e, layer, region);
                        }}
                        onDoubleClick={(e) => onRegionDoubleClick(e, layer)}
                        onDragStart={(e, kind) => onRegionDragStart(e, region, kind)}
                        onFadeDragStart={(e, kind) => onFadeDragStart(e, region, kind)}
                        onKeyDown={(e) => onRegionKeyDown(e, layer, region)}
                        onEdgeKeyDown={(e, edge) => onRegionEdgeKeyDown(e, region, edge)}
                        onSetRegionFades={(fadeInBeats, fadeOutBeats) =>
                            onSetRegionFades(region.id, fadeInBeats, fadeOutBeats)
                        }
                    />
                );
            })}
        </>
    );
}

function useAdjustmentLayerRowInteraction(props: AdjustmentLayerRowProps) {
    const { layer, pixelsPerBeat, scrollX, laneWidth, dragPreview, focus } = props;
    const [focusedRegionId, setFocusedRegionId] = useState<string | null>(null);
    const longPress = useLongPress();
    const laneAltClick = useLaneAltClick({
        isFromPortal,
        readBeatAt: props.readBeatAt,
        onAddRegionAtBeat: (beat) => props.onAddRegionAtBeat(layer.id, beat),
    });

    const readRegionId = (target: Element): string | null =>
        target.closest('[data-region-id]')?.getAttribute('data-region-id') ?? null;

    const startLongPress = (event: ReactPointerEvent<HTMLDivElement>): void => {
        const { target, currentTarget: row } = event;
        if (isFromPortal(event) || !(target instanceof Element) || target.closest('[data-layer-controls]')) {
            return;
        }
        const regionId = readRegionId(target);
        const region = layer.regions.find((candidate) => candidate.id === regionId);
        longPress.start(event, (point) => {
            if (region) {
                props.onRegionLongPress(layer, region, point);
                return;
            }
            props.onLayerLongPress(layer, row, point);
        });
    };

    const bands = computeLayerBands(layer, { pixelsPerBeat, scrollX, laneWidth, dragPreview });
    const rowEvents = {
        onClick: laneAltClick.handleClick,
        onMouseDown: laneAltClick.recordMouseDown,
        onPointerDown: startLongPress,
        onMouseDownCapture: (e: ReactMouseEvent<HTMLDivElement>) => {
            laneAltClick.recordMouseDownCapture(e);
            if (!isFromPortal(e) && e.target instanceof Element && !e.target.closest('[data-layer-controls]')) {
                longPress.swallowEmulatedPress(e);
            }
        },
        onContextMenu: (e: ReactMouseEvent<HTMLDivElement>) => {
            if (isFromPortal(e)) {
                return;
            }
            // The platform's own long press got there first.
            longPress.settle();
            props.onLayerContextMenu(e, layer);
        },
        onKeyDown: (e: ReactKeyboardEvent<HTMLDivElement>) => props.onLayerRowKeyDown(e, layer),
        onFocus: (e: ReactFocusEvent<HTMLDivElement>) => {
            const regionId = readRegionId(e.target);
            setFocusedRegionId(regionId);
            focus.holdFocus(layer.id, regionId);
            if (e.target === e.currentTarget) {
                props.onRowFocus();
            }
        },
        onBlur: (e: ReactFocusEvent<HTMLDivElement>) => {
            focus.releaseFocusOnBlur(e);
            if (!e.currentTarget.contains(e.relatedTarget)) {
                setFocusedRegionId(null);
            }
        },
    };
    return { focusedRegionId, longPress, bands, rowEvents };
}

export const AdjustmentLayerRow = (props: AdjustmentLayerRowProps): ReactElement => {
    const { focusedRegionId, longPress, bands, rowEvents } = useAdjustmentLayerRowInteraction(props);
    const {
        layer,
        yOffset,
        pixelsPerBeat,
        laneWidth,
        fadePreview,
        draggedRegionId,
        focus,
        isTabStop,
        onToggleEnabled,
        onOpenAffectedTracks,
        onRemoveLayer,
        onRegionContextMenu,
        onRegionDoubleClick,
        onRegionDragStart,
        onFadeDragStart,
        onRegionKeyDown,
        onRegionEdgeKeyDown,
        onSetRegionFades,
    } = props;

    return (
        <div
            {...rowEvents}
            ref={focus.registerRow(layer.id)}
            role="row"
            tabIndex={isTabStop ? 0 : -1}
            aria-label={`${layer.name} adjustment layer`}
            aria-keyshortcuts="Enter ContextMenu Shift+F10"
            // Clip, not hidden, so that focusing a band out of view scrolls nothing. The focus ring is its own
            // layer, above the region bands.
            // Forced colours drop the ring, which is a shadow, so the row keeps an outline, drawn inwards.
            className="group/layer absolute left-0 right-0 overflow-clip focus-visible:outline-hidden focus-visible:-outline-offset-2 after:pointer-events-none after:absolute after:inset-0 after:z-20 after:ring-inset after:ring-ring focus-visible:after:ring-1"
            style={{ top: yOffset, height: ROW_HEIGHT }}
        >
            {/* Names the lane on hover. It stands under the bands and keys, and is not an ancestor of the keys,
                so they show only their own tooltips. */}
            <div className="absolute inset-0" title={layer.name} aria-hidden="true" />
            <AdjustmentLayerControls
                enabled={layer.enabled}
                onToggleEnabled={onToggleEnabled}
                onOpenAffectedTracks={onOpenAffectedTracks}
                onRemoveLayer={onRemoveLayer}
                isCovered={isKeySpaceCovered(bands, laneWidth)}
            />
            {/* A focused band stays mounted wherever it sits: unmounting it would drop the focus. */}
            <AdjustmentLayerBandList
                layer={layer}
                focus={focus}
                pixelsPerBeat={pixelsPerBeat}
                fadePreview={fadePreview}
                draggedRegionId={draggedRegionId}
                onRegionContextMenu={onRegionContextMenu}
                onRegionDoubleClick={onRegionDoubleClick}
                onRegionDragStart={onRegionDragStart}
                onFadeDragStart={onFadeDragStart}
                onRegionKeyDown={onRegionKeyDown}
                onRegionEdgeKeyDown={onRegionEdgeKeyDown}
                onSetRegionFades={onSetRegionFades}
                bands={bands}
                focusedRegionId={focusedRegionId}
                longPress={longPress}
            />
            <AdjustmentLayerName name={layer.name} color={layer.color} span={findNameSpan(bands, laneWidth)} />
        </div>
    );
};
