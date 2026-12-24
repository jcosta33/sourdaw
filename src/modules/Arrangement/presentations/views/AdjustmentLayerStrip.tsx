import {
    type KeyboardEvent as ReactKeyboardEvent,
    type ReactElement,
    type MouseEvent as ReactMouseEvent,
    type PointerEvent as ReactPointerEvent,
    useEffect,
    useLayoutEffect,
    useRef,
    useState,
} from 'react';

import { Plus, Power, Settings2, Trash2, X } from 'lucide-react';

import { DawCompactCheckbox } from '#/components/daw/DawCompactCheckbox';
import { DawContextMenuSurface } from '#/components/daw/DawContextMenuSurface';
import { DawMenuButton, DawMenuMutedRow, DawMenuSeparator } from '#/components/daw/DawMenuParts';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Dialog, DialogContent } from '#/components/ui/dialog';
import { Slider } from '#/components/ui/slider';
import { useStore } from '#/infra/store/useStore';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { captureGestureBeat } from '#/modules/Transport/stores';
import { cn } from '#/utils/Styles/cn';
import { keepFocusOnPress, releaseHeaderFocus } from '#/utils/UI/keepFocusOnPress';
import {
    SIGNAL_TEXT_CLASS,
    SIGNAL_TINT_CLASS,
    SIGNAL_TOP_LINE_CLASS,
    signalColorStyle,
} from '#/utils/UI/signalTintStyle';
import { type LongPressPoint, useLongPress } from '#/utils/UI/useLongPress';

import {
    adjustmentLayerStore,
    EFFECT_PRESETS,
    type AdjustmentLayer,
    type AdjustmentLayerState,
    type AdjustmentRegion,
} from '../../stores/adjustmentLayer';
import { trackStore, defaultTrackState } from '../../stores/trackStore';

import { AdjustmentLayerControls } from './AdjustmentLayerControls';
import {
    handleLayerRowKeyDown,
    handleRegionEdgeKeyDown,
    handleRegionKeyDown,
    MIN_REGION_BEATS,
    type RegionEdge,
} from './adjustmentLayerKeyboard';
import { AdjustmentRegionBand, type FadePreview } from './AdjustmentRegionBand';
import { TimelineChromeSurface } from './TimelineChromeSurface';

type AdjustmentLayerStripProps = {
    pixelsPerBeat: number;
    scrollX: number;
};

/** Where the layer menu adds a region: under the pointer that opened it, or at the playhead. */
type AddRegionTarget = { at: 'pointer'; beat: number } | { at: 'playhead' };

type LayerContextMenu =
    | { kind: 'none' }
    | { kind: 'layer'; x: number; y: number; layer: AdjustmentLayer; addRegion: AddRegionTarget }
    | { kind: 'region'; x: number; y: number; layer: AdjustmentLayer; region: AdjustmentRegion };

type InspectorState = { layerId: string } | null;

type DragState =
    | { kind: 'move'; regionId: string; layerId: string; startClientX: number; origStart: number; origEnd: number }
    | {
          kind: 'resizeStart';
          regionId: string;
          layerId: string;
          startClientX: number;
          origStart: number;
          origEnd: number;
      }
    | { kind: 'resizeEnd'; regionId: string; layerId: string; startClientX: number; origStart: number; origEnd: number }
    | {
          kind: 'fadeIn';
          regionId: string;
          layerId: string;
          startClientX: number;
          origFadeIn: number;
          origFadeOut: number;
          regionWidthBeats: number;
      }
    | {
          kind: 'fadeOut';
          regionId: string;
          layerId: string;
          startClientX: number;
          origFadeIn: number;
          origFadeOut: number;
          regionWidthBeats: number;
      }
    | null;

const ROW_HEIGHT = 20;
const MIN_DRAG_PX = 3;
const DISABLED_BAND_OPACITY = 0.4;

/** One row per layer, so a project with no layers has no strip. */
export const getAdjustmentLayerStripHeight = (layerCount: number): number => layerCount * ROW_HEIGHT;

const defaultState: AdjustmentLayerState = { layers: [] };

export const AdjustmentLayerStrip = (props: AdjustmentLayerStripProps): ReactElement | null => {
    const { layers } = useStore(adjustmentLayerStore, defaultState);
    if (layers.length === 0) {
        return null;
    }
    return <AdjustmentLayerRows {...props} />;
};

const AdjustmentLayerRows = ({ pixelsPerBeat, scrollX }: AdjustmentLayerStripProps): ReactElement => {
    const state = useStore(adjustmentLayerStore, defaultState);
    const trackState = useStore(trackStore, defaultTrackState);
    const layers = state.layers;

    const [contextMenu, setContextMenu] = useState<LayerContextMenu>({ kind: 'none' });
    const [inspector, setInspector] = useState<InspectorState>(null);
    const [tracksPicker, setTracksPicker] = useState<{ layerId: string } | null>(null);
    const [dragPreview, setDragPreview] = useState<{ regionId: string; startBeat: number; endBeat: number } | null>(
        null
    );
    const [fadePreview, setFadePreview] = useState<FadePreview | null>(null);
    /** The region under a live drag, whose grips stay shown wherever the pointer goes. */
    const [draggedRegionId, setDraggedRegionId] = useState<string | null>(null);
    // The layer row that holds the strip's single tab stop; arrows move it.
    const [focusedLayerId, setFocusedLayerId] = useState<string | null>(null);
    const dragStateRef = useRef<DragState>(null);
    const menuRef = useRef<HTMLDivElement>(null);
    // Holds the teardown for the in-flight drag's global listeners (region or
    // fade) so an unmount mid-drag can detach them; null when no drag is active.
    const dragCleanupRef = useRef<(() => void) | null>(null);
    const stripRef = useRef<HTMLDivElement>(null);
    const [stripWidth, setStripWidth] = useState(0);

    // Detach any global drag listeners still attached when the strip unmounts.
    useEffect(() => {
        return () => {
            dragCleanupRef.current?.();
            dragCleanupRef.current = null;
        };
    }, []);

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
    }, [contextMenu.kind]);

    const startRegionDrag = (
        e: ReactMouseEvent,
        layer: AdjustmentLayer,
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

        dragStateRef.current = { kind, layerId: layer.id, regionId: region.id, startClientX, origStart, origEnd };
        setDraggedRegionId(region.id);

        // Last position computed by handleMove, read synchronously by handleUp.
        // Using a plain closure variable (rather than reading dragPreview state
        // synced through an effect) avoids a one-commit lag when the final
        // mousemove and mouseup coalesce before React flushes the effect.
        let lastPreview: { regionId: string; startBeat: number; endBeat: number } | null = null;

        const handleMove = (moveEvent: globalThis.MouseEvent) => {
            const deltaPx = moveEvent.clientX - startClientX;
            if (Math.abs(deltaPx) < MIN_DRAG_PX) {
                return;
            }
            const deltaBeats = deltaPx / pixelsPerBeat;
            let nextStart = origStart;
            let nextEnd = origEnd;
            if (kind === 'move') {
                nextStart = Math.max(0, origStart + deltaBeats);
                nextEnd = nextStart + (origEnd - origStart);
            } else if (kind === 'resizeStart') {
                nextStart = Math.max(0, Math.min(origStart + deltaBeats, origEnd - MIN_REGION_BEATS));
            } else {
                nextEnd = Math.max(origStart + MIN_REGION_BEATS, origEnd + deltaBeats);
            }
            lastPreview = { regionId: region.id, startBeat: nextStart, endBeat: nextEnd };
            setDragPreview(lastPreview);
        };

        const detachListeners = () => {
            window.removeEventListener('mousemove', handleMove);
            window.removeEventListener('mouseup', handleUp);
        };

        const handleUp = () => {
            detachListeners();
            const finalPreview = lastPreview;
            dragStateRef.current = null;
            dragCleanupRef.current = null;
            if (finalPreview) {
                // Fire-and-forget command dispatch from a mouseup handler; the
                // store update is observed reactively, no rejection to await here.
                void executeUserAppAction({
                    type: 'moveAdjustmentRegion',
                    payload: {
                        regionId: finalPreview.regionId,
                        startBeat: finalPreview.startBeat,
                        endBeat: finalPreview.endBeat,
                    },
                });
            }
            setDragPreview(null);
            setDraggedRegionId(null);
        };

        dragCleanupRef.current = detachListeners;
        window.addEventListener('mousemove', handleMove);
        window.addEventListener('mouseup', handleUp);
    };

    const startFadeDrag = (
        e: ReactMouseEvent,
        layer: AdjustmentLayer,
        region: AdjustmentRegion,
        kind: 'fadeIn' | 'fadeOut'
    ) => {
        keepFocusOnPress(e);
        if (e.button !== 0) {
            return;
        }
        e.stopPropagation();
        const startClientX = e.clientX;
        const regionWidthBeats = Math.max(0.0001, region.endBeat - region.startBeat);
        const origFadeIn = region.fadeInBeats;
        const origFadeOut = region.fadeOutBeats;

        dragStateRef.current = {
            kind,
            layerId: layer.id,
            regionId: region.id,
            startClientX,
            origFadeIn,
            origFadeOut,
            regionWidthBeats,
        };
        setDraggedRegionId(region.id);

        // Last fade computed by handleMove, read synchronously by handleUp.
        // Using a plain closure variable (rather than reading fadePreview state
        // synced through an effect) avoids a one-commit lag when the final
        // mousemove and mouseup coalesce before React flushes the effect.
        let lastFade: FadePreview | null = null;

        const handleMove = (moveEvent: globalThis.MouseEvent) => {
            const deltaPx = moveEvent.clientX - startClientX;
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

        const detachListeners = () => {
            window.removeEventListener('mousemove', handleMove);
            window.removeEventListener('mouseup', handleUp);
        };

        const handleUp = () => {
            detachListeners();
            const finalPreview = lastFade;
            dragStateRef.current = null;
            dragCleanupRef.current = null;
            if (finalPreview) {
                // Fire-and-forget command dispatch from a mouseup handler; the
                // store update is observed reactively, no rejection to await here.
                void executeUserAppAction({
                    type: 'setLayerFades',
                    payload: {
                        regionId: finalPreview.regionId,
                        fadeInBeats: finalPreview.fadeInBeats,
                        fadeOutBeats: finalPreview.fadeOutBeats,
                    },
                });
            }
            setFadePreview(null);
            setDraggedRegionId(null);
        };

        dragCleanupRef.current = detachListeners;
        window.addEventListener('mousemove', handleMove);
        window.addEventListener('mouseup', handleUp);
    };

    // These wrappers dispatch commands from UI handlers (click / slider / lane
    // click). The resulting state is observed reactively via the store, so each
    // dispatch is fire-and-forget — no rejection to await at the call site.
    const toggleLayer = (layerId: string) => {
        void executeUserAppAction({ type: 'toggleAdjustmentLayer', payload: { layerId } });
    };

    const removeLayer = (layerId: string) => {
        void executeUserAppAction({ type: 'removeAdjustmentLayer', payload: { layerId } });
    };

    const removeRegion = (layerId: string, regionId: string) => {
        void executeUserAppAction({ type: 'removeAdjustmentRegion', payload: { layerId, regionId } });
    };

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

    const handleLaneClick = (e: ReactMouseEvent<HTMLDivElement>, layer: AdjustmentLayer) => {
        if (e.button !== 0) {
            return;
        }
        if (!e.altKey) {
            return;
        }
        addRegionAtBeat(layer.id, readBeatAt(e.currentTarget, e.clientX));
    };

    const readBeatAt = (row: HTMLElement, clientX: number): number =>
        (clientX - row.getBoundingClientRect().left + scrollX) / pixelsPerBeat;

    const openLayerMenuAtPointer = (layer: AdjustmentLayer, row: HTMLElement, point: LongPressPoint) => {
        const addRegion: AddRegionTarget = { at: 'pointer', beat: readBeatAt(row, point.clientX) };
        setContextMenu({ kind: 'layer', x: point.clientX, y: point.clientY, layer, addRegion });
    };

    const handleLayerContextMenu = (e: ReactMouseEvent<HTMLDivElement>, layer: AdjustmentLayer) => {
        e.preventDefault();
        e.stopPropagation();
        openLayerMenuAtPointer(layer, e.currentTarget, e);
    };

    const openRegionMenu = (layer: AdjustmentLayer, region: AdjustmentRegion, point: LongPressPoint) => {
        // Only the pointer asks here, and a long press sends no mouse down.
        releaseHeaderFocus();
        setContextMenu({ kind: 'region', x: point.clientX, y: point.clientY, layer, region });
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
            openMenu: (position) =>
                setContextMenu({ kind: 'layer', ...position, layer, addRegion: { at: 'playhead' } }),
            // The key press is the gesture: its beat is stamped by the gesture clock.
            addRegionAtPlayhead: () => addRegionAtBeat(layer.id, captureGestureBeat()),
        });

    const moveRegion = (regionId: string, startBeat: number, endBeat: number) => {
        void executeUserAppAction({ type: 'moveAdjustmentRegion', payload: { regionId, startBeat, endBeat } });
    };

    const onRegionKeyDown = (
        event: ReactKeyboardEvent<HTMLButtonElement>,
        layer: AdjustmentLayer,
        region: AdjustmentRegion
    ) =>
        handleRegionKeyDown(event, region, {
            openMenu: (position) => setContextMenu({ kind: 'region', ...position, layer, region }),
            openInspector: () => setInspector({ layerId: layer.id }),
            remove: () => removeRegion(layer.id, region.id),
            move: (startBeat, endBeat) => moveRegion(region.id, startBeat, endBeat),
        });

    const onRegionEdgeKeyDown = (
        event: ReactKeyboardEvent<HTMLDivElement>,
        region: AdjustmentRegion,
        edge: RegionEdge
    ) =>
        handleRegionEdgeKeyDown(event, region, edge, (startBeat, endBeat) => moveRegion(region.id, startBeat, endBeat));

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
                            isTabStop={layer.id === tabStopLayerId}
                            onRowFocus={() => setFocusedLayerId(layer.id)}
                            onLaneClick={handleLaneClick}
                            onLayerContextMenu={handleLayerContextMenu}
                            onLayerLongPress={openLayerMenuAtPointer}
                            onRegionLongPress={openRegionMenu}
                            onLayerRowKeyDown={onLayerRowKeyDown}
                            onRegionContextMenu={handleRegionContextMenu}
                            onRegionDoubleClick={handleRegionDoubleClick}
                            onRegionKeyDown={onRegionKeyDown}
                            onRegionEdgeKeyDown={onRegionEdgeKeyDown}
                            onRegionDragStart={startRegionDrag}
                            onFadeDragStart={startFadeDrag}
                            onToggleEnabled={() => toggleLayer(layer.id)}
                            onRemoveLayer={() => removeLayer(layer.id)}
                            onOpenAffectedTracks={() => setTracksPicker({ layerId: layer.id })}
                        />
                    );
                })}
            </div>

            {contextMenu.kind !== 'none' ? (
                <DawContextMenuSurface
                    ref={menuRef}
                    x={contextMenu.x}
                    y={contextMenu.y}
                    onClose={() => setContextMenu({ kind: 'none' })}
                    data-testid="adjustment-layer-context-menu"
                    className="min-w-[180px] p-1"
                    role="menu"
                >
                    {contextMenu.kind === 'layer' ? (
                        <>
                            <DawMenuMutedRow className="px-2">{contextMenu.layer.name}</DawMenuMutedRow>
                            <DawMenuButton
                                leadingContent={<Power className="size-2.5" />}
                                onClick={() => {
                                    toggleLayer(contextMenu.layer.id);
                                    setContextMenu({ kind: 'none' });
                                }}
                            >
                                {contextMenu.layer.enabled ? 'Disable Layer' : 'Enable Layer'}
                            </DawMenuButton>
                            <DawMenuButton
                                onClick={() => {
                                    setInspector({ layerId: contextMenu.layer.id });
                                    setContextMenu({ kind: 'none' });
                                }}
                            >
                                Edit Parameters…
                            </DawMenuButton>
                            <DawMenuButton
                                leadingContent={<Settings2 className="size-2.5" />}
                                onClick={() => {
                                    setTracksPicker({ layerId: contextMenu.layer.id });
                                    setContextMenu({ kind: 'none' });
                                }}
                            >
                                Affected Tracks…
                            </DawMenuButton>
                            <DawMenuButton
                                leadingContent={<Plus className="size-2.5" />}
                                onClick={() => {
                                    const { addRegion, layer } = contextMenu;
                                    // At the playhead the choice is the gesture, as Enter is on the row.
                                    const beat = addRegion.at === 'pointer' ? addRegion.beat : captureGestureBeat();
                                    addRegionAtBeat(layer.id, beat);
                                    setContextMenu({ kind: 'none' });
                                }}
                            >
                                {contextMenu.addRegion.at === 'pointer' ? 'Add Region Here' : 'Add Region at Playhead'}
                            </DawMenuButton>
                            <DawMenuSeparator />
                            <DawMenuMutedRow className="px-2">Mix</DawMenuMutedRow>
                            <div className="px-2 pb-1.5">
                                <Slider
                                    min={0}
                                    max={1}
                                    step={0.01}
                                    value={[contextMenu.layer.mix]}
                                    onValueChange={(values: number[]) => {
                                        const next = values[0] ?? contextMenu.layer.mix;
                                        setLayerMix(contextMenu.layer.id, next);
                                    }}
                                />
                            </div>
                            <DawMenuSeparator />
                            <DawMenuButton
                                tone="danger"
                                leadingContent={<Trash2 className="size-2.5" />}
                                onClick={() => {
                                    removeLayer(contextMenu.layer.id);
                                    setContextMenu({ kind: 'none' });
                                }}
                            >
                                Remove Layer
                            </DawMenuButton>
                        </>
                    ) : null}
                    {contextMenu.kind === 'region' ? (
                        <>
                            <DawMenuMutedRow className="px-2">
                                Region: {contextMenu.region.startBeat.toFixed(1)}–
                                {contextMenu.region.endBeat.toFixed(1)}
                            </DawMenuMutedRow>
                            <DawMenuButton
                                onClick={() => {
                                    setInspector({ layerId: contextMenu.layer.id });
                                    setContextMenu({ kind: 'none' });
                                }}
                            >
                                Edit Layer Parameters…
                            </DawMenuButton>
                            <DawMenuSeparator />
                            <DawMenuButton
                                tone="danger"
                                leadingContent={<Trash2 className="size-2.5" />}
                                onClick={() => {
                                    removeRegion(contextMenu.layer.id, contextMenu.region.id);
                                    setContextMenu({ kind: 'none' });
                                }}
                            >
                                Remove Region
                            </DawMenuButton>
                        </>
                    ) : null}
                </DawContextMenuSurface>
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
    dragPreview: { regionId: string; startBeat: number; endBeat: number } | null;
    fadePreview: FadePreview | null;
    draggedRegionId: string | null;
    isTabStop: boolean;
    onRowFocus: () => void;
    onLaneClick: (e: ReactMouseEvent<HTMLDivElement>, layer: AdjustmentLayer) => void;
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
    onRegionDragStart: (
        e: ReactMouseEvent,
        layer: AdjustmentLayer,
        region: AdjustmentRegion,
        kind: 'move' | 'resizeStart' | 'resizeEnd'
    ) => void;
    onFadeDragStart: (
        e: ReactMouseEvent,
        layer: AdjustmentLayer,
        region: AdjustmentRegion,
        kind: 'fadeIn' | 'fadeOut'
    ) => void;
    onToggleEnabled: () => void;
    onRemoveLayer: () => void;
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
    isTabStop,
    onRowFocus,
    onLaneClick,
    onLayerContextMenu,
    onLayerRowKeyDown,
    onRegionContextMenu,
    onRegionDoubleClick,
    onRegionKeyDown,
    onRegionEdgeKeyDown,
    onRegionDragStart,
    onFadeDragStart,
    onToggleEnabled,
    onRemoveLayer,
    onOpenAffectedTracks,
    onLayerLongPress,
    onRegionLongPress,
}: AdjustmentLayerRowProps): ReactElement => {
    const regions = layer.regions.length > 0 ? layer.regions : DEFAULT_FULL_RANGE_REGION;
    const [focusedRegionId, setFocusedRegionId] = useState<string | null>(null);
    const longPress = useLongPress();

    const readRegionId = (target: Element): string | null =>
        target.closest('[data-region-id]')?.getAttribute('data-region-id') ?? null;

    const startLongPress = (event: ReactPointerEvent<HTMLDivElement>): void => {
        const { target, currentTarget: row } = event;
        if (!(target instanceof Element) || target.closest('[data-layer-controls]')) {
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

    // A focused band stays mounted wherever it sits: unmounting it would drop the focus.
    const rightBound = laneWidth > 0 ? laneWidth : Infinity;
    const bands = regions.map((region) => {
        let liveRegion = { startBeat: region.startBeat, endBeat: region.endBeat };
        if (region === EMPTY_RANGE_SENTINEL) {
            // No regions means the whole song, so the band runs to the lane's right end once that is measured.
            if (laneWidth > 0) {
                liveRegion.endBeat = (laneWidth + scrollX) / pixelsPerBeat;
            }
        } else if (dragPreview && dragPreview.regionId === region.id) {
            liveRegion = { startBeat: dragPreview.startBeat, endBeat: dragPreview.endBeat };
        }
        const left = liveRegion.startBeat * pixelsPerBeat - scrollX;
        const width = Math.max(4, (liveRegion.endBeat - liveRegion.startBeat) * pixelsPerBeat);
        const isInView = left + width > 0 && left < rightBound;
        return { region, liveRegion, left, width, isInView };
    });
    const [nameBand] = bands.filter((band) => band.isInView).sort((first, second) => first.left - second.left);

    let nameElement = (
        <span
            aria-hidden="true"
            className="pointer-events-none absolute left-0 top-0 max-w-full truncate px-1 text-[11px] leading-5 text-text-tertiary"
        >
            {layer.name}
        </span>
    );
    if (nameBand) {
        const visibleLeft = Math.max(0, nameBand.left);
        const visibleRight = Math.min(rightBound, nameBand.left + nameBand.width);
        nameElement = (
            <span
                aria-hidden="true"
                className={cn(
                    // Inset by the width of the widest grip at the region's end, on both sides.
                    'pointer-events-none absolute top-0 truncate px-2 text-[11px] font-medium leading-5',
                    SIGNAL_TEXT_CLASS
                )}
                style={{ ...signalColorStyle(layer.color), left: visibleLeft, width: visibleRight - visibleLeft }}
            >
                {layer.name}
            </span>
        );
    }

    return (
        <div
            role="row"
            tabIndex={isTabStop ? 0 : -1}
            aria-label={`${layer.name} adjustment layer`}
            aria-keyshortcuts="Enter ContextMenu Shift+F10"
            // Clip, not hidden, so that focusing a band out of view scrolls nothing. The focus ring is its own
            // layer, above the region bands.
            className="group/layer absolute left-0 right-0 overflow-clip outline-none after:pointer-events-none after:absolute after:inset-0 after:z-20 after:ring-inset after:ring-border-focus/70 focus-visible:after:ring-1"
            style={{ top: yOffset, height: ROW_HEIGHT }}
            onClick={(e) => onLaneClick(e, layer)}
            onPointerDown={startLongPress}
            onContextMenu={(e) => {
                // The platform's own long press got there first.
                longPress.settle();
                onLayerContextMenu(e, layer);
            }}
            onKeyDown={(e) => onLayerRowKeyDown(e, layer)}
            onFocus={(e) => {
                setFocusedRegionId(readRegionId(e.target));
                if (e.target === e.currentTarget) {
                    onRowFocus();
                }
            }}
            onBlur={(e) => {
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
            />
            {bands.map(({ region, liveRegion, left, width, isInView }) => {
                if (!isInView && region.id !== focusedRegionId) {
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
                                'pointer-events-none absolute top-px bottom-px rounded-sm',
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
                        onDragStart={(e, kind) => {
                            // A held finger or pen has opened the menu; it is no longer a drag.
                            if (!longPress.hasFired()) {
                                onRegionDragStart(e, layer, region, kind);
                            }
                        }}
                        onFadeDragStart={(e, kind) => {
                            if (!longPress.hasFired()) {
                                onFadeDragStart(e, layer, region, kind);
                            }
                        }}
                        onKeyDown={(e) => onRegionKeyDown(e, layer, region)}
                        onEdgeKeyDown={(e, edge) => onRegionEdgeKeyDown(e, region, edge)}
                    />
                );
            })}
            {nameElement}
        </div>
    );
};

// Sentinel used to render a full-range band for layers without explicit regions.
// Frozen because it is a shared singleton: any path that writes to a region's
// startBeat/endBeat would otherwise mutate this object for every layer.
// Exported for the freeze regression test.
export const EMPTY_RANGE_SENTINEL: AdjustmentRegion = Object.freeze({
    id: '__sentinel__',
    startBeat: 0,
    endBeat: 200,
    blend: 1,
    fadeInBeats: 0,
    fadeOutBeats: 0,
});
export const DEFAULT_FULL_RANGE_REGION: readonly AdjustmentRegion[] = Object.freeze([EMPTY_RANGE_SENTINEL]);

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
                                        className="accent-lit"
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
                    <Button variant="secondary" size="sm" type="button" onClick={onClose}>
                        Done
                    </Button>
                </Row>
            </DialogContent>
        </Dialog>
    );
};
