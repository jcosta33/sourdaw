import { type RefObject, useLayoutEffect, useState } from 'react';

import { useStore } from '#/infra/store/useStore';
import { type timeSignatureMapStore } from '#/modules/Transport/stores';
import { getTimelineRulerGrid } from '#/modules/Transport/useCases';
import { useFontRevision } from '#/utils/UI/useFontRevision';
import { useLongPress } from '#/utils/UI/useLongPress';

import { defaultMarkerStoreState, markerStore } from '../../stores/markerStore';
import { isStrongBarLine } from '../renderers/timelineGrid';

import { getRulerFlags, type NumberedBar } from './rulerFlagLayout';
import { createRulerTextMeasure } from './rulerText';
import { useMarkerFlagDrag } from './useMarkerFlagDrag';

/** How far past the last marker to read bar lines while the ruler is unmeasured. */
const UNMEASURED_REACH_PX = 200;

export type RulerMarkerMenuState =
    | { kind: 'add'; x: number; y: number; beat: number }
    | { kind: 'marker'; x: number; y: number; markerId: string; fromKeyboard: boolean };

type RulerMarkerFlagsInput = {
    surfaceRef: RefObject<HTMLDivElement | null>;
    pixelsPerBeat: number;
    scrollX: number;
    meter: {
        changes: NonNullable<typeof timeSignatureMapStore.value>['changes'];
        defaultNumerator: number;
        defaultDenominator: number;
    };
};

/** The bars the ruler numbers within a span, by the rule that rules the timeline grid. */
export function getNumberedBars(grid: ReturnType<typeof getTimelineRulerGrid>, pixelsPerBeat: number): NumberedBar[] {
    return grid
        .filter((piece) => isStrongBarLine(piece.bar - 1, piece.nominalBeats * pixelsPerBeat))
        .map(({ bar, startBeat }) => ({ bar, startBeat }));
}

/** The ruler's markers: where each flag stands, and which one is being dragged, named or asked about. */
export const useRulerMarkerFlags = ({ surfaceRef, pixelsPerBeat, scrollX, meter }: RulerMarkerFlagsInput) => {
    const { markers, sections } = useStore(markerStore, defaultMarkerStoreState);
    const fontRevision = useFontRevision();
    const [width, setWidth] = useState(0);
    const [activeId, setActiveId] = useState<string | null>(null);
    /** The marker being named, and whether a key asked, which is when the focus returns to its flag. */
    const [editing, setEditing] = useState<{ markerId: string; fromKeyboard: boolean } | null>(null);
    const editingId = editing?.markerId ?? null;
    const [menu, setMenu] = useState<RulerMarkerMenuState | null>(null);
    const drag = useMarkerFlagDrag(pixelsPerBeat);
    const longPress = useLongPress();

    const hasMarker = (markerId: string): boolean => markers.some((marker) => marker.id === markerId);

    // A marker that has gone takes its menu and its name field with it, so a redo reopens neither.
    if (menu?.kind === 'marker' && !hasMarker(menu.markerId)) {
        setMenu(null);
    }
    if (editingId !== null && !hasMarker(editingId)) {
        setEditing(null);
    }

    useLayoutEffect(() => {
        const surface = surfaceRef.current;
        if (!surface) {
            return undefined;
        }
        const measure = (): void => setWidth(surface.clientWidth);
        const observer = new ResizeObserver(measure);
        observer.observe(surface);
        measure();
        return () => observer.disconnect();
    }, [surfaceRef]);

    const shownMarkers = markers.map((marker) =>
        drag.preview?.markerId === marker.id ? { ...marker, beat: drag.preview.beat } : marker
    );
    const viewWidth = width > 0 ? width : Infinity;
    const lastPoleX = Math.max(0, ...shownMarkers.map((marker) => marker.beat)) * pixelsPerBeat - scrollX;
    const gridRight = width > 0 ? width : lastPoleX + UNMEASURED_REACH_PX;
    const numberedBars =
        markers.length === 0
            ? []
            : getNumberedBars(
                  getTimelineRulerGrid({
                      ...meter,
                      fromBeat: scrollX / pixelsPerBeat,
                      toBeat: (scrollX + gridRight) / pixelsPerBeat,
                  }),
                  pixelsPerBeat
              );
    const { flags, barNumbers, tabStopId } = getRulerFlags({
        markers: shownMarkers,
        sections,
        numberedBars,
        pixelsPerBeat,
        scrollX,
        viewWidth,
        activeId: editingId ?? activeId,
        measureText: createRulerTextMeasure(fontRevision),
    });

    return {
        markers,
        // The name being edited gives way to its field, on the canvas too.
        flags: flags.map((flag) => (flag.id === editingId ? { ...flag, nameSpan: null } : flag)),
        barNumbers,
        tabStopId,
        viewWidth,
        drag,
        longPress,
        setActiveId,
        editingId,
        isNamedFromKeyboard: editing?.fromKeyboard ?? false,
        startRename: (markerId: string, fromKeyboard: boolean) => setEditing({ markerId, fromKeyboard }),
        endRename: () => setEditing(null),
        menu,
        setMenu,
    };
};

export type RulerMarkerFlagsModel = ReturnType<typeof useRulerMarkerFlags>;
