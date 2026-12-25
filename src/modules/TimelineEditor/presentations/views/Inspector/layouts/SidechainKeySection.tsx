import { type ReactElement, useId } from 'react';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { DawStatusDot } from '#/components/daw/DawStatusDot';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { useStoreSelector } from '#/infra/store/useStoreSelector';
import { getTrackEligibility, type Track, trackStore } from '#/modules/Arrangement/stores';
import { executeUserAppAction, executeUserAppActionBatch } from '#/modules/Command/useCases';
import { captureProjectIdentity } from '#/modules/CrdtDocument/useCases';
import { sidechainStore, type SidechainStoreState } from '#/modules/Routing/stores';
import { wouldCreateRoutingCycle } from '#/utils/routingCycle';

import { SurfaceCard } from '../../../components/Inspector/SurfaceCard';
import { SectionHeader } from '../SectionHeader';

type SidechainRoute = SidechainStoreState['routes'][number];

type SidechainKeySectionProps = {
    trackId: string;
    deviceId: string;
};

const EMPTY_TRACKS: readonly Track[] = [];
const EMPTY_ROUTES: readonly SidechainRoute[] = [];

function getTargetBlockedReason(targetTrack: Track | undefined): string | null {
    if (targetTrack?.frozen) {
        return 'Target track is frozen';
    }
    if (targetTrack?.clips.some((clip) => clip.locked)) {
        return 'Target track has locked clips';
    }
    return null;
}

function getCandidateDisabledReason(
    candidate: Track,
    context: {
        targetTrackId: string;
        targetBlockedReason: string | null;
        tracks: readonly Track[];
        otherRoutes: readonly SidechainRoute[];
        isCurrentSoleSource: boolean;
    }
): string | null {
    // Keep the currently selected sole source enabled so the native <select> stays coherent.
    if (context.isCurrentSoleSource) {
        return null;
    }
    if (context.targetBlockedReason !== null) {
        return context.targetBlockedReason;
    }
    if (candidate.frozen) {
        return 'Frozen track';
    }
    if (candidate.clips.some((clip) => clip.locked)) {
        return 'Has locked clips';
    }
    if (
        wouldCreateRoutingCycle({
            sourceId: candidate.id,
            targetId: context.targetTrackId,
            tracks: context.tracks,
            sidechainRoutes: context.otherRoutes,
        })
    ) {
        return 'Would create a routing loop';
    }
    return null;
}

function buildRemoveAction(route: SidechainRoute) {
    return {
        type: 'removeSidechainRoute' as const,
        payload: {
            sourceTrackId: route.sourceTrackId,
            targetTrackId: route.targetTrackId,
            routeId: route.id,
            targetDeviceId: route.targetDeviceId,
            targetParameterId: route.targetParameterId,
            gain: route.gain,
        },
    };
}

function getTrackDisplayName(tracks: readonly Track[], trackId: string): string {
    return tracks.find((track) => track.id === trackId)?.name ?? 'Missing track';
}

export const SidechainKeySection = ({ trackId, deviceId }: SidechainKeySectionProps): ReactElement => {
    const selectId = useId();
    const tracks = useStoreSelector(trackStore, (state) => state?.tracks ?? EMPTY_TRACKS);
    const sidechainRoutes = useStoreSelector(sidechainStore, (state) => state?.routes ?? EMPTY_ROUTES);

    const activeRoutes = sidechainRoutes.filter(
        (route) => route.targetTrackId === trackId && route.targetDeviceId === deviceId
    );
    const activeRouteIds = new Set(activeRoutes.map((route) => route.id));
    const otherRoutes = sidechainRoutes.filter((route) => !activeRouteIds.has(route.id));
    const targetTrack = tracks.find((track) => track.id === trackId);
    const targetBlockedReason = getTargetBlockedReason(targetTrack);

    const candidateTracks = tracks.filter(
        (track) =>
            track.id !== trackId &&
            getTrackEligibility(track.kind).acceptsRoutingEndpoint &&
            track.kind !== 'master' &&
            track.kind !== 'folder'
    );

    const soleRoute = activeRoutes.length === 1 ? activeRoutes[0]! : null;
    const selectValue = soleRoute ? soleRoute.sourceTrackId : '';
    const soleSourceInCandidates = soleRoute
        ? candidateTracks.some((candidate) => candidate.id === soleRoute.sourceTrackId)
        : false;
    const selectDisabled = activeRoutes.length === 0 && (candidateTracks.length === 0 || targetBlockedReason !== null);

    const selectKeySource = (nextSourceId: string): void => {
        const projectIdentity = captureProjectIdentity();
        const options = { shouldExecute: () => captureProjectIdentity() === projectIdentity };

        if (nextSourceId === '') {
            if (activeRoutes.length === 0) {
                return;
            }
            if (activeRoutes.length === 1) {
                void executeUserAppAction(buildRemoveAction(activeRoutes[0]!), options);
                return;
            }
            void executeUserAppActionBatch(activeRoutes.map(buildRemoveAction), {
                ...options,
                groupLabel: 'Clear sidechain key inputs',
            });
            return;
        }

        if (soleRoute && soleRoute.sourceTrackId === nextSourceId) {
            return;
        }

        const existingKeep = activeRoutes.find((route) => route.sourceTrackId === nextSourceId);
        const routesToRemove = activeRoutes.filter((route) => route.sourceTrackId !== nextSourceId);

        if (existingKeep) {
            if (routesToRemove.length === 1) {
                void executeUserAppAction(buildRemoveAction(routesToRemove[0]!), options);
                return;
            }
            void executeUserAppActionBatch(routesToRemove.map(buildRemoveAction), {
                ...options,
                groupLabel: 'Change sidechain key input',
            });
            return;
        }

        const addAction = {
            type: 'addSidechainRoute' as const,
            payload: {
                sourceTrackId: nextSourceId,
                targetTrackId: trackId,
                targetDeviceId: deviceId,
            },
        };

        if (routesToRemove.length === 0) {
            void executeUserAppAction(addAction, options);
            return;
        }

        void executeUserAppActionBatch([...routesToRemove.map(buildRemoveAction), addAction], {
            ...options,
            groupLabel: 'Change sidechain key input',
        });
    };

    const disconnectRoute = (route: SidechainRoute): void => {
        const projectIdentity = captureProjectIdentity();
        void executeUserAppAction(buildRemoveAction(route), {
            shouldExecute: () => captureProjectIdentity() === projectIdentity,
        });
    };

    const renderStatus = (): ReactElement => {
        if (activeRoutes.length === 0) {
            let guidance = 'No key connected. Choose a track to trigger gain reduction (post-fader).';
            if (targetBlockedReason !== null) {
                guidance = `${targetBlockedReason} — unlock or unfreeze to assign a key source.`;
            } else if (candidateTracks.length === 0) {
                guidance = 'Add another audio, MIDI, or bus track to use as a key input.';
            }
            return (
                <p data-testid="sidechain-key-status" className="text-[11px] text-muted-foreground">
                    {guidance}
                </p>
            );
        }

        if (soleRoute) {
            const sourceName = getTrackDisplayName(tracks, soleRoute.sourceTrackId);
            const blockedNote =
                targetBlockedReason !== null ? ` — ${targetBlockedReason}. Choose None to disconnect.` : '';
            return (
                <Row data-testid="sidechain-key-status" gap={1.5} align="center" className="text-[11px]">
                    <DawStatusDot tone="success" aria-hidden="true" />
                    <span className="min-w-0 text-muted-foreground">
                        {`Connected: ${sourceName} (post-fader)${blockedNote}`}
                    </span>
                </Row>
            );
        }

        const sourceNames = activeRoutes.map((route) => getTrackDisplayName(tracks, route.sourceTrackId));
        return (
            <Stack gap={1.5}>
                <Row data-testid="sidechain-key-status" gap={1.5} align="center" className="text-[11px]">
                    <DawStatusDot tone="success" aria-hidden="true" />
                    <span className="min-w-0 text-muted-foreground">
                        {`Connected: ${sourceNames.join(', ')} (post-fader)`}
                    </span>
                </Row>
                <ul className="space-y-1">
                    {activeRoutes.map((route) => {
                        const sourceName = getTrackDisplayName(tracks, route.sourceTrackId);
                        return (
                            <li key={route.id} className="flex items-center justify-between gap-2 text-[11px]">
                                <span className="truncate text-foreground">{sourceName}</span>
                                <Button
                                    type="button"
                                    variant="ghost"
                                    size="xs"
                                    aria-label={`Disconnect ${sourceName} sidechain key`}
                                    onClick={() => disconnectRoute(route)}
                                >
                                    Disconnect
                                </Button>
                            </li>
                        );
                    })}
                </ul>
            </Stack>
        );
    };

    return (
        <div>
            <SectionHeader title="Sidechain Key" />
            <SurfaceCard className="p-2">
                <Stack gap={2}>
                    <Row gap={2} align="center">
                        <label htmlFor={selectId} className="shrink-0 text-xs text-muted-foreground">
                            Key Input
                        </label>
                        <DawCompactSelect
                            id={selectId}
                            data-testid="sidechain-key-select"
                            className="min-w-0 flex-1"
                            value={selectValue}
                            disabled={selectDisabled}
                            onChange={(event) => selectKeySource(event.target.value)}
                        >
                            <option value="">
                                {activeRoutes.length > 1 ? 'Multiple sources (select one to replace)' : 'None'}
                            </option>
                            {soleRoute && !soleSourceInCandidates ? (
                                <option value={soleRoute.sourceTrackId}>
                                    {getTrackDisplayName(tracks, soleRoute.sourceTrackId)}
                                </option>
                            ) : null}
                            {candidateTracks.map((candidate) => {
                                const disabledReason = getCandidateDisabledReason(candidate, {
                                    targetTrackId: trackId,
                                    targetBlockedReason,
                                    tracks,
                                    otherRoutes,
                                    isCurrentSoleSource: soleRoute?.sourceTrackId === candidate.id,
                                });
                                return (
                                    <option key={candidate.id} value={candidate.id} disabled={disabledReason !== null}>
                                        {disabledReason ? `${candidate.name} (${disabledReason})` : candidate.name}
                                    </option>
                                );
                            })}
                        </DawCompactSelect>
                    </Row>
                    {renderStatus()}
                </Stack>
            </SurfaceCard>
        </div>
    );
};
