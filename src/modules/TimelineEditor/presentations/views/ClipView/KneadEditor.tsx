import { type ReactElement, useRef, useEffect, useLayoutEffect, useState, type PointerEvent } from 'react';

import { Mic } from 'lucide-react';

import { DawCompactCheckbox } from '#/components/daw/DawCompactCheckbox';
import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Slider } from '#/components/ui/slider';
import { logger } from '#/infra/logger/appLogger';
import { useStore } from '#/infra/store/useStore';
import { executeAddDeviceAction } from '#/modules/Arrangement/useCases';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { kneadStore } from '#/modules/Knead/stores';
import { analyzeClipPitch, hostsKnead, updateClipKneadState } from '#/modules/Knead/useCases';
import { projectStore } from '#/modules/Project/stores';
import { setProjectKeyRoot, setProjectScaleName } from '#/modules/Project/useCases';
import {
    defaultTransportState,
    playheadPositionRef,
    readTempoAtBeat,
    tempoMapStore,
    transportStore,
} from '#/modules/Transport/stores';
import { secondsBetweenBeats } from '#/modules/Transport/useCases';
import { resolveAudioSourceOffsetSeconds } from '#/utils/audioSourceTime';
import { getScaleLabel, quantizeCentsToScale, SCALE_NAMES, KEY_NAMES } from '#/utils/Music/MusicalScale';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { type Track } from '../../../models/TrackViewTypes';
import { useTracks } from '../../hooks/useTracks';

type KneadHotspot = 'BODY' | 'TOP' | 'BOTTOM' | 'LEFT' | 'RIGHT' | 'CENTER_UPPER' | 'CENTER_LOWER';

type KneadDragState = {
    x: number;
    y: number;
    blobId: string;
    hotspot: KneadHotspot;
    startCents: number;
    startTime: number;
    endTime: number;
};

const defaultTempoMapState = { changes: [] };

const sourceSecondsToX = (sourceSeconds: number, windowStartSeconds: number, pixelsPerSecond: number): number =>
    (sourceSeconds - windowStartSeconds) * pixelsPerSecond;

type SourceWindow = {
    startSeconds: number;
    endSeconds: number;
};

const MAX_CANVAS_DIMENSION = 32_767;
const MAX_CANVAS_AREA = 268_435_456;

const getLogicalCanvasWidth = (windowDurationSeconds: number, zoom: number): number =>
    Math.max(1, Math.floor(windowDurationSeconds * 300 * zoom));

const getBackingCanvasWidth = (logicalWidth: number, height: number): number =>
    Math.max(1, Math.min(logicalWidth, MAX_CANVAS_DIMENSION, Math.floor(MAX_CANVAS_AREA / Math.max(1, height))));

type KneadHandleVisibility = {
    left: boolean;
    right: boolean;
    pitch: boolean;
};

const getBlobHandleVisibility = (
    blob: { startTime: number; endTime: number },
    window: SourceWindow
): KneadHandleVisibility => {
    const centerSeconds = (blob.startTime + blob.endTime) / 2;
    return {
        left: blob.startTime >= window.startSeconds,
        right: blob.endTime <= window.endSeconds,
        pitch: centerSeconds >= window.startSeconds && centerSeconds <= window.endSeconds,
    };
};

const getVisibleBlobSpan = (
    blob: { startTime: number; endTime: number },
    window: SourceWindow,
    pixelsPerSecond: number
): { x: number; width: number } | null => {
    const visibleStart = Math.max(blob.startTime, window.startSeconds);
    const visibleEnd = Math.min(blob.endTime, window.endSeconds);
    if (visibleEnd <= visibleStart) {
        return null;
    }
    return {
        x: sourceSecondsToX(visibleStart, window.startSeconds, pixelsPerSecond),
        width: (visibleEnd - visibleStart) * pixelsPerSecond,
    };
};

type ClipWindow = {
    clipStartBeat: number;
    windowStartSeconds: number;
    windowDurationSeconds: number;
    windowEndSeconds: number;
};

const resolveClipWindow = (
    track: Track | undefined,
    clipId: string,
    tempoChanges: Parameters<typeof secondsBetweenBeats>[0],
    transportTempo: number
): ClipWindow => {
    const clip = track?.clips.find((candidate) => candidate.id === clipId);
    if (!clip) {
        return { clipStartBeat: 0, windowStartSeconds: 0, windowDurationSeconds: 0, windowEndSeconds: 0 };
    }
    const clipStartBeat = clip.startBeat ?? 0;
    const clipEndBeat = clip.endBeat ?? clipStartBeat;
    const tempoAtClipStart = readTempoAtBeat({
        beat: clipStartBeat,
        clock: { tempo: transportTempo, changes: tempoChanges },
    });
    const windowStartSeconds = resolveAudioSourceOffsetSeconds(clip, tempoAtClipStart);
    const windowDurationSeconds = Math.max(
        0,
        secondsBetweenBeats(tempoChanges, clipStartBeat, clipEndBeat, transportTempo)
    );
    return {
        clipStartBeat,
        windowStartSeconds,
        windowDurationSeconds,
        windowEndSeconds: windowStartSeconds + windowDurationSeconds,
    };
};

export const KneadEditor = ({ trackId, clipId }: { trackId: string; clipId: string }): ReactElement => {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const containerRef = useRef<HTMLDivElement>(null);
    const { tracks } = useTracks();
    const [zoom, setZoom] = useState(1.0);
    const [isDragging, setIsDragging] = useState(false);
    const [hoveredBlobId, setHoveredBlobId] = useState<string | null>(null);

    const dragStart = useRef<KneadDragState | null>(null);

    const track = tracks.find((time) => time.id === trackId);
    const hasKnead = hostsKnead(track?.devices ?? []);

    const kneadStoreState = useStore(kneadStore, {
        activeClipId: null,
        clips: {},
        contours: {},
        isAnalyzing: false,
        analysisProgress: 0,
    });
    const transportState = useStore(transportStore, defaultTransportState);
    const tempoMapState = useStore(tempoMapStore, defaultTempoMapState);
    const { keyRoot, scaleName } = useStore(projectStore);
    const kneadState = kneadStoreState.clips[clipId];
    const contour = kneadStoreState.contours[clipId];
    // Stored blob times are source time. The editable window is the source
    // entry offset at the clip-start tempo and the clip's span integrated over
    // the tempo map; every Knead x coordinate is mapped relative to it.
    const tempoChanges = tempoMapState.changes;
    const { clipStartBeat, windowStartSeconds, windowDurationSeconds, windowEndSeconds } = resolveClipWindow(
        track,
        clipId,
        tempoChanges,
        transportState.tempo
    );
    const visibleSourceWindow: SourceWindow = {
        startSeconds: windowStartSeconds,
        endSeconds: windowEndSeconds,
    };

    const handleCorrectPitch = () => {
        if (!clipId) {
            return;
        }
        updateClipKneadState(clipId, (state) => ({
            ...state,
            blobs: state.blobs.map((blob) => ({
                ...blob,
                pitchCenterCents: quantizeCentsToScale(blob.pitchCenterCents, keyRoot, scaleName),
            })),
        }));
        notifyUser('Pitch corrected to scale.', 'success');
    };

    // Knead is a non-destructive edit until it is baked. `commitPitchEdit` renders
    // the blob pitch offsets into a new audio file and repoints the clip at it,
    // which is the only path in the product that makes a pitch edit permanent —
    // so the control for it belongs to the pitch mode that owns the edit, the way
    // Flex Pitch, VariAudio and Live all keep pitch editing an exclusive mode.
    //
    // Gated on the contour rather than on the blobs: the commit drops the whole
    // analysis — contour and blobs together — so the control returns only after a
    // fresh analysis of the rendered audio, which rebases every blob's original
    // pitch onto it. That is what stops a second commit baking the same shift twice.
    //
    // `hasKnead` belongs in the gate, not just in the enclosing panel: the disabled
    // state is an absolute overlay that does not trap focus, so without it the
    // button stayed keyboard-reachable (Tab, Enter) and fired a destructive render
    // from a screen that reads "Pitch Correction Disabled".
    const canCommitPitchEdit = hasKnead && (contour?.points.length ?? 0) > 0 && (kneadState?.blobs.length ?? 0) > 0;

    const handleCommitPitchEdit = () => {
        if (!contour || !kneadState || !canCommitPitchEdit) {
            return;
        }
        // Each blob carries the pitch the analysis found and the pitch the user
        // dragged it to; their difference is the shift to render over that span.
        //
        // `originalPitchCenterCents` is optional in the persisted blob shape, so it
        // rehydrates as undefined for anything written before the field existed. A
        // bare subtraction would yield NaN, `JSON.stringify` would emit null, and
        // the Rust side's `from_str(...).unwrap_or_default()` fails the WHOLE array
        // on one bad element — so a single legacy blob would silently discard every
        // other blob's edit, render a zero shift, repoint the clip and close the
        // gate. Same fallback the Knead worklet applies: no original, no shift.
        const segments = kneadState.blobs
            .map((blob) => {
                const originalCents = blob.originalPitchCenterCents;
                const baseCents = Number.isFinite(originalCents) ? originalCents : blob.pitchCenterCents;
                return {
                    start_time_ms: blob.startTime * 1000,
                    end_time_ms: blob.endTime * 1000,
                    shift_semitones: (blob.pitchCenterCents - baseCents) / 100,
                };
            })
            .filter(
                (segment) =>
                    Number.isFinite(segment.start_time_ms) &&
                    Number.isFinite(segment.end_time_ms) &&
                    Number.isFinite(segment.shift_semitones)
            );
        if (segments.length === 0) {
            return;
        }
        // Dispatch through the action layer so the commit gets a real undo entry
        // (`handleCommitPitchEdit` describes `restoreClipFileId` as its inverse).
        // The handler notifies the user on render failure and rethrows, so swallow
        // the rejection here rather than leaving it unhandled.
        //
        // The retune speed and formant-preserve selection ride the payload
        // (#2058): the render replaces the clip's audio and the commit clears
        // the analysis, so a live setting the request omits is dropped for
        // good rather than surviving as a live correction.
        void executeUserAppAction({
            type: 'commitPitchEdit',
            payload: {
                clipId,
                segments,
                contour,
                retuneSpeedMs: kneadState.retuneSpeedMs,
                formantPreserve: kneadState.formantPreserve,
            },
        }).catch(() => {});
    };

    const handleKeyChange = (root: number) => {
        setProjectKeyRoot(root);
    };

    const handleScaleChange = (name: string) => {
        setProjectScaleName(name);
    };

    // Refs for the animation loop, to avoid dependency-triggered re-runs of the
    // loop itself. Only values the draw actually reads belong here: the loop's
    // dirty check derives its repaint decision from exactly this set, so a field
    // nobody draws with would be a misleading repaint trigger. (`isDragging` is
    // deliberately absent — the draw reads `dragStart.current`, not the flag.)
    const stateRef = useRef({
        kneadState,
        zoom,
        transportState,
        contour,
        hoveredBlobId,
        tempoChanges,
        clipStartBeat,
        windowStartSeconds,
        windowDurationSeconds,
    });

    useEffect(() => {
        stateRef.current = {
            kneadState,
            zoom,
            transportState,
            contour,
            hoveredBlobId,
            tempoChanges,
            clipStartBeat,
            windowStartSeconds,
            windowDurationSeconds,
        };
    }, [
        kneadState,
        zoom,
        transportState,
        contour,
        hoveredBlobId,
        tempoChanges,
        clipStartBeat,
        windowStartSeconds,
        windowDurationSeconds,
    ]);

    // Trigger real DSP pitch-analysis pipeline (WASM pitch detection).
    // Gate on the absence of a contour, not on `blobs.length === 0`: a clip that
    // analyses successfully but yields no qualifying voiced run (percussion,
    // near-silence, a very short clip) legitimately produces zero blobs. Once a
    // contour exists, analysis has run; re-triggering on empty blobs would loop
    // forever because `kneadState` is in this effect's deps.
    //
    // This effect is the product's only caller of `analyzeClipPitch`, which makes
    // the pairing load-bearing: anything that invalidates a clip's analysis has to
    // drop the blobs and the contour together (`clearClipPitchAnalysis`). Dropping
    // only the contour would leave blobs standing, hold this gate shut forever, and
    // — because blobs are CRDT-persisted — make pitch editing one-shot per clip,
    // across reloads and for every collaborator, with nothing on screen to say why.
    useEffect(() => {
        const needsAnalysis = (!kneadState || kneadState.blobs.length === 0) && !contour;
        if (hasKnead && needsAnalysis) {
            analyzeClipPitch(clipId)
                .then((outcome) => {
                    // Surface the "buffer unresolved" path so users get feedback
                    // instead of staring at an empty editor that looks like a stub.
                    if (outcome.status === 'no-buffer') {
                        notifyUser(
                            'Pitch analysis skipped: this clip has no audio buffer. Record or import audio into the track first.',
                            'info'
                        );
                    }
                    return null;
                })
                .catch((error: unknown) => {
                    logger.error(error instanceof Error ? error : new Error(String(error)));
                    notifyUser('Pitch analysis failed. See logs for details.', 'error');
                    return null;
                });
        }
    }, [hasKnead, kneadState, contour, clipId]);

    const pixelsPerSecond = 300 * zoom;
    const rowHeight = 24;

    const getHotspot = (
        x: number,
        y: number,
        bx: number,
        by: number,
        bw: number,
        bh: number,
        handles: KneadHandleVisibility
    ): KneadHotspot => {
        const padding = 8;
        if (handles.left && x < bx + padding) {
            return 'LEFT';
        }
        if (handles.right && x > bx + bw - padding) {
            return 'RIGHT';
        }
        if (handles.pitch && y < by - bh / 2 + padding) {
            return 'TOP';
        }
        if (handles.pitch && y > by + bh / 2 - padding) {
            return 'BOTTOM';
        }
        if (y < by) {
            return 'CENTER_UPPER';
        }
        return 'CENTER_LOWER';
    };

    // Render loop for the Canvas-based Blob Editor
    useEffect(() => {
        if (!hasKnead) {
            return undefined;
        }
        const canvas = canvasRef.current;
        if (!canvas) {
            return undefined;
        }
        const ctx = canvas.getContext('2d');
        if (!ctx) {
            return undefined;
        }

        const style = getComputedStyle(document.documentElement);
        const bgCol = `hsl(${style.getPropertyValue('--color-surface-sunken') || '0, 0%, 8%'})`;
        const accentCol = `hsl(${style.getPropertyValue('--color-accent-orange') || '24, 100%, 50%'})`;

        let animationFrameId: number;

        // Dirty check (audit M-246). This loop used to repaint the background,
        // every grid lane, the whole pitch contour and every blob on every
        // animation frame, unconditionally — including while the editor sat
        // idle with the transport stopped, where each of those ~60 repaints a
        // second produced a pixel-identical canvas.
        //
        // The draw below is a pure function of the inputs listed here, so when
        // none of them changed since the last painted frame there is nothing
        // new to show and the frame is skipped. Anything the draw starts
        // reading must be added to this signature, or it will not reach the
        // screen. One deliberate exclusion, stale by the same amount as before
        // this change:
        //  - `bgCol` / `accentCol` are resolved once per effect run, and this
        //    effect only re-runs when `hasKnead` flips, so a live theme swap
        //    already failed to reach the canvas (pre-existing).
        // Transport's ~100 Hz `playheadPositionRef` channel is read while the
        // transport plays, so its resolved beat is part of the signature below.
        // The window and tempo-map legs are here because the draw maps source
        // time and beat time through them.
        type PaintedSignature = {
            kneadState: (typeof stateRef.current)['kneadState'];
            contour: (typeof stateRef.current)['contour'];
            zoom: number;
            draggedBlobId: string | null;
            hoveredBlobId: string | null;
            width: number;
            backingWidth: number;
            height: number;
            isPlaying: boolean;
            playheadBeat: number;
            tempo: number;
            tempoChanges: (typeof stateRef.current)['tempoChanges'];
            clipStartBeat: number;
            windowStartSeconds: number;
            windowDurationSeconds: number;
        };
        let lastPainted: PaintedSignature | null = null;

        // A 2D context can lose its backing store (GPU reset, memory pressure).
        // The UA restores it with a cleared bitmap and fires `contextrestored`,
        // leaving the redraw to the page. None of the signature legs move when
        // that happens, so the dirty check would sit on a still-matching memo
        // and leave the editor blank until some unrelated input changed.
        // Dropping the memo makes the next frame a full repaint.
        //
        // The unconditional loop this replaced self-healed within one frame, so
        // unlike the resize case this is an exposure the dirty check introduces
        // and therefore has to answer for.
        const handleContextRestored = () => {
            lastPainted = null;
        };
        canvas.addEventListener('contextrestored', handleContextRestored);

        const render = () => {
            const {
                kneadState: currentKnead,
                zoom: currentZoom,
                transportState: currentTransport,
                contour: currentContour,
                hoveredBlobId: currentHovered,
                tempoChanges: currentTempoChanges,
                clipStartBeat: currentClipStartBeat,
                windowStartSeconds: currentWindowStartSeconds,
                windowDurationSeconds: currentWindowDurationSeconds,
            } = stateRef.current;
            const currentPPS = 300 * currentZoom;
            const currentWindow: SourceWindow = {
                startSeconds: currentWindowStartSeconds,
                endSeconds: currentWindowStartSeconds + currentWindowDurationSeconds,
            };
            const playheadBeat = currentTransport.isPlaying
                ? playheadPositionRef.current
                : currentTransport.playheadPosition;

            const width = getLogicalCanvasWidth(currentWindowDurationSeconds, currentZoom);
            const backingWidth = canvas.width;
            const height = canvas.height;
            // Read live from the ref rather than from the `isDragging` flag:
            // this is the value the blob draw actually branches on, and it is
            // set synchronously on pointer-down, one React commit earlier than
            // the flag would reach `stateRef`.
            const draggedBlobId = dragStart.current?.blobId ?? null;

            const unchangedSinceLastPaint =
                lastPainted !== null &&
                lastPainted.kneadState === currentKnead &&
                lastPainted.contour === currentContour &&
                lastPainted.zoom === currentZoom &&
                lastPainted.draggedBlobId === draggedBlobId &&
                lastPainted.hoveredBlobId === currentHovered &&
                lastPainted.width === width &&
                lastPainted.backingWidth === backingWidth &&
                lastPainted.height === height &&
                lastPainted.isPlaying === currentTransport.isPlaying &&
                lastPainted.playheadBeat === playheadBeat &&
                lastPainted.tempo === currentTransport.tempo &&
                lastPainted.tempoChanges === currentTempoChanges &&
                lastPainted.clipStartBeat === currentClipStartBeat &&
                lastPainted.windowStartSeconds === currentWindowStartSeconds &&
                lastPainted.windowDurationSeconds === currentWindowDurationSeconds;
            if (unchangedSinceLastPaint) {
                animationFrameId = requestAnimationFrame(render);
                return;
            }
            lastPainted = {
                kneadState: currentKnead,
                contour: currentContour,
                zoom: currentZoom,
                draggedBlobId,
                hoveredBlobId: currentHovered,
                width,
                backingWidth,
                height,
                isPlaying: currentTransport.isPlaying,
                playheadBeat,
                tempo: currentTransport.tempo,
                tempoChanges: currentTempoChanges,
                clipStartBeat: currentClipStartBeat,
                windowStartSeconds: currentWindowStartSeconds,
                windowDurationSeconds: currentWindowDurationSeconds,
            };

            // Draw in the logical CSS-pixel window, scaled into the capped
            // backing store. Pointer events arrive in these same logical pixels.
            ctx.setTransform(backingWidth / width, 0, 0, 1, 0, 0);

            // Clear background
            ctx.fillStyle = bgCol;
            ctx.fillRect(0, 0, width, height);

            // Draw Piano Roll horizontal grid lanes
            ctx.strokeStyle = 'rgba(255, 255, 255, 0.05)';
            ctx.lineWidth = 1;
            for (let y = 0; y < height; y += rowHeight) {
                ctx.beginPath();
                ctx.moveTo(0, y);
                ctx.lineTo(width, y);
                ctx.stroke();
            }

            // Draw Raw Pitch Contour (faint background)
            if (currentContour && currentContour.points.length > 0) {
                const avgCents =
                    (currentKnead?.blobs?.reduce((alpha, b) => alpha + (b.pitchCenterCents || 6000), 0) ?? 6000) /
                        (currentKnead?.blobs?.length || 1) || 6000;

                ctx.strokeStyle = 'rgba(255, 255, 255, 0.15)';
                ctx.lineWidth = 1;
                ctx.beginPath();
                let first = true;
                for (const pt of currentContour.points) {
                    const sourceSeconds = pt.time_ms / 1000;
                    if (
                        !pt.voiced ||
                        pt.confidence < 0.3 ||
                        sourceSeconds < currentWindow.startSeconds ||
                        sourceSeconds > currentWindow.endSeconds
                    ) {
                        first = true;
                        continue;
                    }
                    const px = sourceSecondsToX(sourceSeconds, currentWindow.startSeconds, currentPPS);
                    const midiNote = 69 + 12 * Math.log2(pt.frequency_hz / 440);
                    const cents = midiNote * 100;
                    const py = height / 2 - ((cents - avgCents) / 100) * rowHeight;

                    if (first) {
                        ctx.moveTo(px, py);
                        first = false;
                    } else {
                        ctx.lineTo(px, py);
                    }
                }
                ctx.stroke();
            }

            // Draw Knead Blobs
            if (currentKnead && currentKnead.blobs.length > 0) {
                const avgCents =
                    currentKnead.blobs.reduce((alpha, b) => alpha + (b.pitchCenterCents || 6000), 0) /
                    currentKnead.blobs.length;

                for (const blob of currentKnead.blobs) {
                    if (!blob.pitchCenterCents) {
                        continue;
                    }

                    // Stored blob times are source time; the editor draws only
                    // the part of that source that this clip actually exposes.
                    const visibleSpan = getVisibleBlobSpan(blob, currentWindow, currentPPS);
                    if (!visibleSpan) {
                        continue;
                    }
                    const blobX = sourceSecondsToX(blob.startTime, currentWindow.startSeconds, currentPPS);
                    const blobWidth = (blob.endTime - blob.startTime) * currentPPS;
                    const x = visibleSpan.x;
                    const w = visibleSpan.width;

                    // Map cents to Y
                    const y = height / 2 - ((blob.pitchCenterCents - avgCents) / 100) * rowHeight;
                    // Read hover through stateRef: this closure only re-runs when
                    // `hasKnead` flips, so reading the `hoveredBlobId` state
                    // variable directly froze it at its mount value (always
                    // null) and the hover highlight and edit handles never
                    // appeared at all.
                    const isHovered = currentHovered === blob.id;
                    const isDragged = draggedBlobId === blob.id;

                    // Draw outer blob shape
                    ctx.fillStyle = isDragged || isHovered ? '#ffffff' : accentCol;
                    ctx.globalAlpha = blob.voicedConfidence > 0.5 ? 0.8 : 0.3;
                    ctx.beginPath();
                    ctx.roundRect(x, y - rowHeight / 2 + 2, w, rowHeight - 4, 6);
                    ctx.fill();

                    // Draw internal pitch curve
                    if (blob.pitchCurveCents.length > 0) {
                        ctx.strokeStyle = isDragged || isHovered ? accentCol : '#ffffff';
                        ctx.lineWidth = 1.5;
                        ctx.globalAlpha = 1.0;
                        ctx.beginPath();
                        // The curve spans the whole stored blob, so its x positions
                        // stay anchored to source time when the fill is clipped.
                        const step = blobWidth / blob.pitchCurveCents.length;
                        for (let index = 0; index < blob.pitchCurveCents.length; index++) {
                            const px = blobX + index * step;
                            const py = y - ((blob.pitchCurveCents[index] || 0) / 100) * rowHeight;
                            if (index === 0) {
                                ctx.moveTo(px, py);
                            } else {
                                ctx.lineTo(px, py);
                            }
                        }
                        ctx.stroke();
                    }

                    // Draw Handles if hovered or dragged
                    if (isHovered || isDragged) {
                        ctx.globalAlpha = 1.0;
                        ctx.strokeStyle = '#ffffff';
                        ctx.lineWidth = 1;

                        const handles = getBlobHandleVisibility(blob, currentWindow);

                        // Top/Bottom pitch drift handles
                        if (handles.pitch) {
                            const centerX = blobX + blobWidth / 2;
                            ctx.beginPath();
                            ctx.arc(centerX, y - rowHeight / 2 + 2, 3, 0, Math.PI * 2);
                            ctx.stroke();
                            ctx.beginPath();
                            ctx.arc(centerX, y + rowHeight / 2 - 2, 3, 0, Math.PI * 2);
                            ctx.stroke();
                        }

                        // Left/Right timing handles exist only for edges inside
                        // the visible window, so a hidden edge cannot be grabbed.
                        if (handles.left) {
                            ctx.beginPath();
                            ctx.moveTo(blobX + 2, y - 4);
                            ctx.lineTo(blobX + 2, y + 4);
                            ctx.stroke();
                        }
                        if (handles.right) {
                            ctx.beginPath();
                            ctx.moveTo(blobX + blobWidth - 2, y - 4);
                            ctx.lineTo(blobX + blobWidth - 2, y + 4);
                            ctx.stroke();
                        }
                    }
                }
            } else {
                ctx.fillStyle = 'rgba(255,255,255,0.4)';
                ctx.font = '12px var(--font-sans)';
                ctx.textAlign = 'center';
                ctx.fillText('No pitch data analyzed.', width / 2, height / 2);
            }

            // Draw Playhead
            if (currentTransport.isPlaying || playheadBeat > 0) {
                const playheadSeconds = secondsBetweenBeats(
                    currentTempoChanges,
                    currentClipStartBeat,
                    playheadBeat,
                    currentTransport.tempo
                );
                if (playheadSeconds >= 0 && playheadSeconds <= currentWindowDurationSeconds) {
                    const px = playheadSeconds * currentPPS;
                    ctx.strokeStyle = '#ffffff';
                    ctx.lineWidth = 2;
                    ctx.beginPath();
                    ctx.moveTo(px, 0);
                    ctx.lineTo(px, height);
                    ctx.stroke();
                }
            }

            animationFrameId = requestAnimationFrame(render);
        };

        render();

        return () => {
            cancelAnimationFrame(animationFrameId);
            canvas.removeEventListener('contextrestored', handleContextRestored);
        };
    }, [hasKnead]); // Only re-run if hasKnead changes. Internal changes handled by refs.

    useLayoutEffect(() => {
        const resizeCanvas = () => {
            const canvas = canvasRef.current;
            if (!canvas) {
                return;
            }
            const parent = canvas.parentElement;
            if (!parent) {
                return;
            }
            // The editable surface spans this clip's visible source window at
            // the current zoom in CSS pixels, so the whole window scrolls into
            // reach instead of stopping at a viewport-sized floor. The backing
            // store stays below Chromium's canvas dimension and area limits;
            // the paint transform maps logical pixels into it.
            //
            // Floor the logical width once before comparing: the zoom multiply
            // makes it fractional (the slider steps in 0.1), and an un-floored
            // comparison would never settle — every resize event would
            // re-assign and reset the bitmap. `clientHeight` is already
            // integral per CSSOM View, so the height needs no such treatment.
            const logicalWidth = getLogicalCanvasWidth(windowDurationSeconds, zoom);
            const nextHeight = parent.clientHeight;
            const nextWidth = getBackingCanvasWidth(logicalWidth, nextHeight);
            const nextStyleWidth = `${logicalWidth}px`;
            const nextStyleHeight = `${nextHeight}px`;

            // Assign only on a real change. The HTML spec resets the canvas
            // bitmap whenever width/height are "set, removed, changed, or
            // redundantly set to the value they already have" — so assigning
            // unconditionally on every `resize` event would blank the canvas
            // without moving anything the render loop's dirty check compares,
            // and the editor would stay blank until some unrelated input
            // happened to change. A `resize` that leaves the window width and
            // the height alone must leave the bitmap alone too.
            //
            // The CSS box stays the logical window, not the capped backing
            // store: a replaced canvas otherwise takes its intrinsic aspect
            // ratio from the backing dimensions and stretches its used height.
            if (canvas.style.width !== nextStyleWidth) {
                canvas.style.width = nextStyleWidth;
            }
            if (canvas.style.height !== nextStyleHeight) {
                canvas.style.height = nextStyleHeight;
            }
            if (canvas.width !== nextWidth) {
                canvas.width = nextWidth;
            }
            if (canvas.height !== nextHeight) {
                canvas.height = nextHeight;
            }
        };
        resizeCanvas();
        window.addEventListener('resize', resizeCanvas);
        return () => window.removeEventListener('resize', resizeCanvas);
    }, [zoom, windowDurationSeconds]);

    const handlePointerDown = (event: PointerEvent<HTMLCanvasElement>) => {
        if (!kneadState) {
            return;
        }
        const rect = canvasRef.current!.getBoundingClientRect();
        const x = event.clientX - rect.left;
        const y = event.clientY - rect.top;

        const avgCents =
            kneadState.blobs.reduce((alpha, b) => alpha + (b.pitchCenterCents || 6000), 0) /
            (kneadState.blobs.length || 1);

        const hit = kneadState.blobs.find((blob) => {
            const span = getVisibleBlobSpan(blob, visibleSourceWindow, pixelsPerSecond);
            if (!span) {
                return false;
            }
            const by = canvasRef.current!.height / 2 - ((blob.pitchCenterCents - avgCents) / 100) * rowHeight;
            return x >= span.x && x <= span.x + span.width && y >= by - rowHeight / 2 && y <= by + rowHeight / 2;
        });

        if (hit) {
            const bx = sourceSecondsToX(hit.startTime, windowStartSeconds, pixelsPerSecond);
            const bw = (hit.endTime - hit.startTime) * pixelsPerSecond;
            const by = canvasRef.current!.height / 2 - ((hit.pitchCenterCents - avgCents) / 100) * rowHeight;
            const hotspot = getHotspot(x, y, bx, by, bw, rowHeight, getBlobHandleVisibility(hit, visibleSourceWindow));

            dragStart.current = {
                x,
                y,
                blobId: hit.id,
                hotspot,
                startCents: hit.pitchCenterCents,
                startTime: hit.startTime,
                endTime: hit.endTime,
            };
            setIsDragging(true);
            canvasRef.current!.setPointerCapture(event.pointerId);
        }
    };

    const applyBlobDrag = (drag: KneadDragState, x: number, y: number): void => {
        const dx = x - drag.x;
        const dy = y - drag.y;

        if (drag.hotspot === 'CENTER_UPPER' || drag.hotspot === 'CENTER_LOWER') {
            const centsOffset = Math.round((-dy / rowHeight) * 100);
            // Upper center is quantized to semitones, lower center is free drag
            const finalOffset = drag.hotspot === 'CENTER_UPPER' ? Math.round(centsOffset / 100) * 100 : centsOffset;

            if (finalOffset !== 0) {
                updateClipKneadState(clipId, (state) => ({
                    ...state,
                    blobs: state.blobs.map((b) =>
                        b.id === drag.blobId ? { ...b, pitchCenterCents: drag.startCents + finalOffset } : b
                    ),
                }));
            }
        } else if (drag.hotspot === 'LEFT') {
            const timeOffset = dx / pixelsPerSecond;
            updateClipKneadState(clipId, (state) => ({
                ...state,
                blobs: state.blobs.map((b) =>
                    b.id === drag.blobId
                        ? { ...b, startTime: Math.min(b.endTime - 0.05, drag.startTime + timeOffset) }
                        : b
                ),
            }));
        } else if (drag.hotspot === 'RIGHT') {
            const timeOffset = dx / pixelsPerSecond;
            updateClipKneadState(clipId, (state) => ({
                ...state,
                blobs: state.blobs.map((b) =>
                    b.id === drag.blobId
                        ? { ...b, endTime: Math.max(b.startTime + 0.05, drag.endTime + timeOffset) }
                        : b
                ),
            }));
        }
    };

    const handlePointerMove = (event: PointerEvent<HTMLCanvasElement>) => {
        const rect = canvasRef.current!.getBoundingClientRect();
        const x = event.clientX - rect.left;
        const y = event.clientY - rect.top;

        if (!isDragging) {
            // Hover detection
            const avgCents =
                (kneadState?.blobs?.reduce((alpha, b) => alpha + (b.pitchCenterCents || 6000), 0) ?? 6000) /
                (kneadState?.blobs?.length || 1);

            const hit = kneadState?.blobs.find((blob) => {
                const span = getVisibleBlobSpan(blob, visibleSourceWindow, pixelsPerSecond);
                if (!span) {
                    return false;
                }
                const by = canvasRef.current!.height / 2 - ((blob.pitchCenterCents - avgCents) / 100) * rowHeight;
                return x >= span.x && x <= span.x + span.width && y >= by - rowHeight / 2 && y <= by + rowHeight / 2;
            });

            if (hit) {
                setHoveredBlobId(hit.id);
                const bx = sourceSecondsToX(hit.startTime, windowStartSeconds, pixelsPerSecond);
                const bw = (hit.endTime - hit.startTime) * pixelsPerSecond;
                const by = canvasRef.current!.height / 2 - ((hit.pitchCenterCents - avgCents) / 100) * rowHeight;
                const hotspot = getHotspot(
                    x,
                    y,
                    bx,
                    by,
                    bw,
                    rowHeight,
                    getBlobHandleVisibility(hit, visibleSourceWindow)
                );

                // Cursor feedback
                if (hotspot === 'LEFT' || hotspot === 'RIGHT') {
                    canvasRef.current!.style.cursor = 'ew-resize';
                } else if (hotspot === 'TOP' || hotspot === 'BOTTOM') {
                    canvasRef.current!.style.cursor = 'ns-resize';
                } else if (hotspot === 'CENTER_UPPER') {
                    canvasRef.current!.style.cursor = 'pointer';
                } else {
                    canvasRef.current!.style.cursor = 'move';
                }
            } else {
                setHoveredBlobId(null);
                canvasRef.current!.style.cursor = 'crosshair';
            }
            return;
        }

        const drag = dragStart.current;
        if (!drag || !kneadState) {
            return;
        }

        applyBlobDrag(drag, x, y);
    };

    const handlePointerUp = () => {
        dragStart.current = null;
        setIsDragging(false);
    };
    const renderEditorOverlay = (): ReactElement | null => {
        if (!hasKnead) {
            return (
                <Stack
                    align="center"
                    justify="center"
                    className="absolute inset-0 z-30 bg-surface-base/80 backdrop-blur-sm"
                >
                    <Mic className="size-8 text-muted-foreground/50 mb-3" />
                    <p className="text-sm font-medium mb-1">Pitch Correction Disabled</p>
                    <p className="text-xs text-muted-foreground mb-4 max-w-xs text-center">
                        Enable Knead on this track to analyze and edit the pitch of this audio clip in real-time.
                    </p>
                    <Button
                        onClick={() => {
                            void executeAddDeviceAction(trackId, 'knead');
                        }}
                        variant="default"
                        size="sm"
                    >
                        Enable Pitch Editor
                    </Button>
                </Stack>
            );
        }
        if (!kneadState || kneadState.blobs.length === 0) {
            // A contour means analysis already ran. If it produced no blobs the
            // clip simply has no qualifying voiced pitch — show a terminal
            // message, not the perpetual "analysing" spinner (which would imply
            // a run that never ends; the analysis effect no longer re-fires once
            // a contour exists).
            if (contour) {
                return (
                    <Stack
                        align="center"
                        justify="center"
                        className="absolute inset-0 z-30 bg-surface-base/80 backdrop-blur-sm animate-in fade-in duration-300"
                    >
                        <p className="text-xs text-muted-foreground font-medium">No pitch detected in this clip.</p>
                    </Stack>
                );
            }
            return (
                <Stack
                    align="center"
                    justify="center"
                    className="absolute inset-0 z-30 bg-surface-base/80 backdrop-blur-sm animate-in fade-in duration-300"
                >
                    <Stack align="center" gap={2} className="mb-4">
                        <div className="size-8 rounded-full border-2 border-primary/20 border-t-primary animate-spin" />
                        <p className="text-xs text-muted-foreground font-medium">Analyzing pitch tracking data...</p>
                        {/* The analyser reports progress through `onProgress`; an
                            indeterminate spinner throws that away and leaves a long
                            take indistinguishable from a hang. */}
                        <Row gap={2}>
                            <div className="w-24 h-1.5 bg-surface-sunken rounded overflow-hidden">
                                <div
                                    className="h-full bg-primary transition-all duration-100"
                                    style={{ width: `${Math.max(5, kneadStoreState.analysisProgress * 100)}%` }}
                                />
                            </div>
                            <span className="text-[10px] font-mono text-muted-foreground tabular-nums">
                                {Math.round(kneadStoreState.analysisProgress * 100)}%
                            </span>
                        </Row>
                    </Stack>
                </Stack>
            );
        }
        return null;
    };

    return (
        <Stack grow className="w-full relative bg-surface-sunken overflow-hidden" ref={containerRef}>
            <Row
                gap={6}
                className="absolute top-0 left-0 right-0 h-10 bg-surface-base/90 backdrop-blur-md border-b px-4 z-20 shadow-sm"
            >
                {hasKnead && kneadState && kneadState.blobs.length > 0 ? (
                    <>
                        <Row gap={2}>
                            <span className="text-[10px] uppercase font-bold text-muted-foreground w-12 text-right">
                                Retune
                            </span>
                            <Slider
                                className="w-24"
                                value={[kneadState.retuneSpeedMs ?? 25]}
                                min={0}
                                max={200}
                                onValueChange={([val]) =>
                                    updateClipKneadState(clipId, (state) => ({ ...state, retuneSpeedMs: val ?? 25 }))
                                }
                            />
                        </Row>

                        <div className="h-4 w-[1px] bg-border mx-1" />

                        <Row gap={3}>
                            <p className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground">
                                Scale
                            </p>
                            <Row gap={1}>
                                <DawCompactSelect
                                    size="sm"
                                    tone="overlay"
                                    value={keyRoot}
                                    onChange={(event) => handleKeyChange(parseInt(event.target.value))}
                                    aria-label="Root note"
                                >
                                    {KEY_NAMES.map((name, index) => (
                                        <option
                                            key={name}
                                            value={index}
                                            className="bg-surface-elevated text-foreground"
                                        >
                                            {name}
                                        </option>
                                    ))}
                                </DawCompactSelect>
                                <DawCompactSelect
                                    size="sm"
                                    tone="overlay"
                                    value={scaleName}
                                    onChange={(event) => handleScaleChange(event.target.value)}
                                    aria-label="Scale"
                                >
                                    {SCALE_NAMES.map((name) => (
                                        <option key={name} value={name} className="bg-surface-elevated text-foreground">
                                            {getScaleLabel(name)}
                                        </option>
                                    ))}
                                </DawCompactSelect>
                            </Row>
                            <Button
                                variant="ghost"
                                size="xs"
                                className="h-7 px-2 text-[11px] font-semibold hover:bg-accent-primary/10 hover:text-accent-primary ml-2"
                                onClick={handleCorrectPitch}
                            >
                                Correct All
                            </Button>
                        </Row>
                        <Row gap={2}>
                            <span className="text-[10px] uppercase font-bold text-muted-foreground w-12 text-right">
                                Human
                            </span>
                            <Slider
                                className="w-24"
                                value={[kneadState.humanizePercent ?? 40]}
                                min={0}
                                max={100}
                                step={1}
                                onValueChange={([val]) =>
                                    updateClipKneadState(clipId, (state) => ({ ...state, humanizePercent: val ?? 40 }))
                                }
                            />
                        </Row>
                        <Row gap={2} className="px-3 border-l border-border">
                            <DawCompactCheckbox
                                checked={kneadState.formantPreserve ?? true}
                                onChange={(event) =>
                                    updateClipKneadState(clipId, (state) => ({
                                        ...state,
                                        formantPreserve: event.target.checked,
                                    }))
                                }
                                className="cursor-pointer"
                                id="formant-toggle"
                            />
                            <label
                                htmlFor="formant-toggle"
                                className="text-[10px] uppercase font-bold text-muted-foreground cursor-pointer"
                            >
                                Formants
                            </label>
                        </Row>
                    </>
                ) : null}
                <Row gap={2} className="ml-auto">
                    {canCommitPitchEdit ? (
                        <Button
                            variant="secondary"
                            size="xs"
                            className="h-7 px-2 text-[11px] font-semibold"
                            onClick={handleCommitPitchEdit}
                        >
                            Bounce & Commit
                        </Button>
                    ) : null}
                    <span className="text-[10px] uppercase font-bold text-muted-foreground">Zoom</span>
                    <Slider
                        className="w-24"
                        value={[zoom * 100]}
                        min={50}
                        max={400}
                        step={10}
                        onValueChange={([val]) => setZoom((val ?? 100) / 100)}
                    />
                </Row>
            </Row>
            <div className="flex-1 w-full relative overflow-auto pt-10">
                <canvas
                    ref={canvasRef}
                    className="absolute top-0 left-0 cursor-crosshair"
                    onPointerDown={handlePointerDown}
                    onPointerMove={handlePointerMove}
                    onPointerUp={handlePointerUp}
                />
            </div>
            {renderEditorOverlay()}
        </Stack>
    );
};
