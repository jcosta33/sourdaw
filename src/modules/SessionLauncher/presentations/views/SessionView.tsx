/**
 * Session / Clip Launcher View.
 * A column of clip slots per track and a row per scene, launched from the keys beside it.
 */
import { type CSSProperties, type ReactElement } from 'react';

import { DawEmptyState } from '#/components/daw/DawEmptyState';
import { DawPanelSurface } from '#/components/daw/DawPanelSurface';
import { Button } from '#/components/ui/button';
import { useStore } from '#/infra/store/useStore';
import { cn } from '#/utils/Styles/cn';
import { parseCssColor } from '#/utils/UI/signalInk';

import { type Track } from '../../models/TrackViewTypes';
import { sessionLaunchStore, type SessionLaunchState } from '../../stores/sessionLaunchStore';
import { getSessionColumnTracks } from '../../useCases/getSessionColumnTracks';
import { isSessionSceneLaunched } from '../../useCases/isSessionSceneLaunched';
import { launchSessionScene } from '../../useCases/sessionLaunch/launchSessionScene';
import { stopAllSessionSlots } from '../../useCases/sessionLaunch/stopAllSessionSlots';
import { useTracks } from '../hooks/useTracks';

import { SessionSceneKey } from './SessionSceneKey';
import { SessionSlot } from './SessionSlot';

const SCENES = Array.from({ length: 8 }, (_, index) => index);
const emptyState: SessionLaunchState = { activeSlots: {} };

type SessionGridProps = { tracks: Track[]; activeSlots: SessionLaunchState['activeSlots'] };

/** A colour that cannot be read is left out, so the strip's own fallback draws. */
function trackColorStyle(color: string): CSSProperties & { '--track-color'?: string } {
    return parseCssColor(color) === null ? {} : { '--track-color': color };
}

const SessionHeads = ({ tracks, activeSlots }: SessionGridProps): ReactElement => (
    <ul aria-label="Session tracks" className="sticky top-0 z-10 flex bg-surface-base">
        {tracks.map((track) => {
            const slot = activeSlots[track.id];
            const hasLaunchedClip = slot !== undefined && track.clips[slot] !== undefined;
            return (
                <li
                    key={track.id}
                    title={track.name}
                    className={cn(
                        'session-track-head flex h-[30px] w-[105px] shrink-0 items-center gap-[7px] pr-1.5 pl-0.5 text-dense',
                        hasLaunchedClip ? 'text-text-primary' : 'text-choice-idle'
                    )}
                    style={trackColorStyle(track.color)}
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
    const trackIds = tracks.map((track) => track.id);
    return (
        <>
            <div aria-hidden="true" className="daw-recess absolute top-[30px] right-0 bottom-0 left-20 rounded-sm" />
            {/* A pixel wider on the left, so a scene key's focus ring is not cut off. */}
            <div className="absolute inset-y-0 right-0 -left-px scroll-pt-[30px] scroll-pl-[81px] overflow-auto">
                <div className="grid w-max grid-cols-[81px_auto] grid-rows-[30px_auto]">
                    <div className="sticky top-0 left-0 z-20 bg-surface-base" />
                    <SessionHeads tracks={tracks} activeSlots={activeSlots} />
                    <div className="sticky left-0 z-10 bg-surface-base pl-px">
                        {SCENES.map((sceneIndex) => (
                            <SessionSceneKey
                                key={sceneIndex}
                                sceneIndex={sceneIndex}
                                launched={isSessionSceneLaunched(tracks, activeSlots, sceneIndex)}
                                onLaunch={() => launchSessionScene(trackIds, sceneIndex)}
                            />
                        ))}
                    </div>
                    <div className="session-lines grid auto-cols-[105px] grid-flow-col grid-rows-[repeat(8,44px)] pr-px">
                        {tracks.map((track) =>
                            SCENES.map((sceneIndex) => (
                                <SessionSlot
                                    key={`${track.id}:${sceneIndex}`}
                                    trackId={track.id}
                                    trackName={track.name}
                                    sceneIndex={sceneIndex}
                                    clip={track.clips[sceneIndex]}
                                    launched={activeSlots[track.id] === sceneIndex}
                                />
                            ))
                        )}
                    </div>
                </div>
            </div>
            <div
                aria-hidden="true"
                className="pointer-events-none absolute top-[30px] right-0 bottom-0 left-20 rounded-sm shadow-recess"
            />
        </>
    );
};

export const SessionView = (): ReactElement => {
    const { tracks: allTracks } = useTracks();
    const tracks = getSessionColumnTracks(allTracks);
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
                    onClick={stopAllSessionSlots}
                >
                    <span
                        aria-hidden="true"
                        className="size-[9px] rounded-[1.5px] bg-current forced-colors:bg-[ButtonText]"
                    />
                    Stop all
                </Button>
                {tracks.length > 0 ? (
                    <SessionGrid tracks={tracks} activeSlots={activeSlots} />
                ) : (
                    <div className="daw-recess absolute inset-x-0 top-[30px] bottom-0 flex items-center justify-center overflow-auto rounded-sm">
                        <DawEmptyState
                            plain
                            title="No session tracks yet"
                            description="Add a track to start launching clips and scenes from the grid."
                        />
                    </div>
                )}
            </div>
        </DawPanelSurface>
    );
};
