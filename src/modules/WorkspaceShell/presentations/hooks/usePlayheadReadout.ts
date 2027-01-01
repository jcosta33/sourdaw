import { type RefObject, useEffect, useRef } from 'react';

import { useStore } from '#/infra/store/useStore';
import { defaultMarkerStoreState, findSectionAtBeat, markerStore } from '#/modules/Arrangement/stores';
import {
    playheadPositionRef,
    tempoMapStore,
    timeSignatureMapStore,
    transportStore,
    type TempoMapStoreState,
    type TimeSignatureMapStoreState,
} from '#/modules/Transport/stores';
import { createMusicalPositionProjector, defaultTransportState } from '#/modules/Transport/useCases';

import { readPlayheadSegments, type PlayheadSegments } from '../helpers/readPlayheadSegments';
import { updateTextNode } from '../helpers/updateTextNode';

const PLAYHEAD_READOUT_INTERVAL_MS = 1000 / 60;
const EMPTY_TIME_SIGNATURE_MAP: TimeSignatureMapStoreState = { changes: [] };
const EMPTY_TEMPO_MAP: TempoMapStoreState = { changes: [] };
const NO_SECTION = '–';

type PlayheadReadout = {
    segments: PlayheadSegments;
    firstSegmentRef: RefObject<HTMLSpanElement | null>;
    secondSegmentRef: RefObject<HTMLSpanElement | null>;
    thirdSegmentRef: RefObject<HTMLSpanElement | null>;
    sectionName: string;
    sectionRef: RefObject<HTMLSpanElement | null>;
    isRecording: boolean;
};

/**
 * The position and the section at the playhead. Both are read from the non-reactive
 * `playheadPositionRef` by one rAF loop and written straight to the DOM, so playback causes
 * no React render.
 */
export function usePlayheadReadout(tempo: number, isMusical: boolean): PlayheadReadout {
    const transportState = useStore(transportStore, defaultTransportState);
    const timeSignatureMap = useStore(timeSignatureMapStore, EMPTY_TIME_SIGNATURE_MAP);
    const tempoMap = useStore(tempoMapStore, EMPTY_TEMPO_MAP);
    const { sections } = useStore(markerStore, defaultMarkerStoreState);
    const projectMusicalPosition = createMusicalPositionProjector({
        transport: transportState,
        tempoMap: null,
        timeSignatureMap,
    });
    const isPlaying = transportState.isPlaying;
    // The rAF loop below is gated on `isPlaying`, so it stops entirely when paused. A `Stop` while
    // already paused resets `playheadPosition` without another frame, so the store's discrete write
    // (seek / stop / pause) re-runs this effect and forces one repaint.
    const discretePlayheadPosition = transportState.playheadPosition;

    const seg1Ref = useRef<HTMLSpanElement>(null);
    const seg2Ref = useRef<HTMLSpanElement>(null);
    const seg3Ref = useRef<HTMLSpanElement>(null);
    const sectionRef = useRef<HTMLSpanElement>(null);
    const rafRef = useRef(0);

    useEffect(() => {
        const clock = { tempo, changes: tempoMap.changes };
        let lastReadoutUpdateAt = performance.now();
        const updateOnce = (): void => {
            const position = playheadPositionRef.current;
            const [first, second, third] = readPlayheadSegments({
                position,
                clock,
                isMusical,
                projectMusicalPosition,
            });
            updateTextNode(seg1Ref.current, first);
            updateTextNode(seg2Ref.current, second);
            updateTextNode(seg3Ref.current, third);

            const sectionName = findSectionAtBeat(sections, position)?.name ?? NO_SECTION;
            updateTextNode(sectionRef.current, sectionName);
            if (sectionRef.current && sectionRef.current.title !== sectionName) {
                sectionRef.current.title = sectionName;
            }
        };

        updateOnce();

        if (!isPlaying) {
            return undefined;
        }
        const loop = (frameTimestamp: number): void => {
            const elapsedSinceUpdate = frameTimestamp - lastReadoutUpdateAt;
            if (elapsedSinceUpdate >= PLAYHEAD_READOUT_INTERVAL_MS) {
                updateOnce();
                lastReadoutUpdateAt = frameTimestamp - (elapsedSinceUpdate % PLAYHEAD_READOUT_INTERVAL_MS);
            }
            rafRef.current = requestAnimationFrame(loop);
        };
        rafRef.current = requestAnimationFrame(loop);
        return () => cancelAnimationFrame(rafRef.current);
    }, [isPlaying, isMusical, projectMusicalPosition, tempo, tempoMap, discretePlayheadPosition, sections]);

    // First paint, before the effect runs.
    const position = playheadPositionRef.current;

    return {
        segments: readPlayheadSegments({
            position,
            clock: { tempo, changes: tempoMap.changes },
            isMusical,
            projectMusicalPosition,
        }),
        firstSegmentRef: seg1Ref,
        secondSegmentRef: seg2Ref,
        thirdSegmentRef: seg3Ref,
        sectionName: findSectionAtBeat(sections, position)?.name ?? NO_SECTION,
        sectionRef,
        isRecording: transportState.isRecording,
    };
}
