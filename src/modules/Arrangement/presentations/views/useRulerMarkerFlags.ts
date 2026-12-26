import { type RefObject, useState } from 'react';

import { useLongPress } from '#/components/daw/useLongPress';
import { useFontRevision } from '#/components/useFontRevision';
import { useStore } from '#/infra/store/useStore';
import { type timeSignatureMapStore } from '#/modules/Transport/stores';
import { getTimelineRulerGrid } from '#/modules/Transport/useCases';

import { type Marker } from '../../models/Marker';
import { defaultMarkerStoreState, markerStore } from '../../stores/markerStore';
import { isStrongBarLine } from '../renderers/timelineGrid';

import { getRulerFlags, type NumberedBar } from './rulerFlagLayout';
import { createRulerTextMeasure } from './rulerText';
import { useMarkerFlagDrag } from './useMarkerFlagDrag';
import { useMeasuredWidth } from './useMeasuredWidth';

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

type BarReachInput = {
    markers: readonly Marker[];
    meter: RulerMarkerFlagsInput['meter'];
    pixelsPerBeat: number;
    scrollX: number;
    /** 0 while the ruler is unmeasured. */
    width: number;
};

/** The numbered bars the flags are laid out against; none while there is no flag. */
function getNumberedBarsInReach({ markers, meter, pixelsPerBeat, scrollX, width }: BarReachInput): NumberedBar[] {
    if (markers.length === 0) {
        return [];
    }
    const lastPoleX = Math.max(0, ...markers.map((marker) => marker.beat)) * pixelsPerBeat - scrollX;
    const gridRight = width > 0 ? width : lastPoleX + UNMEASURED_REACH_PX;
    const grid = getTimelineRulerGrid({
        ...meter,
        fromBeat: scrollX / pixelsPerBeat,
        toBeat: (scrollX + gridRight) / pixelsPerBeat,
    });

    return getNumberedBars(grid, pixelsPerBeat);
}

/** The ruler's markers: where each flag stands, and which one is being dragged, named or asked about. */
export const useRulerMarkerFlags = ({ surfaceRef, pixelsPerBeat, scrollX, meter }: RulerMarkerFlagsInput) => {
    const { markers, sections } = useStore(markerStore, defaultMarkerStoreState);
    const fontRevision = useFontRevision();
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

    const width = useMeasuredWidth(surfaceRef);

    const shownMarkers = markers.map((marker) =>
        drag.preview?.markerId === marker.id ? { ...marker, beat: drag.preview.beat } : marker
    );
    const viewWidth = width > 0 ? width : Infinity;
    const numberedBars = getNumberedBarsInReach({ markers: shownMarkers, meter, pixelsPerBeat, scrollX, width });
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
