/**
 * Session / Clip Launcher View.
 * A column of clip slots per track and a row per scene, launched from the keys beside it.
 */
import { useRef, type CSSProperties, type ReactElement } from 'react';

import { DawEmptyState } from '#/components/daw/DawEmptyState';
import { DawPanelSurface } from '#/components/daw/DawPanelSurface';
import { Button } from '#/components/ui/button';
import { useStore } from '#/infra/store/useStore';
import { useStoreSelector } from '#/infra/store/useStoreSelector';
import { timelineEditingStore } from '#/modules/Arrangement/stores';
import { getTracksShownInViews } from '#/modules/Arrangement/useCases';
import { cn } from '#/utils/Styles/cn';
import { parseCssColor } from '#/utils/UI/signalInk';

import { type Track } from '../../models/TrackViewTypes';
import { sessionLaunchStore, type SessionLaunchState } from '../../stores/sessionLaunchStore';
import { getSessionColumnTracks } from '../../useCases/getSessionColumnTracks';
import { isSessionSceneLaunched } from '../../useCases/isSessionSceneLaunched';
import { launchSessionScene } from '../../useCases/sessionLaunch/launchSessionScene';
import { stopAllSessionSlots } from '../../useCases/sessionLaunch/stopAllSessionSlots';
import {
    SESSION_SCENE_RAIL_WIDTH_PX,
    SESSION_TRACK_HEAD_HEIGHT_PX,
    scrollSessionSlotIntoView,
} from '../helpers/sessionGridLayout';
import { useTracks } from '../hooks/useTracks';

import { SessionSceneKey } from './SessionSceneKey';
import { SessionSlot } from './SessionSlot';

const MIN_SCENES = 8;
const emptyState: SessionLaunchState = { activeSlots: {} };

type SessionGridProps = { tracks: Track[]; activeSlots: SessionLaunchState['activeSlots'] };

/** A colour that cannot be read is left out, so the strip's own fallback draws. */
function trackColorStyle(color: string): CSSProperties & { '--track-color'?: string } {
    return parseCssColor(color) === null ? {} : { '--track-color': color };
}

const SessionHeads = ({ tracks, activeSlots }: SessionGridProps): ReactElement => (
    <ul aria-label="Session tracks" className="sticky top-0 z-10 flex bg-surface-base">
        {tracks.map((track) => {
            const activeClipId = activeSlots[track.id];
            const hasLaunchedClip = activeClipId !== undefined && track.clips.some((clip) => clip.id === activeClipId);
            return (
                <li
                    key={track.id}
                    title={track.name}
                    className={cn(
                        'session-track-head flex w-[105px] shrink-0 items-center gap-[7px] pr-1.5 pl-0.5 text-dense',
                        hasLaunchedClip ? 'text-text-primary' : 'text-choice-idle'
                    )}
                    style={{ ...trackColorStyle(track.color), height: SESSION_TRACK_HEAD_HEIGHT_PX }}
                >
                    <span aria-hidden="true" className="track-row-strip h-3.5 w-0.5 shrink-0" />
                    <span className="truncate">{track.name}</span>
                </li>
            );
        })}
    </ul>
);

/** Heads and scene keys stay in place while the slots scroll under them, on a floor that does not move. */
const SessionGrid = ({ tracks, activeSlots }: SessionGridProps): ReactElement => {
    const scrollerRef = useRef<HTMLDivElement>(null);
    const sceneCount = tracks.reduce((max, track) => Math.max(max, track.clips.length), MIN_SCENES);
    const sceneIndices = Array.from({ length: sceneCount }, (_, index) => index);
    return (
        <>
            <div
                aria-hidden="true"
                className="absolute right-0 bottom-0 rounded-sm bg-(--color-recess-floor)"
                style={{ top: SESSION_TRACK_HEAD_HEIGHT_PX, left: SESSION_SCENE_RAIL_WIDTH_PX - 1 }}
            />
            {/* A pixel wider on the left, so a scene key's focus ring is not cut off. */}
            <div
                ref={scrollerRef}
                className="absolute inset-y-0 right-0 -left-px overflow-auto"
                style={{
                    scrollPaddingTop: SESSION_TRACK_HEAD_HEIGHT_PX,
                    scrollPaddingLeft: SESSION_SCENE_RAIL_WIDTH_PX,
                }}
            >
                <div
                    className="grid w-max"
                    style={{
                        gridTemplateColumns: `${SESSION_SCENE_RAIL_WIDTH_PX}px auto`,
                        gridTemplateRows: `${SESSION_TRACK_HEAD_HEIGHT_PX}px auto`,
                    }}
                >
                    <div className="sticky top-0 left-0 z-20 bg-surface-base" />
                    <SessionHeads tracks={tracks} activeSlots={activeSlots} />
                    <div className="sticky left-0 z-10 bg-surface-base pl-px">
                        {sceneIndices.map((sceneIndex) => (
                            <SessionSceneKey
                                key={sceneIndex}
                                sceneIndex={sceneIndex}
                                launched={isSessionSceneLaunched(tracks, activeSlots, sceneIndex)}
                                onLaunch={() => launchSessionScene(tracks, sceneIndex)}
                            />
                        ))}
                    </div>
                    <div
                        className="session-lines grid auto-cols-[105px] grid-flow-col pr-px"
                        style={{ gridTemplateRows: `repeat(${sceneCount}, 44px)` }}
                    >
                        {tracks.map((track) =>
                            sceneIndices.map((sceneIndex) => {
                                const clip = track.clips[sceneIndex];
                                return (
                                    <SessionSlot
                                        key={`${track.id}:${sceneIndex}`}
                                        trackId={track.id}
                                        trackName={track.name}
                                        sceneIndex={sceneIndex}
                                        clip={clip}
                                        launched={clip !== undefined && activeSlots[track.id] === clip.id}
                                        onSlotFocus={(slot) => scrollSessionSlotIntoView(scrollerRef.current, slot)}
                                    />
                                );
                            })
                        )}
                    </div>
                </div>
            </div>
            <div
                aria-hidden="true"
                className="pointer-events-none absolute right-0 bottom-0 rounded-sm shadow-(--shadow-recess)"
                style={{ top: SESSION_TRACK_HEAD_HEIGHT_PX, left: SESSION_SCENE_RAIL_WIDTH_PX - 1 }}
            />
        </>
    );
};

export const SessionView = (): ReactElement => {
    const { tracks: allTracks } = useTracks();
    const showHiddenTracks = useStoreSelector(timelineEditingStore, (state) => state?.showHiddenTracks ?? false);
    const tracks = getSessionColumnTracks(getTracksShownInViews(allTracks, showHiddenTracks));
    // The launched slots live in a module store, so closing and reopening the panel keeps them.
    const { activeSlots } = useStore(sessionLaunchStore, emptyState);

    return (
        <DawPanelSurface className="px-1.5 pt-1 pb-1.5">
            <div className="relative min-h-0 flex-1">
                <Button
                    size="bar"
                    type="button"
                    className="absolute top-px left-0 z-30 w-[74px] gap-[7px] px-0"
                    aria-label="Stop all clips"
                    disabled={tracks.length === 0}
                    onClick={stopAllSessionSlots}
                >
                    <span
                        aria-hidden="true"
                        className="size-[9px] rounded-[1.5px] bg-current forced-colors:bg-[ButtonText] forced-colors:[button:disabled_&]:bg-[GrayText]"
                    />
                    Stop all
                </Button>
                {tracks.length > 0 ? (
                    <SessionGrid tracks={tracks} activeSlots={activeSlots} />
                ) : (
                    <div
                        className="daw-recess absolute inset-x-0 bottom-0 flex items-center justify-center overflow-auto rounded-sm"
                        style={{ top: SESSION_TRACK_HEAD_HEIGHT_PX }}
                    >
                        <DawEmptyState plain title="No session tracks yet" />
                    </div>
                )}
            </div>
        </DawPanelSurface>
    );
};
