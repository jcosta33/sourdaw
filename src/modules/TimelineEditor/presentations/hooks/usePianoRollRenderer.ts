/**
 * Canvas drawing hook for the PianoRoll editor.
 *
 * ## Architecture — AnimationScheduler + cached grid canvas
 *
 * This hook previously called `draw()` inside a `useEffect`, which meant every
 * React re-render (triggered by `useStore` subscriptions on midiStore / trackStore)
 * forced a full canvas repaint through React's reconciler. That caused
 * frame-pacing issues: dragging notes → React re-renders → useEffect fires →
 * canvas redraws — all serialised through the JS event loop.
 *
 * The new design decouples rendering from React entirely:
 *
 * 1. **rAF loop** — runs independently at 60-120fps. Reads midiStore and
 *    trackStore directly via reference equality checks. Skips the repaint when
 *    nothing has changed.
 *
 * 2. **Grid cache canvas** — the static beat grid, ruler, and row backgrounds
 *    are drawn once to one hidden canvas per editor and bitblit-ted onto the
 *    main canvas every frame. The grid is only rebuilt when beat width, snap,
 *    scale, fold state, or canvas dimensions change — eliminating thousands of
 *    `moveTo`/`lineTo` path strokes per frame. The canvas is in the document so
 *    the ruler's text weighs like page text (see `createAttachedCanvas`), and
 *    is removed when the editor unmounts.
 *
 * 3. **Ref-based layout props** — all layout/config props are synchronously
 *    mirrored into refs each render so the rAF closure always reads the current
 *    value without needing to be re-created.
 *
 * 4. **Exposed `draw()`** — the synchronous draw function is still returned so
 *    interaction handlers can request an immediate repaint (e.g. on mousemove
 *    during drag) without waiting for the next rAF tick.
 *
 * ## The canvas covers the viewport, not the arrangement
 *
 * The backing store spans the visible viewport only — the scroll container's
 * `clientWidth` minus the sticky pitch rail — and every layer is drawn
 * translated by the container's `scrollLeft`, so canvas x `0` is the beat at
 * the left edge of the viewport rather than beat zero. The element itself is
 * `position: sticky` at the rail's right edge inside a wrapper that carries
 * the full content width (`PianoRoll.tsx`), so CSS layout owns the scroll
 * extent and the canvas never has to.
 *
 * This is what keeps every beat reachable at every zoom. A backing store sized
 * to the whole arrangement made the reachable beat count inversely
 * proportional to zoom by construction: a canvas dimension is finite, so
 * `beats * beatWidth * devicePixelRatio` had to fit inside it, and any budget
 * on that product could only choose which of the two to sacrifice. Nothing
 * here may reintroduce a dependency between the content extent and the
 * backing store — the two are different measurements of different things.
 *
 * Because the drawn window moves with the scroll offset, the scroll offset is
 * part of what decides a repaint (`scrollDirty`) *and* part of the grid cache
 * key. The cache covers a window wider than the viewport and is rebuilt only
 * when scrolling leaves that window, so scrolling costs a blit and the dynamic
 * layers rather than a full grid re-stroke per frame.
 */
import { useRef, useEffect, useLayoutEffect } from 'react';

import { useFontRevision } from '#/components/useFontRevision';
import { useThemeRevision } from '#/components/useThemeRevision';

import { type MidiNote } from '../../models/MidiNoteViewTypes';
import { type PianoRollLassoPath } from '../helpers/pianoRollConstants';
import {
    type PianoRollFrameState,
    type PianoRollRendererCacheRefs,
    type PianoRollRendererDeps,
    type PianoRollRendererMirrorRefs,
    type PianoRollRendererSentinels,
    invalidatePianoRollFrame,
    renderPianoRollFrame,
} from '../renderers/pianoRoll/frameRenderer';

type RendererDeps = PianoRollRendererDeps;

function usePianoRollRendererMirror(deps: RendererDeps, themeRevision: number): PianoRollRendererMirrorRefs {
    // ── Mirror all layout/config props into refs so the rAF loop always
    //    reads the current value without being re-created on every render. ──
    const notesRef = useRef(deps.notes);
    const openedClipNotesRef = useRef(deps.openedClipNotes);
    const beatWidthRef = useRef(deps.beatWidth);
    const rowHeightRef = useRef(deps.rowHeight);
    const gridSnapRef = useRef(deps.gridSnap);
    const scaleTypeRef = useRef(deps.scaleType);
    const scaleRootRef = useRef(deps.scaleRoot);
    const isFoldedRef = useRef(deps.isFolded);
    const selectedNoteIdsRef = useRef(deps.selectedNoteIds);
    const stepInputRef = useRef(deps.stepInput);
    const stepBeatRef = useRef(deps.stepBeat);
    const stepPitchRef = useRef(deps.stepPitch);
    const showGhostNotesRef = useRef(deps.showGhostNotes);
    const clipIdRef = useRef(deps.clipId);
    const trackIdRef = useRef(deps.trackId);
    const openedClipIdsRef = useRef(deps.openedClipIds ?? []);
    const themeRevisionRef = useRef(themeRevision);

    // Sync props into refs after every render so the rAF closure always sees
    // the latest values. useLayoutEffect runs synchronously before the browser
    // paints, ensuring refs are current before the next animation frame fires.
    useLayoutEffect(() => {
        notesRef.current = deps.notes;
        openedClipNotesRef.current = deps.openedClipNotes;
        beatWidthRef.current = deps.beatWidth;
        rowHeightRef.current = deps.rowHeight;
        gridSnapRef.current = deps.gridSnap;
        scaleTypeRef.current = deps.scaleType;
        scaleRootRef.current = deps.scaleRoot;
        isFoldedRef.current = deps.isFolded;
        selectedNoteIdsRef.current = deps.selectedNoteIds;
        stepInputRef.current = deps.stepInput;
        stepBeatRef.current = deps.stepBeat;
        stepPitchRef.current = deps.stepPitch;
        showGhostNotesRef.current = deps.showGhostNotes;
        clipIdRef.current = deps.clipId;
        trackIdRef.current = deps.trackId;
        openedClipIdsRef.current = deps.openedClipIds ?? [];
        themeRevisionRef.current = themeRevision;
    });

    return {
        notesRef,
        openedClipNotesRef,
        beatWidthRef,
        rowHeightRef,
        gridSnapRef,
        scaleTypeRef,
        scaleRootRef,
        isFoldedRef,
        selectedNoteIdsRef,
        stepInputRef,
        stepBeatRef,
        stepPitchRef,
        showGhostNotesRef,
        clipIdRef,
        trackIdRef,
        openedClipIdsRef,
        themeRevisionRef,
    };
}

type PianoRollRendererCache = {
    cache: PianoRollRendererCacheRefs;
    sentinels: PianoRollRendererSentinels;
};

function usePianoRollRendererCache(deps: RendererDeps, fontRevision: number): PianoRollRendererCache {
    const gridCacheRef = useRef<HTMLCanvasElement | null>(null);
    // String key of the layout params that were used to draw the cached grid.
    const gridCacheKeyRef = useRef('');
    // Left edge of the cached window, in whole device pixels of content space.
    // -1 means "no window cached yet", which no real offset can equal.
    const gridWindowStartRef = useRef(-1);
    const prevNotesRef = useRef<MidiNote[] | null>(null);
    const prevOpenedNotesRef = useRef<typeof deps.openedClipNotes>(undefined);
    const prevMidiStateRef = useRef<object | null>(null);
    const prevTracksRef = useRef<object | null>(null);
    const prevSelIdsRef = useRef<Set<string> | null>(null);
    const prevDragRef = useRef<unknown>(undefined);
    const prevDrawPreviewRef = useRef<unknown>(undefined);
    const prevRubberRef = useRef<unknown>(undefined);
    const prevLassoPathRef = useRef<PianoRollLassoPath | null>(null);
    const prevLassoLengthRef = useRef(0);
    const prevGhostRef = useRef<boolean | null>(null);
    const prevScrollRef = useRef<number | null>(null);

    // The grid canvas sits in the document, so it leaves with the editor. Not
    // part of the draw loop's effect, which also reruns when a font arrives.
    useEffect(() => {
        return () => {
            gridCacheRef.current?.remove();
            gridCacheRef.current = null;
            gridCacheKeyRef.current = '';
        };
    }, []);

    // The cached grid draws bar numbers, so a font that arrived since it was built must rebuild it.
    // Declared before the draw loop's effect, so the key is cleared by the time that one repaints.
    useEffect(() => {
        gridCacheKeyRef.current = '';
    }, [fontRevision]);

    return {
        cache: { gridCacheRef, gridCacheKeyRef, gridWindowStartRef },
        sentinels: {
            prevNotesRef,
            prevOpenedNotesRef,
            prevMidiStateRef,
            prevTracksRef,
            prevSelIdsRef,
            prevDragRef,
            prevDrawPreviewRef,
            prevRubberRef,
            prevLassoPathRef,
            prevLassoLengthRef,
            prevGhostRef,
            prevScrollRef,
        },
    };
}

export const usePianoRollRenderer = (deps: RendererDeps): (() => void) => {
    const themeRevision = useThemeRevision();
    const mirror = usePianoRollRendererMirror(deps, themeRevision);
    const fontRevision = useFontRevision();
    const { cache, sentinels } = usePianoRollRendererCache(deps, fontRevision);
    // ── Stable draw() ref — updated each rAF tick ───────────────────────
    const drawFnRef = useRef<() => void>(() => {});
    const frameState: PianoRollFrameState = { mirror, cache, sentinels };

    useEffect(() => {
        invalidatePianoRollFrame(frameState);

        let rafId = 0;

        const tick = (): void => {
            renderPianoRollFrame(frameState, deps);
            rafId = requestAnimationFrame(tick);
        };

        // Also wire up the exposed draw() for synchronous interaction repaints.
        // This bypasses the dirty check so interactions get immediate visual
        // feedback without waiting for the next tick.
        drawFnRef.current = (): void => {
            invalidatePianoRollFrame(frameState);
        };

        rafId = requestAnimationFrame(tick);
        return () => cancelAnimationFrame(rafId);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [fontRevision]); // Reruns only when a font arrives; all other deps are read via refs inside the loop.

    // eslint-disable-next-line react-hooks/refs -- returning stable draw() ref is intentional; value is set once in useEffect
    return drawFnRef.current;
};
