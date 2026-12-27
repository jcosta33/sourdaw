import { type KeyboardEvent } from 'react';

import { getStretchModeInfo, STRETCH_MODES } from '#/modules/Arrangement/useCases';

import { WARP_ALGORITHMS, type WarpAlgorithm } from '../../stores/audioWarp';
import { type ElasticEditorTool } from '../../stores/elasticAudio';
import { getAlgorithmInfo } from '../../useCases/audioWarping/getAlgorithmInfo';
import { type WarpMarkerView } from '../renderers/elasticWaveformDrawing';

export type StretchMode = 'repitch' | 'phase-vocoder' | 'wsola';

// Stretch modes selectable today. Same treatment as the Algorithm selector
// below: only modes with a live executor are offered, so the toolbar never
// presents a choice the product cannot perform. `phase-vocoder` and `wsola`
// await the in-house streaming engine.
export const AVAILABLE_STRETCH_MODES: StretchMode[] = STRETCH_MODES.filter(
    (mode) => getStretchModeInfo(mode).available
);

// Warp algorithms selectable today. Only executors that actually run are offered
// (SPEC-time-stretch-engine AC-002 / AC-015). Repitch is the sole available mode;
// phase-vocoder and wsola stay hidden until the in-house engine lands, so the
// toolbar never presents a fake or third-party-branded choice.
export const AVAILABLE_ALGORITHMS: WarpAlgorithm[] = WARP_ALGORITHMS.filter(
    (algorithm) => getAlgorithmInfo(algorithm).available
);

export type WarpStateView = {
    enabled: boolean;
    markers: WarpMarkerView[];
    stretchMode: StretchMode;
    originalTempo: number | null;
};

export type DragState = {
    markerId: string;
    pointerId: number;
    altKey: boolean;
    ctrlKey: boolean;
    startOriginalBeat: number;
    startWarpedBeat: number;
};

export const TOOL_BUTTONS: Array<{ id: ElasticEditorTool; label: string }> = [
    { id: 'select', label: 'Select' },
    { id: 'add-marker', label: 'Add' },
    { id: 'remove-marker', label: 'Remove' },
    { id: 'lock-marker', label: 'Lock' },
];

export const EMPTY_WARP_STATE: WarpStateView = {
    enabled: false,
    markers: [],
    stretchMode: 'repitch',
    originalTempo: null,
};
export const DEFAULT_TEMPO_MAP_STATE = { changes: [] };

export function countMarkers(markers: ReadonlyArray<WarpMarkerView>): {
    transient: number;
    user: number;
    locked: number;
} {
    let transient = 0;
    let user = 0;
    let locked = 0;
    for (const marker of markers) {
        const origin = marker.origin ?? 'user';
        if (origin === 'transient-auto') {
            transient++;
        } else if (origin === 'user') {
            user++;
        }
        if (marker.locked) {
            locked++;
        }
    }
    return { transient, user, locked };
}

export function plural(count: number): string {
    return count === 1 ? '' : 's';
}

export function shouldIgnoreElasticKeyEvent(event: KeyboardEvent<HTMLDivElement>): boolean {
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) {
        return true;
    }
    const target = event.target;
    if (!(target instanceof Node) || !event.currentTarget.contains(target)) {
        return true;
    }
    return isElasticEditableTarget(target);
}

export function isElasticEditableTarget(target: Node): boolean {
    if (!(target instanceof Element)) {
        return false;
    }
    if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement
    ) {
        return true;
    }
    return (
        target instanceof HTMLElement &&
        (target.isContentEditable === true || target.getAttribute('contenteditable') === 'true')
    );
}

export function snapToGrid(beat: number, snap: number): number {
    if (snap <= 0) {
        return beat;
    }
    return Math.round(beat / snap) * snap;
}

export function resolveClipSourceTempo({
    originalTempo,
    markerCount,
    baseTempo,
    clipStartTempo,
}: {
    originalTempo: number | null;
    markerCount: number;
    baseTempo: number;
    clipStartTempo: number;
}): number {
    if (typeof originalTempo === 'number' && Number.isFinite(originalTempo) && originalTempo > 0) {
        return originalTempo;
    }
    if (markerCount > 0) {
        return baseTempo;
    }
    return clipStartTempo;
}
