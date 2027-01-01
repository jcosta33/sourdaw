import {
    type KeyboardEvent as ReactKeyboardEvent,
    type ReactElement,
    type MouseEvent as ReactMouseEvent,
    type RefObject,
    useLayoutEffect,
    useRef,
    useState,
} from 'react';

import { type LongPressPoint } from '#/components/daw/useLongPress';
import { useStore } from '#/infra/store/useStore';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { captureGestureBeat } from '#/modules/Transport/stores';
import { keepFocusOnPress, releaseHeaderFocus } from '#/utils/UI/keepFocusOnPress';

import {
    adjustmentLayerStore,
    type AdjustmentLayer,
    type AdjustmentLayerState,
    type AdjustmentRegion,
} from '../../stores/adjustmentLayer';
import { trackStore, defaultTrackState } from '../../stores/trackStore';

import { type RegionDragPreview } from './adjustmentLayerBands';
import { fadeDragPreviewStep, regionDragPreviewStep } from './adjustmentLayerDragPreview';
import {
    handleLayerRowKeyDown,
    handleRegionEdgeKeyDown,
    handleRegionKeyDown,
    type RegionEdge,
} from './adjustmentLayerKeyboard';
import { AdjustmentLayerMenu, type LayerMenuActions } from './AdjustmentLayerMenu';
import { AdjustmentLayerParamEditor } from './AdjustmentLayerParamEditor';
import { AdjustmentLayerRow } from './AdjustmentLayerRow';
import { getAdjustmentLayerStripHeight, ROW_HEIGHT } from './adjustmentLayerStripMetrics';
import { type FadePreview } from './AdjustmentRegionBand';
import { AffectedTracksPicker } from './AffectedTracksPicker';
import { TimelineChromeSurface } from './TimelineChromeSurface';
import { type AdjustmentLayerFocus } from './useAdjustmentLayerFocus';
import { useLayerContextMenu } from './useLayerContextMenu';
import { useWindowDrag } from './useWindowDrag';

type AdjustmentLayerRowsProps = {
    pixelsPerBeat: number;
    scrollX: number;
    focus: AdjustmentLayerFocus;
    menuRef: RefObject<HTMLDivElement | null>;
};

type InspectorState = { layerId: string } | null;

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

function useAdjustmentLayerRowsState(menuRef: RefObject<HTMLDivElement | null>) {
    const state = useStore(adjustmentLayerStore, defaultState);
    const trackState = useStore(trackStore, defaultTrackState);
    const layers = state.layers;

    const layerMenu = useLayerContextMenu({ layers, menuRef });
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

    return {
        layers,
        trackState,
        layerMenu,
        inspector,
        setInspector,
        tracksPicker,
        setTracksPicker,
        dragPreview,
        setDragPreview,
        fadePreview,
        setFadePreview,
        draggedRegionId,
        setDraggedRegionId,
        focusedLayerId,
        setFocusedLayerId,
        windowDrag,
        stripRef,
        stripWidth,
        endDragPreview,
    };
}

function createAdjustmentLayerDispatchers(focus: AdjustmentLayerFocus) {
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

    const moveRegion = (regionId: string, startBeat: number, endBeat: number) => {
        void executeUserAppAction({ type: 'moveAdjustmentRegion', payload: { regionId, startBeat, endBeat } });
    };

    const setRegionFades = (regionId: string, fadeInBeats: number, fadeOutBeats: number) => {
        void executeUserAppAction({ type: 'setLayerFades', payload: { regionId, fadeInBeats, fadeOutBeats } });
    };

    return {
        toggleLayer,
        setLayerMix,
        setLayerParameter,
        setAffectedTracks,
        addRegionAtBeat,
        moveRegion,
        setRegionFades,
        removeLayer,
        removeRegion,
    };
}

type AdjustmentLayerPointerInput = {
    pixelsPerBeat: number;
    scrollX: number;
    layerMenu: ReturnType<typeof useLayerContextMenu>;
    windowDrag: ReturnType<typeof useWindowDrag>;
    setInspector: (inspector: InspectorState) => void;
};

function createAdjustmentLayerPointerActions(input: AdjustmentLayerPointerInput) {
    const { pixelsPerBeat, scrollX, layerMenu, windowDrag, setInspector } = input;

    const readBeatAt = (row: HTMLElement, clientX: number): number =>
        (clientX - row.getBoundingClientRect().left + scrollX) / pixelsPerBeat;

    const openLayerMenuAtPointer = (layer: AdjustmentLayer, row: HTMLElement, point: LongPressPoint) => {
        layerMenu.openLayerMenu({
            x: point.clientX,
            y: point.clientY,
            layerId: layer.id,
            addRegion: { at: 'pointer', beat: readBeatAt(row, point.clientX) },
            opener: null,
        });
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
        layerMenu.openRegionMenu({
            x: point.clientX,
            y: point.clientY,
            layerId: layer.id,
            regionId: region.id,
            opener: null,
        });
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

    return {
        readBeatAt,
        openLayerMenuAtPointer,
        handleLayerContextMenu,
        openRegionMenu,
        handleRegionContextMenu,
        handleRegionDoubleClick,
    };
}

type AdjustmentLayerKeyboardInput = {
    layerMenu: ReturnType<typeof useLayerContextMenu>;
    setInspector: (inspector: InspectorState) => void;
    setTracksPicker: (picker: { layerId: string } | null) => void;
    addRegionAtBeat: (layerId: string, beat: number) => void;
    moveRegion: (regionId: string, startBeat: number, endBeat: number) => void;
    removeLayer: (layerId: string, byKey: boolean) => void;
    removeRegion: (layerId: string, regionId: string, byKey: boolean) => void;
    toggleLayer: (layerId: string) => void;
    setLayerMix: (layerId: string, mix: number) => void;
};

function createAdjustmentLayerKeyboardActions(input: AdjustmentLayerKeyboardInput) {
    const { layerMenu, setInspector, setTracksPicker, addRegionAtBeat, moveRegion, removeLayer, removeRegion } = input;
    const { toggleLayer, setLayerMix } = input;

    // ── Keyboard ──────────────────────────────────────────────────────
    const onLayerRowKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>, layer: AdjustmentLayer) =>
        handleLayerRowKeyDown(event, {
            openMenu: (position) => {
                const opener = event.target instanceof HTMLElement ? event.target : null;
                layerMenu.openLayerMenu({
                    ...position,
                    layerId: layer.id,
                    addRegion: { at: 'playhead' },
                    opener,
                });
            },
            // The key press is the gesture: its beat is stamped by the gesture clock.
            addRegionAtPlayhead: () => addRegionAtBeat(layer.id, captureGestureBeat()),
        });

    const onRegionKeyDown = (
        event: ReactKeyboardEvent<HTMLButtonElement>,
        layer: AdjustmentLayer,
        region: AdjustmentRegion
    ) =>
        handleRegionKeyDown(event, region, {
            openMenu: (position) =>
                layerMenu.openRegionMenu({
                    ...position,
                    layerId: layer.id,
                    regionId: region.id,
                    opener: event.currentTarget,
                }),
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
        if (byKey) {
            layerMenu.opener?.focus();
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

    return { onLayerRowKeyDown, onRegionKeyDown, onRegionEdgeKeyDown, menuActions };
}

type AdjustmentLayerDragInput = {
    pixelsPerBeat: number;
    windowDrag: ReturnType<typeof useWindowDrag>;
    setDragPreview: (preview: RegionDragPreview | null) => void;
    setFadePreview: (preview: FadePreview | null) => void;
    setDraggedRegionId: (regionId: string | null) => void;
    endDragPreview: () => void;
    moveRegion: (regionId: string, startBeat: number, endBeat: number) => void;
    setRegionFades: (regionId: string, fadeInBeats: number, fadeOutBeats: number) => void;
};

function createAdjustmentLayerRegionDrag(input: AdjustmentLayerDragInput) {
    const { pixelsPerBeat, windowDrag, setDragPreview, setDraggedRegionId, endDragPreview, moveRegion } = input;
    return (e: ReactMouseEvent, region: AdjustmentRegion, kind: 'move' | 'resizeStart' | 'resizeEnd') => {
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
            lastPreview = regionDragPreviewStep({
                deltaPx,
                kind,
                origStart,
                origEnd,
                pixelsPerBeat,
                regionId: region.id,
            });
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
}

function createAdjustmentLayerFadeDrag(input: AdjustmentLayerDragInput) {
    const { pixelsPerBeat, windowDrag, setFadePreview, setDraggedRegionId, endDragPreview, setRegionFades } = input;
    return (e: ReactMouseEvent, region: AdjustmentRegion, kind: 'fadeIn' | 'fadeOut') => {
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
            lastFade = fadeDragPreviewStep({
                deltaPx,
                kind,
                origFadeIn,
                origFadeOut,
                regionWidthBeats,
                pixelsPerBeat,
                regionId: region.id,
            });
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
}

function createAdjustmentLayerDragHandlers(input: AdjustmentLayerDragInput) {
    return {
        startRegionDrag: createAdjustmentLayerRegionDrag(input),
        startFadeDrag: createAdjustmentLayerFadeDrag(input),
    };
}

function useAdjustmentLayerRowsUi(input: AdjustmentLayerRowsProps) {
    const state = useAdjustmentLayerRowsState(input.menuRef);
    const { stripRef, windowDrag, ...uiState } = state;
    const dispatchers = createAdjustmentLayerDispatchers(input.focus);
    const pointer = createAdjustmentLayerPointerActions({
        pixelsPerBeat: input.pixelsPerBeat,
        scrollX: input.scrollX,
        layerMenu: state.layerMenu,
        windowDrag,
        setInspector: state.setInspector,
    });
    const keyboard = createAdjustmentLayerKeyboardActions({
        layerMenu: state.layerMenu,
        setInspector: state.setInspector,
        setTracksPicker: state.setTracksPicker,
        addRegionAtBeat: dispatchers.addRegionAtBeat,
        moveRegion: dispatchers.moveRegion,
        removeLayer: dispatchers.removeLayer,
        removeRegion: dispatchers.removeRegion,
        toggleLayer: dispatchers.toggleLayer,
        setLayerMix: dispatchers.setLayerMix,
    });
    const drag = createAdjustmentLayerDragHandlers({
        pixelsPerBeat: input.pixelsPerBeat,
        windowDrag,
        setDragPreview: state.setDragPreview,
        setFadePreview: state.setFadePreview,
        setDraggedRegionId: state.setDraggedRegionId,
        endDragPreview: state.endDragPreview,
        moveRegion: dispatchers.moveRegion,
        setRegionFades: dispatchers.setRegionFades,
    });
    const { layers, inspector, focusedLayerId } = state;
    const inspectorLayer = inspector ? (layers.find((layer) => layer.id === inspector.layerId) ?? null) : null;
    const tabStopLayerId = layers.some((layer) => layer.id === focusedLayerId) ? focusedLayerId : layers[0]?.id;
    return [
        { ...uiState, ...dispatchers, ...pointer, ...keyboard, ...drag, inspectorLayer, tabStopLayerId },
        stripRef,
    ] as const;
}

type AdjustmentLayerRowsUi = ReturnType<typeof useAdjustmentLayerRowsUi>[0];

type AdjustmentLayerGridProps = {
    ui: AdjustmentLayerRowsUi;
    pixelsPerBeat: number;
    scrollX: number;
    focus: AdjustmentLayerFocus;
};

function AdjustmentLayerGrid({ ui, pixelsPerBeat, scrollX, focus }: AdjustmentLayerGridProps): ReactElement {
    return (
        <div role="grid" aria-label="Adjustment layer lanes">
            {ui.layers.map((layer, idx) => {
                const yOffset = idx * ROW_HEIGHT;
                return (
                    <AdjustmentLayerRow
                        key={layer.id}
                        layer={layer}
                        yOffset={yOffset}
                        pixelsPerBeat={pixelsPerBeat}
                        scrollX={scrollX}
                        laneWidth={ui.stripWidth}
                        dragPreview={ui.dragPreview}
                        fadePreview={ui.fadePreview}
                        draggedRegionId={ui.draggedRegionId}
                        focus={focus}
                        isTabStop={layer.id === ui.tabStopLayerId}
                        onRowFocus={() => ui.setFocusedLayerId(layer.id)}
                        onAddRegionAtBeat={ui.addRegionAtBeat}
                        readBeatAt={ui.readBeatAt}
                        onLayerContextMenu={ui.handleLayerContextMenu}
                        onLayerLongPress={ui.openLayerMenuAtPointer}
                        onRegionLongPress={ui.openRegionMenu}
                        onLayerRowKeyDown={ui.onLayerRowKeyDown}
                        onRegionContextMenu={ui.handleRegionContextMenu}
                        onRegionDoubleClick={ui.handleRegionDoubleClick}
                        onRegionKeyDown={ui.onRegionKeyDown}
                        onRegionEdgeKeyDown={ui.onRegionEdgeKeyDown}
                        onSetRegionFades={ui.setRegionFades}
                        onRegionDragStart={ui.startRegionDrag}
                        onFadeDragStart={ui.startFadeDrag}
                        onToggleEnabled={() => ui.toggleLayer(layer.id)}
                        onRemoveLayer={(byKey) => ui.removeLayer(layer.id, byKey)}
                        onOpenAffectedTracks={() => ui.setTracksPicker({ layerId: layer.id })}
                    />
                );
            })}
        </div>
    );
}

export const AdjustmentLayerRows = ({
    pixelsPerBeat,
    scrollX,
    focus,
    menuRef,
}: AdjustmentLayerRowsProps): ReactElement => {
    const [ui, stripRef] = useAdjustmentLayerRowsUi({ pixelsPerBeat, scrollX, focus, menuRef });
    const { inspectorLayer, tracksPicker } = ui;

    return (
        <TimelineChromeSurface
            ref={stripRef}
            tone="slot"
            // Clip, not hidden: focusing a band out of view must not scroll the strip.
            className="select-none overflow-clip"
            style={{ height: getAdjustmentLayerStripHeight(ui.layers.length) }}
            role="region"
            aria-label="Adjustment layers"
            data-onboarding="layer-strip"
        >
            {/* Static wrapper: the rows stay positioned against the strip surface. */}
            <AdjustmentLayerGrid ui={ui} pixelsPerBeat={pixelsPerBeat} scrollX={scrollX} focus={focus} />

            {ui.layerMenu.openMenu ? (
                <AdjustmentLayerMenu
                    menu={ui.layerMenu.openMenu}
                    menuRef={menuRef}
                    actions={ui.menuActions}
                    onClose={ui.layerMenu.closeMenu}
                />
            ) : null}

            {inspectorLayer ? (
                <AdjustmentLayerParamEditor
                    layer={inspectorLayer}
                    onClose={() => ui.setInspector(null)}
                    onSetParameter={(paramName, value) => ui.setLayerParameter(inspectorLayer.id, paramName, value)}
                    onSetMix={(mix) => ui.setLayerMix(inspectorLayer.id, mix)}
                />
            ) : null}

            {tracksPicker ? (
                <AffectedTracksPicker
                    layer={ui.layers.find((l) => l.id === tracksPicker.layerId) ?? null}
                    tracks={ui.trackState.tracks.map((t) => ({ id: t.id, name: t.name }))}
                    onClose={() => ui.setTracksPicker(null)}
                    onChange={(trackIds) => ui.setAffectedTracks(tracksPicker.layerId, trackIds)}
                />
            ) : null}
        </TimelineChromeSurface>
    );
};
