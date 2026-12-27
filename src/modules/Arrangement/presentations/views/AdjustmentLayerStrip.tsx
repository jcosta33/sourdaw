import {
    type KeyboardEvent as ReactKeyboardEvent,
    type ReactElement,
    type MouseEvent as ReactMouseEvent,
    type PointerEvent as ReactPointerEvent,
    type RefObject,
    useEffect,
    useLayoutEffect,
    useRef,
    useState,
} from 'react';

import { X } from 'lucide-react';

import { DawCompactCheckbox } from '#/components/daw/DawCompactCheckbox';
import {
    SIGNAL_TEXT_CLASS,
    SIGNAL_TINT_CLASS,
    SIGNAL_TOP_LINE_CLASS,
    signalColorStyle,
} from '#/components/daw/signalTintStyle';
import { StatusAnnouncement } from '#/components/daw/StatusAnnouncement';
import { type LongPressPoint, useLongPress } from '#/components/daw/useLongPress';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Dialog, DialogContent } from '#/components/ui/dialog';
import { Slider } from '#/components/ui/slider';
import { useStore } from '#/infra/store/useStore';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { captureGestureBeat } from '#/modules/Transport/stores';
import { cn } from '#/utils/Styles/cn';
import { FILLED_SHAPE_EDGE_CLASS_NAME } from '#/utils/UI/forcedColourEdge';
import { keepFocusOnPress, releaseHeaderFocus } from '#/utils/UI/keepFocusOnPress';

import {
    adjustmentLayerStore,
    EFFECT_PRESETS,
    type AdjustmentLayer,
    type AdjustmentLayerState,
    type AdjustmentRegion,
} from '../../stores/adjustmentLayer';
import { trackStore, defaultTrackState } from '../../stores/trackStore';

import {
    computeLayerBands,
    EMPTY_RANGE_SENTINEL,
    findNameSpan,
    isKeySpaceCovered,
    type RegionDragPreview,
} from './adjustmentLayerBands';
import { AdjustmentLayerControls } from './AdjustmentLayerControls';
import {
    handleLayerRowKeyDown,
    handleRegionEdgeKeyDown,
    handleRegionKeyDown,
    MIN_REGION_BEATS,
    type RegionEdge,
} from './adjustmentLayerKeyboard';
import {
    AdjustmentLayerMenu,
    type AddRegionTarget,
    type LayerMenuActions,
    type OpenLayerMenu,
} from './AdjustmentLayerMenu';
import { AdjustmentLayerName } from './AdjustmentLayerName';
import { AdjustmentRegionBand, type FadePreview } from './AdjustmentRegionBand';
import { TimelineChromeSurface } from './TimelineChromeSurface';
import { type AdjustmentLayerFocus, useAdjustmentLayerFocus } from './useAdjustmentLayerFocus';
import { useLaneAltClick } from './useLaneAltClick';
import { useWindowDrag } from './useWindowDrag';

export { DEFAULT_FULL_RANGE_REGION, EMPTY_RANGE_SENTINEL } from './adjustmentLayerBands';

type AdjustmentLayerStripProps = {
    pixelsPerBeat: number;
    scrollX: number;
    /** Where focus goes when the last layer, which held it, takes the strip with it. */
    focusAfterCollapse?: () => void;
};

type LayerContextMenu = { kind: 'none' } | OpenLayerMenu;

type InspectorState = { layerId: string } | null;

const ROW_HEIGHT = 20;
const DISABLED_BAND_OPACITY = 0.4;

/** One row per layer, so a project with no layers has no strip. */
export const getAdjustmentLayerStripHeight = (layerCount: number): number => layerCount * ROW_HEIGHT;

const defaultState: AdjustmentLayerState = { layers: [] };

/**
 * False once an undo or a collaborator has removed or changed the region a drag holds; a write then
 * would overwrite their edit, or drop the redo.
 */
const isRegionAsPressed = (pressed: AdjustmentRegion): boolean => {
    const stored = adjustmentLayerStore.value?.layers
        .flatMap((layer) => layer.regions)
        .find((region) => region.id === pressed.id);
    return (
        stored !== undefined &&
        stored.startBeat === pressed.startBeat &&
        stored.endBeat === pressed.endBeat &&
        stored.fadeInBeats === pressed.fadeInBeats &&
        stored.fadeOutBeats === pressed.fadeOutBeats
    );
};

/** A tooltip of a row's keys is portalled out of the row, yet React still bubbles its events there. */
const isFromPortal = (event: { target: EventTarget; currentTarget: Element }): boolean =>
    event.target instanceof Node && !event.currentTarget.contains(event.target);

export const AdjustmentLayerStrip = ({ focusAfterCollapse, ...view }: AdjustmentLayerStripProps): ReactElement => {
    const { layers } = useStore(adjustmentLayerStore, defaultState);
    const menuRef = useRef<HTMLDivElement>(null);
    // Out here, since the focus has to be passed on as the last layer takes the strip with it.
    const focus = useAdjustmentLayerFocus({ layers, menuRef, focusAfterCollapse });
    return (
        <>
            {layers.length > 0 ? <AdjustmentLayerRows {...view} focus={focus} menuRef={menuRef} /> : null}
            <StatusAnnouncement announcement={focus.announcement} />
        </>
    );
};

type AdjustmentLayerRowsProps = Omit<AdjustmentLayerStripProps, 'focusAfterCollapse'> & {
    focus: AdjustmentLayerFocus;
    menuRef: RefObject<HTMLDivElement | null>;
};

const AdjustmentLayerRows = ({ pixelsPerBeat, scrollX, focus, menuRef }: AdjustmentLayerRowsProps): ReactElement => {
    const state = useStore(adjustmentLayerStore, defaultState);
    const trackState = useStore(trackStore, defaultTrackState);
    const layers = state.layers;

    const [contextMenu, setContextMenu] = useState<LayerContextMenu>({ kind: 'none' });
    const [inspector, setInspector] = useState<InspectorState>(null);
    const [tracksPicker, setTracksPicker] = useState<{ layerId: string } | null>(null);
    const [dragPreview, setDragPreview] = useState<RegionDragPreview | null>(null);
    const [fadePreview, setFadePreview] = useState<FadePreview | null>(null);
    /** The region under a live drag, whose grips stay shown wherever the pointer goes. */
    const [draggedRegionId, setDraggedRegionId] = useState<string | null>(null);
    // The layer row that holds the strip's single tab stop; arrows move it.
    const [focusedLayerId, setFocusedLayerId] = useState<string | null>(null);
    // One drag at a time, of a region or of a fade.
    const windowDrag = useWindowDrag();
    const stripRef = useRef<HTMLDivElement>(null);
    const [stripWidth, setStripWidth] = useState(0);

    const endDragPreview = (): void => {
        setDragPreview(null);
        setFadePreview(null);
        setDraggedRegionId(null);
    };

    useLayoutEffect(() => {
        const strip = stripRef.current;
        if (!strip) {
            return undefined;
        }
        const observer = new ResizeObserver((entries) => {
            const entry = entries[0];
            if (entry) {
                setStripWidth(entry.contentRect.width);
            }
        });
        observer.observe(strip);
        setStripWidth(strip.getBoundingClientRect().width);
        return () => observer.disconnect();
    }, []);

    useEffect(() => {
        if (contextMenu.kind === 'none') {
            return undefined;
        }
        const handleClick = (e: globalThis.MouseEvent) => {
            if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
                setContextMenu({ kind: 'none' });
            }
        };
        const handleEscape = (e: globalThis.KeyboardEvent) => {
            if (e.key === 'Escape') {
                setContextMenu({ kind: 'none' });
            }
        };
        window.addEventListener('mousedown', handleClick);
        window.addEventListener('keydown', handleEscape);
        return () => {
            window.removeEventListener('mousedown', handleClick);
            window.removeEventListener('keydown', handleEscape);
        };
    }, [contextMenu.kind, menuRef]);

    const startRegionDrag = (
        e: ReactMouseEvent,
        region: AdjustmentRegion,
        kind: 'move' | 'resizeStart' | 'resizeEnd'
    ) => {
        // Before the button check: a right press must not focus the region either.
        keepFocusOnPress(e);
        if (e.button !== 0) {
            return;
        }
        e.stopPropagation();
        const startClientX = e.clientX;
        const origStart = region.startBeat;
        const origEnd = region.endBeat;

        // Last position computed by handleMove, read synchronously by handleUp.
        // Using a plain closure variable (rather than reading dragPreview state
        // synced through an effect) avoids a one-commit lag when the final
        // mousemove and mouseup coalesce before React flushes the effect.
        let lastPreview: RegionDragPreview | null = null;

        const handleMove = (deltaPx: number | null) => {
            if (deltaPx === null) {
                lastPreview = null;
                setDragPreview(null);
                return;
            }
            const deltaBeats = deltaPx / pixelsPerBeat;
            let nextStart = origStart;
            let nextEnd = origEnd;
            if (kind === 'move') {
                nextStart = Math.max(0, origStart + deltaBeats);
                // Keeps the end exact where the start has not moved, which adding the length back may not.
                nextEnd = nextStart === origStart ? origEnd : nextStart + (origEnd - origStart);
            } else if (kind === 'resizeStart') {
                nextStart = Math.max(0, Math.min(origStart + deltaBeats, origEnd - MIN_REGION_BEATS));
            } else {
                nextEnd = Math.max(origStart + MIN_REGION_BEATS, origEnd + deltaBeats);
            }
            lastPreview = { regionId: region.id, startBeat: nextStart, endBeat: nextEnd };
            setDragPreview(lastPreview);
        };

        const handleUp = () => {
            endDragPreview();
            if (!lastPreview || !isRegionAsPressed(region)) {
                return;
            }
            const { startBeat, endBeat } = lastPreview;
            if (startBeat === origStart && endBeat === origEnd) {
                return;
            }
            moveRegion(region.id, startBeat, endBeat);
        };

        windowDrag.start({ startClientX, onMove: handleMove, onRelease: handleUp, onCancel: endDragPreview });
        setDraggedRegionId(region.id);
    };

    const startFadeDrag = (e: ReactMouseEvent, region: AdjustmentRegion, kind: 'fadeIn' | 'fadeOut') => {
        keepFocusOnPress(e);
        if (e.button !== 0) {
            return;
        }
        e.stopPropagation();
        const startClientX = e.clientX;
        const regionWidthBeats = Math.max(0.0001, region.endBeat - region.startBeat);
        const origFadeIn = region.fadeInBeats;
        const origFadeOut = region.fadeOutBeats;

        // Last fade computed by handleMove, read synchronously by handleUp.
        // Using a plain closure variable (rather than reading fadePreview state
        // synced through an effect) avoids a one-commit lag when the final
        // mousemove and mouseup coalesce before React flushes the effect.
        let lastFade: FadePreview | null = null;

        const handleMove = (deltaPx: number | null) => {
            if (deltaPx === null) {
                lastFade = null;
                setFadePreview(null);
                return;
            }
            const deltaBeats = deltaPx / pixelsPerBeat;
            let nextFadeIn = origFadeIn;
            let nextFadeOut = origFadeOut;
            if (kind === 'fadeIn') {
                nextFadeIn = Math.max(0, Math.min(regionWidthBeats - origFadeOut, origFadeIn + deltaBeats));
            } else {
                nextFadeOut = Math.max(0, Math.min(regionWidthBeats - origFadeIn, origFadeOut - deltaBeats));
            }
            lastFade = { regionId: region.id, fadeInBeats: nextFadeIn, fadeOutBeats: nextFadeOut };
            setFadePreview(lastFade);
        };

        const handleUp = () => {
            endDragPreview();
            if (!lastFade || !isRegionAsPressed(region)) {
                return;
            }
            const { regionId, fadeInBeats, fadeOutBeats } = lastFade;
            if (fadeInBeats === origFadeIn && fadeOutBeats === origFadeOut) {
                return;
            }
            setRegionFades(regionId, fadeInBeats, fadeOutBeats);
        };

        windowDrag.start({ startClientX, onMove: handleMove, onRelease: handleUp, onCancel: endDragPreview });
        setDraggedRegionId(region.id);
    };

    // These wrappers dispatch commands from UI handlers (click / slider / lane
    // click). The resulting state is observed reactively via the store, so each
    // dispatch is fire-and-forget — no rejection to await at the call site.
    const toggleLayer = (layerId: string) => {
        void executeUserAppAction({ type: 'toggleAdjustmentLayer', payload: { layerId } });
    };

    // Removals go through the focus, which has to know which of them a key asked for.
    const { removeLayer, removeRegion } = focus;

    const setLayerMix = (layerId: string, mix: number) => {
        void executeUserAppAction({ type: 'setLayerMix', payload: { layerId, mix } });
    };

    const setLayerParameter = (layerId: string, paramName: string, value: number) => {
        void executeUserAppAction({ type: 'setLayerParameter', payload: { layerId, paramName, value } });
    };

    const setAffectedTracks = (layerId: string, trackIds: string[]) => {
        void executeUserAppAction({ type: 'setLayerAffectedTracks', payload: { layerId, trackIds } });
    };

    const addRegionAtBeat = (layerId: string, beat: number) => {
        const start = Math.max(0, Math.floor(beat));
        void executeUserAppAction({
            type: 'addAdjustmentRegion',
            payload: { layerId, startBeat: start, endBeat: start + 4, blend: 1 },
        });
    };

    const readBeatAt = (row: HTMLElement, clientX: number): number =>
        (clientX - row.getBoundingClientRect().left + scrollX) / pixelsPerBeat;

    const openLayerMenuAtPointer = (layer: AdjustmentLayer, row: HTMLElement, point: LongPressPoint) => {
        const addRegion: AddRegionTarget = { at: 'pointer', beat: readBeatAt(row, point.clientX) };
        setContextMenu({ kind: 'layer', x: point.clientX, y: point.clientY, layer, addRegion, opener: null });
    };

    const handleLayerContextMenu = (e: ReactMouseEvent<HTMLDivElement>, layer: AdjustmentLayer) => {
        e.preventDefault();
        e.stopPropagation();
        openLayerMenuAtPointer(layer, e.currentTarget, e);
    };

    const openRegionMenu = (layer: AdjustmentLayer, region: AdjustmentRegion, point: LongPressPoint) => {
        // A held pen armed a drag before its menu was due; the menu takes its place.
        windowDrag.cancel();
        // Only the pointer asks here, and a long press sends no mouse down.
        releaseHeaderFocus();
        setContextMenu({ kind: 'region', x: point.clientX, y: point.clientY, layer, region, opener: null });
    };

    const handleRegionContextMenu = (e: ReactMouseEvent, layer: AdjustmentLayer, region: AdjustmentRegion) => {
        e.preventDefault();
        e.stopPropagation();
        openRegionMenu(layer, region, e);
    };

    const handleRegionDoubleClick = (e: ReactMouseEvent, layer: AdjustmentLayer) => {
        e.preventDefault();
        e.stopPropagation();
        setInspector({ layerId: layer.id });
    };

    // ── Keyboard ──────────────────────────────────────────────────────
    const onLayerRowKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>, layer: AdjustmentLayer) =>
        handleLayerRowKeyDown(event, {
            openMenu: (position) => {
                const opener = event.target instanceof HTMLElement ? event.target : null;
                setContextMenu({ kind: 'layer', ...position, layer, addRegion: { at: 'playhead' }, opener });
            },
            // The key press is the gesture: its beat is stamped by the gesture clock.
            addRegionAtPlayhead: () => addRegionAtBeat(layer.id, captureGestureBeat()),
        });

    const moveRegion = (regionId: string, startBeat: number, endBeat: number) => {
        void executeUserAppAction({ type: 'moveAdjustmentRegion', payload: { regionId, startBeat, endBeat } });
    };

    const setRegionFades = (regionId: string, fadeInBeats: number, fadeOutBeats: number) => {
        void executeUserAppAction({ type: 'setLayerFades', payload: { regionId, fadeInBeats, fadeOutBeats } });
    };

    const onRegionKeyDown = (
        event: ReactKeyboardEvent<HTMLButtonElement>,
        layer: AdjustmentLayer,
        region: AdjustmentRegion
    ) =>
        handleRegionKeyDown(event, region, {
            openMenu: (position) =>
                setContextMenu({ kind: 'region', ...position, layer, region, opener: event.currentTarget }),
            openInspector: () => setInspector({ layerId: layer.id }),
            remove: () => removeRegion(layer.id, region.id, true),
            move: (startBeat, endBeat) => moveRegion(region.id, startBeat, endBeat),
        });

    const onRegionEdgeKeyDown = (
        event: ReactKeyboardEvent<HTMLDivElement>,
        region: AdjustmentRegion,
        edge: RegionEdge
    ) =>
        handleRegionEdgeKeyDown(event, region, edge, (startBeat, endBeat) => moveRegion(region.id, startBeat, endBeat));

    // A dialog notes its opener as it opens, and a menu item chosen by key is about to be gone; so the
    // focus goes back to what the menu was opened on first.
    const returnToMenuOpener = (byKey: boolean): void => {
        if (byKey && contextMenu.kind !== 'none') {
            contextMenu.opener?.focus();
        }
    };

    const menuActions: LayerMenuActions = {
        toggleLayer,
        editParameters: (layerId, byKey) => {
            returnToMenuOpener(byKey);
            setInspector({ layerId });
        },
        openAffectedTracks: (layerId, byKey) => {
            returnToMenuOpener(byKey);
            setTracksPicker({ layerId });
        },
        addRegionAtBeat,
        setLayerMix,
        removeLayer,
        removeRegion,
    };

    const inspectorLayer = inspector ? (layers.find((l) => l.id === inspector.layerId) ?? null) : null;
    const tabStopLayerId = layers.some((layer) => layer.id === focusedLayerId) ? focusedLayerId : layers[0]?.id;

    return (
        <TimelineChromeSurface
            ref={stripRef}
            tone="slot"
            // Clip, not hidden: focusing a band out of view must not scroll the strip.
            className="select-none overflow-clip"
            style={{ height: getAdjustmentLayerStripHeight(layers.length) }}
            role="region"
            aria-label="Adjustment layers"
        >
            {/* Static wrapper: the rows stay positioned against the strip surface. */}
            <div role="grid" aria-label="Adjustment layer lanes">
                {layers.map((layer, idx) => {
                    const yOffset = idx * ROW_HEIGHT;
                    return (
                        <AdjustmentLayerRow
                            key={layer.id}
                            layer={layer}
                            yOffset={yOffset}
                            pixelsPerBeat={pixelsPerBeat}
                            scrollX={scrollX}
                            laneWidth={stripWidth}
                            dragPreview={dragPreview}
                            fadePreview={fadePreview}
                            draggedRegionId={draggedRegionId}
                            focus={focus}
                            isTabStop={layer.id === tabStopLayerId}
                            onRowFocus={() => setFocusedLayerId(layer.id)}
                            onAddRegionAtBeat={addRegionAtBeat}
                            readBeatAt={readBeatAt}
                            onLayerContextMenu={handleLayerContextMenu}
                            onLayerLongPress={openLayerMenuAtPointer}
                            onRegionLongPress={openRegionMenu}
                            onLayerRowKeyDown={onLayerRowKeyDown}
                            onRegionContextMenu={handleRegionContextMenu}
                            onRegionDoubleClick={handleRegionDoubleClick}
                            onRegionKeyDown={onRegionKeyDown}
                            onRegionEdgeKeyDown={onRegionEdgeKeyDown}
                            onSetRegionFades={setRegionFades}
                            onRegionDragStart={startRegionDrag}
                            onFadeDragStart={startFadeDrag}
                            onToggleEnabled={() => toggleLayer(layer.id)}
                            onRemoveLayer={(byKey) => removeLayer(layer.id, byKey)}
                            onOpenAffectedTracks={() => setTracksPicker({ layerId: layer.id })}
                        />
                    );
                })}
            </div>

            {contextMenu.kind !== 'none' ? (
                <AdjustmentLayerMenu
                    menu={contextMenu}
                    menuRef={menuRef}
                    actions={menuActions}
                    onClose={() => setContextMenu({ kind: 'none' })}
                />
            ) : null}

            {inspectorLayer ? (
                <AdjustmentLayerParamEditor
                    layer={inspectorLayer}
                    onClose={() => setInspector(null)}
                    onSetParameter={(paramName, value) => setLayerParameter(inspectorLayer.id, paramName, value)}
                    onSetMix={(mix) => setLayerMix(inspectorLayer.id, mix)}
                />
            ) : null}

            {tracksPicker ? (
                <AffectedTracksPicker
                    layer={layers.find((l) => l.id === tracksPicker.layerId) ?? null}
                    tracks={trackState.tracks.map((t) => ({ id: t.id, name: t.name }))}
                    onClose={() => setTracksPicker(null)}
                    onChange={(trackIds) => setAffectedTracks(tracksPicker.layerId, trackIds)}
                />
            ) : null}
        </TimelineChromeSurface>
    );
};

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

const AdjustmentLayerRow = ({
    layer,
    yOffset,
    pixelsPerBeat,
    scrollX,
    laneWidth,
    dragPreview,
    fadePreview,
    draggedRegionId,
    focus,
    isTabStop,
    onRowFocus,
    onAddRegionAtBeat,
    readBeatAt,
    onLayerContextMenu,
    onLayerRowKeyDown,
    onRegionContextMenu,
    onRegionDoubleClick,
    onRegionKeyDown,
    onRegionEdgeKeyDown,
    onSetRegionFades,
    onRegionDragStart,
    onFadeDragStart,
    onToggleEnabled,
    onRemoveLayer,
    onOpenAffectedTracks,
    onLayerLongPress,
    onRegionLongPress,
}: AdjustmentLayerRowProps): ReactElement => {
    const [focusedRegionId, setFocusedRegionId] = useState<string | null>(null);
    const longPress = useLongPress();
    const laneAltClick = useLaneAltClick({
        isFromPortal,
        readBeatAt,
        onAddRegionAtBeat: (beat) => onAddRegionAtBeat(layer.id, beat),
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
                onRegionLongPress(layer, region, point);
                return;
            }
            onLayerLongPress(layer, row, point);
        });
    };

    const bands = computeLayerBands(layer, { pixelsPerBeat, scrollX, laneWidth, dragPreview });

    return (
        <div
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
            onClick={laneAltClick.handleClick}
            onMouseDown={laneAltClick.recordMouseDown}
            onPointerDown={startLongPress}
            // Ahead of the bands and grips. No long press starts on a key, so a press on one is a real one.
            onMouseDownCapture={(e) => {
                laneAltClick.recordMouseDownCapture(e);
                if (!isFromPortal(e) && e.target instanceof Element && !e.target.closest('[data-layer-controls]')) {
                    longPress.swallowEmulatedPress(e);
                }
            }}
            onContextMenu={(e) => {
                if (isFromPortal(e)) {
                    return;
                }
                // The platform's own long press got there first.
                longPress.settle();
                onLayerContextMenu(e, layer);
            }}
            onKeyDown={(e) => onLayerRowKeyDown(e, layer)}
            onFocus={(e) => {
                const regionId = readRegionId(e.target);
                setFocusedRegionId(regionId);
                focus.holdFocus(layer.id, regionId);
                if (e.target === e.currentTarget) {
                    onRowFocus();
                }
            }}
            onBlur={(e) => {
                focus.releaseFocusOnBlur(e);
                if (!e.currentTarget.contains(e.relatedTarget)) {
                    setFocusedRegionId(null);
                }
            }}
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
            <AdjustmentLayerName name={layer.name} color={layer.color} span={findNameSpan(bands, laneWidth)} />
        </div>
    );
};

type AdjustmentLayerParamEditorProps = {
    layer: AdjustmentLayer;
    onClose: () => void;
    onSetParameter: (paramName: string, value: number) => void;
    onSetMix: (mix: number) => void;
};

const AdjustmentLayerParamEditor = ({
    layer,
    onClose,
    onSetParameter,
    onSetMix,
}: AdjustmentLayerParamEditorProps): ReactElement => {
    const presetParams = EFFECT_PRESETS[layer.effectType] ?? [];
    const paramByName = new Map(layer.parameters.map((p) => [p.name, p]));

    return (
        <Dialog
            open
            onOpenChange={(open) => {
                if (!open) {
                    onClose();
                }
            }}
        >
            <DialogContent
                showCloseButton={false}
                aria-modal="true"
                aria-label={`Adjustment Layer: ${layer.name}`}
                className="w-[380px] sm:max-w-[380px]"
            >
                <Row justify="between">
                    <div>
                        <div
                            className={cn('text-xs font-medium', SIGNAL_TEXT_CLASS)}
                            style={signalColorStyle(layer.color)}
                        >
                            {layer.name}
                        </div>
                        <div className="text-[11px] uppercase tracking-wider text-text-tertiary">
                            {layer.effectType}
                        </div>
                    </div>
                    <Button variant="ghost" size="icon-xs" type="button" onClick={onClose} aria-label="Close inspector">
                        <X />
                    </Button>
                </Row>

                <div>
                    <div className="mb-1 text-[11px] font-medium text-text-tertiary">Mix</div>
                    <Slider
                        aria-label="Mix"
                        min={0}
                        max={1}
                        step={0.01}
                        value={[layer.mix]}
                        onValueChange={(values: number[]) => {
                            const next = values[0];
                            if (typeof next === 'number') {
                                onSetMix(next);
                            }
                        }}
                    />
                </div>

                <Stack gap={2}>
                    {presetParams.map((preset) => {
                        const current = paramByName.get(preset.name) ?? preset;
                        return (
                            <div key={preset.name}>
                                <Row justify="between" className="mb-1 text-[11px]">
                                    <span className="font-medium">{preset.name}</span>
                                    <span className="text-text-tertiary">
                                        {current.value.toFixed(2)}
                                        {preset.unit}
                                    </span>
                                </Row>
                                <Slider
                                    aria-label={preset.name}
                                    min={preset.min}
                                    max={preset.max}
                                    step={(preset.max - preset.min) / 200}
                                    value={[current.value]}
                                    onValueChange={(values: number[]) => {
                                        const next = values[0];
                                        if (typeof next === 'number') {
                                            onSetParameter(preset.name, next);
                                        }
                                    }}
                                />
                            </div>
                        );
                    })}
                </Stack>
            </DialogContent>
        </Dialog>
    );
};

type AffectedTracksPickerProps = {
    layer: AdjustmentLayer | null;
    tracks: Array<{ id: string; name: string }>;
    onClose: () => void;
    onChange: (trackIds: string[]) => void;
};

const AffectedTracksPicker = ({ layer, tracks, onClose, onChange }: AffectedTracksPickerProps): ReactElement | null => {
    if (!layer) {
        return null;
    }
    const selected = new Set(layer.affectedTrackIds);

    const toggle = (trackId: string) => {
        const next = new Set(selected);
        if (next.has(trackId)) {
            next.delete(trackId);
        } else {
            next.add(trackId);
        }
        onChange(Array.from(next));
    };

    const clearAll = () => onChange([]);

    return (
        <Dialog
            open
            onOpenChange={(open) => {
                if (!open) {
                    onClose();
                }
            }}
        >
            <DialogContent
                showCloseButton={false}
                aria-modal="true"
                aria-label={`Affected tracks for ${layer.name}`}
                className="w-[320px] sm:max-w-[320px]"
            >
                <Row justify="between">
                    <div>
                        <div
                            className={cn('text-xs font-medium', SIGNAL_TEXT_CLASS)}
                            style={signalColorStyle(layer.color)}
                        >
                            {layer.name}
                        </div>
                        <div className="text-[11px] uppercase tracking-wider text-text-tertiary">Affected Tracks</div>
                    </div>
                    <Button
                        variant="ghost"
                        size="icon-xs"
                        type="button"
                        onClick={onClose}
                        aria-label="Close tracks picker"
                    >
                        <X />
                    </Button>
                </Row>

                <p className="text-[11px] text-text-tertiary">
                    {selected.size === 0
                        ? 'No selection — all tracks at or below the insertion index receive this layer.'
                        : `${String(selected.size)} track${selected.size === 1 ? '' : 's'} selected.`}
                </p>

                <Stack gap={1} className="max-h-[260px] overflow-y-auto pr-1">
                    {tracks.length === 0 ? (
                        <p className="text-[11px] text-text-tertiary">No tracks available.</p>
                    ) : (
                        tracks.map((track) => {
                            const active = selected.has(track.id);
                            return (
                                <Row
                                    as="label"
                                    gap={2}
                                    className="cursor-pointer rounded-sm px-2 py-1 text-[11px] hover:bg-surface-raised"
                                    key={track.id}
                                >
                                    <DawCompactCheckbox
                                        type="checkbox"
                                        checked={active}
                                        onChange={() => toggle(track.id)}
                                    />
                                    <span className="truncate">{track.name || track.id}</span>
                                </Row>
                            );
                        })
                    )}
                </Stack>

                <Row justify="between">
                    <Button variant="ghost" size="sm" type="button" onClick={clearAll}>
                        Clear (= all below)
                    </Button>
                    <Button variant="default" size="sm" type="button" onClick={onClose}>
                        Done
                    </Button>
                </Row>
            </DialogContent>
        </Dialog>
    );
};
