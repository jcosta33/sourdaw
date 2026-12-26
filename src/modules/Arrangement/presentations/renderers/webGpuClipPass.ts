/** One clip as WebGPU quads and a name label, matching what `clipDrawing` paints on Canvas 2D. */

import { getCachedAudioBuffer } from '#/modules/AudioEngine/useCases';

import { type ClipRenderModel, type TimelineRenderModel } from '../../models/TimelineRenderModel';

import {
    clipBodySpan,
    clipColor,
    clipDisplayName,
    clipFade,
    clipInkVariant,
    type ClipState,
    generatingBodyAlpha,
    isClipSelected,
    NAME_VEIL_PAD_CSS_PX,
    NAME_VEIL_ROW_HEIGHT_CSS_PX,
    outlineInset,
    showsClipName,
} from './clipAppearance';
import { CLIP_LABEL_INSET_CSS_PX, WEBGPU_GENERATING_LABEL_FONT, WEBGPU_LABEL_FONT } from './clipLabel';
import {
    type ClipStacking,
    clipNameRoom,
    cutsLeftSide,
    cutsRightSide,
    drawnClipLeft,
    drawnClipRight,
    type TakeNameBox,
} from './timelineRows';
import { bodyBand, dashedOutline, drawBody, drawSelection, marchingOutline } from './webGpuClipBody';
import { drawGivableContent, MAX_WAVEFORM_BINS } from './webGpuClipContent';
import { addName, drawFades, drawLoopMarks, drawSideCuts } from './webGpuClipMarks';
import {
    type BoxEdges,
    type ClipPass,
    type ClipPassRow,
    type ContentPlan,
    type DrawnClip,
} from './webGpuClipPassTypes';

/** A finer waveform comes back only once it has room to spare, so scrolling does not flicker. */
const REFINE_SHARE = 0.85;

/** How many peak bins one waveform quad covers: a power of two, sticky in the coarse direction. */
export function chooseWaveformBinStep(previousStep: number, bins: number, quadBudget: number): number {
    let step = previousStep;
    while (bins / step > quadBudget) {
        step *= 2;
    }
    while (step > 1 && bins / (step / 2) <= quadBudget * REFINE_SHARE) {
        step /= 2;
    }
    return step;
}

/** Peak bins a clip asks for: about one per CSS px of loaded audio on screen. */
export function countVisibleWaveformBins(clip: ClipRenderModel, model: TimelineRenderModel, widthCss: number): number {
    if (clip.type !== 'audio' || !clip.audioBufferId || !getCachedAudioBuffer({ bufferId: clip.audioBufferId })) {
        return 0;
    }
    const left = Math.max(0, (clip.startBeat - model.viewportStartBeat) * model.pixelsPerBeat);
    const right = Math.min(widthCss, (clip.endBeat - model.viewportStartBeat) * model.pixelsPerBeat);
    return Math.max(0, Math.min(MAX_WAVEFORM_BINS, right - left));
}

const NO_TAKE_NAMES: readonly TakeNameBox[] = [];
const state: ClipState = { muted: false, selected: false, ghost: false };

/** Where the clip is drawn between, in device px. */
type DrawnSides = { left: number; right: number };

function layOutClip(
    pass: ClipPass,
    { clip, row, sides }: { clip: ClipRenderModel; row: ClipPassRow; sides: DrawnSides },
    stacking: ClipStacking | undefined
): DrawnClip {
    const { model, palette, dpr } = pass;
    const perBeat = model.pixelsPerBeat * dpr;
    const body = clipBodySpan(row.top, row.height, dpr, clip.isInlineEditing);
    const from = (clip.startBeat - model.viewportStartBeat) * perBeat;
    const to = (clip.endBeat - model.viewportStartBeat) * perBeat;
    const box = { left: sides.left, right: sides.right, top: body.top, bottom: body.top + body.height, from, to };
    const selected = isClipSelected(clip, model);
    const muted = clip.muted || row.muted;
    state.muted = muted;
    state.selected = selected;
    state.ghost = clip.isGhost ?? false;

    return {
        clip,
        box,
        ink: palette.clipInk(clipColor(clip, row.color), clipInkVariant(state)),
        trackTop: row.top,
        trackHeight: row.height,
        covers: stacking && stacking.covers.length > 0 ? stacking.covers : null,
        ground: palette[row.ground],
        cutLeft: cutsLeftSide(clip, stacking, box.right - box.left, dpr),
        cutRight: cutsRightSide(stacking, box.right - box.left, dpr),
        fade: clipFade(state),
        muted,
        selected,
        nameRoom: clipNameRoom(clip, stacking, pass.view, CLIP_LABEL_INSET_CSS_PX),
        // The inline editor's notes are what the musician works on, so nothing thins them.
        takeNames: clip.isInlineEditing ? NO_TAKE_NAMES : (row.takeNames ?? NO_TAKE_NAMES),
        veil: null,
    };
}

/** The box a dashed outline runs round, or null when the clip is too small to hold one. */
function outlineBox({ dpr }: ClipPass, { box, selected }: DrawnClip): BoxEdges | null {
    const inset = outlineInset(selected, (box.right - box.left) / dpr, (box.bottom - box.top) / dpr);
    if (inset === null) {
        return null;
    }
    const by = inset * dpr;
    return { left: box.left + by, right: box.right - by, top: box.top + by, bottom: box.bottom - by };
}

function drawGeneratingClip(pass: ClipPass, drawn: DrawnClip): void {
    const { batch, palette, now } = pass;
    const { ink, selected } = drawn;
    const pulse = generatingBodyAlpha(now);
    batch.gradient(ink.mark.rgba, ink.mark.rgba, pulse);
    bodyBand(pass, drawn, 0, pulse);
    drawSideCuts(pass, drawn);

    const marching = outlineBox(pass, drawn);
    if (marching) {
        batch.ink(ink.mark.rgba);
        marchingOutline(pass, marching);
    }
    if (selected) {
        drawSelection(pass, drawn.box, ink.ring.rgba);
    }
    // Never faded, on a muted clip either: a faded name cannot be read across the pulse.
    const fill = palette.clipName.css;
    addName(pass, drawn, { text: 'Generating...', font: WEBGPU_GENERATING_LABEL_FONT, fill });
}

/** A ghost or a linked clip carries a dashed outline. */
function drawKindOutline(pass: ClipPass, drawn: DrawnClip): void {
    const { batch, palette } = pass;
    const { clip } = drawn;
    if (!clip.isGhost && !clip.isLinkedInstance) {
        return;
    }
    const box = outlineBox(pass, drawn);
    if (!box) {
        return;
    }
    if (clip.isGhost) {
        batch.ink(palette.ghost.rgba);
        dashedOutline(pass, box, 4, 3);
    } else {
        batch.ink(palette.linked.rgba);
        dashedOutline(pass, box, 3, 2);
    }
}

function queueName(pass: ClipPass, drawn: DrawnClip): void {
    const { palette, dpr } = pass;
    const { clip, muted, trackHeight, fade } = drawn;
    if (!showsClipName(clip)) {
        return;
    }
    const fill = palette.clipNameInk(muted).css;
    const nameEnd = addName(pass, drawn, { text: clipDisplayName(clip), font: WEBGPU_LABEL_FONT, fill });
    if (nameEnd !== null && trackHeight < NAME_VEIL_ROW_HEIGHT_CSS_PX * dpr) {
        drawn.veil = { right: nameEnd + NAME_VEIL_PAD_CSS_PX * dpr, share: fade.underName };
    }
}

function drawPlayingClip(pass: ClipPass, drawn: DrawnClip, content: ContentPlan): void {
    const { clip, selected } = drawn;
    drawBody(pass, drawn);
    // Queued before the content, which thins behind the name in a short row. Labels are drawn later.
    queueName(pass, drawn);

    drawGivableContent(pass, drawn, content);
    if (clip.loopEnabled) {
        drawLoopMarks(pass, drawn);
    }
    if (clip.type === 'audio') {
        drawFades(pass, drawn);
    }
    drawSideCuts(pass, drawn);
    drawKindOutline(pass, drawn);
    if (selected) {
        drawSelection(pass, drawn.box, drawn.ink.ring.rgba);
    }
}

export function createWebGpuClipPass(pass: ClipPass) {
    function drawClip(clip: ClipRenderModel, row: ClipPassRow, content: ContentPlan, stacking?: ClipStacking): void {
        const { view, width } = pass;
        const left = drawnClipLeft(clip.startBeat, view);
        const right = drawnClipRight(clip, view, stacking?.endCovered ?? false);
        if (right < 0 || left > width) {
            return;
        }
        const drawn = layOutClip(pass, { clip, row, sides: { left, right } }, stacking);
        if (clip.generating) {
            drawGeneratingClip(pass, drawn);
            return;
        }
        drawPlayingClip(pass, drawn, content);
    }

    return { drawClip };
}
