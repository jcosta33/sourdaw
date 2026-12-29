import { type RegionDragPreview } from './adjustmentLayerBands';
import { MIN_REGION_BEATS } from './adjustmentLayerKeyboard';
import { type FadePreview } from './AdjustmentRegionBand';

type RegionDragStepInput = {
    deltaPx: number;
    kind: 'move' | 'resizeStart' | 'resizeEnd';
    origStart: number;
    origEnd: number;
    pixelsPerBeat: number;
    regionId: string;
};

export function regionDragPreviewStep(input: RegionDragStepInput): RegionDragPreview {
    const { deltaPx, kind, origStart, origEnd, pixelsPerBeat, regionId } = input;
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
    return { regionId, startBeat: nextStart, endBeat: nextEnd };
}

type FadeDragStepInput = {
    deltaPx: number;
    kind: 'fadeIn' | 'fadeOut';
    origFadeIn: number;
    origFadeOut: number;
    regionWidthBeats: number;
    pixelsPerBeat: number;
    regionId: string;
};

export function fadeDragPreviewStep(input: FadeDragStepInput): FadePreview {
    const { deltaPx, kind, origFadeIn, origFadeOut, regionWidthBeats, pixelsPerBeat, regionId } = input;
    const deltaBeats = deltaPx / pixelsPerBeat;
    let nextFadeIn = origFadeIn;
    let nextFadeOut = origFadeOut;
    if (kind === 'fadeIn') {
        nextFadeIn = Math.max(0, Math.min(regionWidthBeats - origFadeOut, origFadeIn + deltaBeats));
    } else {
        nextFadeOut = Math.max(0, Math.min(regionWidthBeats - origFadeIn, origFadeOut - deltaBeats));
    }
    return { regionId, fadeInBeats: nextFadeIn, fadeOutBeats: nextFadeOut };
}
