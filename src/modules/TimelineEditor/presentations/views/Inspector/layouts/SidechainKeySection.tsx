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

function getTargetBlockedGuidance(targetBlockedReason: string): string {
    if (targetBlockedReason === 'Target track is frozen') {
        return 'Target track is frozen — unfreeze the track to assign a key source.';
    }
    return `${targetBlockedReason} — unlock its clips to assign a key source.`;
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

function formatCandidateLabel(candidate: Track, disabledReason: string | null): string {
    if (disabledReason !== null) {
        return `${candidate.name} (${disabledReason})`;
    }
    if (candidate.disabled) {
        return `${candidate.name} (disabled)`;
    }
    return candidate.name;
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
            tap: route.tap,
        },
    };
}

function isRouteTapChangeBlocked(
    route: SidechainRoute,
    tracks: readonly Track[],
    targetBlockedReason: string | null
): boolean {
    if (targetBlockedReason !== null) {
        return true;
    }
    const sourceTrack = tracks.find((track) => track.id === route.sourceTrackId);
    return sourceTrack?.frozen === true || sourceTrack?.clips.some((clip) => clip.locked) === true;
}

function parseSidechainTap(value: string): SidechainRoute['tap'] | null {
    return value === 'pre-fader' || value === 'post-fader' ? value : null;
}

function dispatchTapChange(route: SidechainRoute, nextTap: SidechainRoute['tap']): void {
    if (route.tap === nextTap) {
        return;
    }
    const projectIdentity = captureProjectIdentity();
    void executeUserAppActionBatch(
        [
            buildRemoveAction(route),
            {
                type: 'addSidechainRoute' as const,
                payload: {
                    sourceTrackId: route.sourceTrackId,
                    targetTrackId: route.targetTrackId,
                    routeId: route.id,
                    targetDeviceId: route.targetDeviceId,
                    targetParameterId: route.targetParameterId,
                    gain: route.gain,
                    tap: nextTap,
                },
            },
        ],
        {
            shouldExecute: () => captureProjectIdentity() === projectIdentity,
            groupLabel: 'Change sidechain tap point',
        }
    );
}

function getTrackDisplayName(tracks: readonly Track[], trackId: string): string {
    return tracks.find((track) => track.id === trackId)?.name ?? 'Missing track';
}

function buildDisconnectLabels(sourceNames: readonly string[]): string[] {
    const nameTotals = new Map<string, number>();
    for (const sourceName of sourceNames) {
        nameTotals.set(sourceName, (nameTotals.get(sourceName) ?? 0) + 1);
    }

    const seenCounts = new Map<string, number>();
    return sourceNames.map((sourceName) => {
        const occurrence = (seenCounts.get(sourceName) ?? 0) + 1;
        seenCounts.set(sourceName, occurrence);
        const hasDuplicateName = (nameTotals.get(sourceName) ?? 0) > 1;
        return hasDuplicateName
            ? `Disconnect ${sourceName} sidechain key (${occurrence})`
            : `Disconnect ${sourceName} sidechain key`;
    });
}

function dispatchKeySourceChange(params: {
    nextSourceId: string;
    trackId: string;
    deviceId: string;
    activeRoutes: readonly SidechainRoute[];
    soleRoute: SidechainRoute | null;
}): void {
    const { nextSourceId, trackId, deviceId, activeRoutes, soleRoute } = params;
    const projectIdentity = captureProjectIdentity();
    const options = { shouldExecute: () => captureProjectIdentity() === projectIdentity };

    if (nextSourceId === '') {
        if (!soleRoute) {
            return;
        }
        void executeUserAppAction(buildRemoveAction(soleRoute), options);
        return;
    }

    if (soleRoute && soleRoute.sourceTrackId === nextSourceId) {
        return;
    }

    const existingKeep = activeRoutes.find((route) => route.sourceTrackId === nextSourceId);
    if (existingKeep) {
        const routesToRemove = activeRoutes.filter((route) => route.id !== existingKeep.id);
        if (routesToRemove.length === 0) {
            return;
        }
        const [singleRemoval] = routesToRemove;
        if (routesToRemove.length === 1 && singleRemoval) {
            void executeUserAppAction(buildRemoveAction(singleRemoval), options);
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

    if (activeRoutes.length === 0) {
        void executeUserAppAction(addAction, options);
        return;
    }

    void executeUserAppActionBatch([...activeRoutes.map(buildRemoveAction), addAction], {
        ...options,
        groupLabel: 'Change sidechain key input',
    });
}

function dispatchClearAllRoutes(activeRoutes: readonly SidechainRoute[]): void {
    if (activeRoutes.length === 0) {
        return;
    }
    const projectIdentity = captureProjectIdentity();
    void executeUserAppActionBatch(activeRoutes.map(buildRemoveAction), {
        shouldExecute: () => captureProjectIdentity() === projectIdentity,
        groupLabel: 'Clear sidechain key inputs',
    });
}

function dispatchDisconnectRoute(route: SidechainRoute): void {
    const projectIdentity = captureProjectIdentity();
    void executeUserAppAction(buildRemoveAction(route), {
        shouldExecute: () => captureProjectIdentity() === projectIdentity,
    });
}

type SidechainKeyStatusProps = {
    statusId: string;
    tracks: readonly Track[];
    activeRoutes: readonly SidechainRoute[];
    soleRoute: SidechainRoute | null;
    targetBlockedReason: string | null;
    hasCandidates: boolean;
};

const MultiRouteKeyStatus = ({
    statusId,
    tracks,
    activeRoutes,
    targetBlockedReason,
}: Pick<SidechainKeyStatusProps, 'statusId' | 'tracks' | 'activeRoutes' | 'targetBlockedReason'>): ReactElement => {
    const sourceNames = activeRoutes.map((route) => getTrackDisplayName(tracks, route.sourceTrackId));
    const disconnectLabels = buildDisconnectLabels(sourceNames);
    const uniqueTaps = new Set(activeRoutes.map((route) => route.tap));
    let routeSummary: string;
    if (uniqueTaps.size === 1) {
        const [singleTap] = uniqueTaps;
        routeSummary = `${sourceNames.join(', ')} (${singleTap ?? 'pre-fader'})`;
    } else {
        routeSummary = activeRoutes
            .map((route, index) => `${sourceNames[index] ?? 'Missing track'} (${route.tap})`)
            .join(', ');
    }
    const blockedNote =
        targetBlockedReason !== null ? ` — ${targetBlockedReason}. Disconnect or Clear all to remove routes.` : '';

    return (
        <Stack gap={1.5}>
            <Row gap={1.5} align="center" justify="between" className="text-[11px]">
                <Row
                    id={statusId}
                    role="status"
                    data-testid="sidechain-key-status"
                    gap={1.5}
                    align="center"
                    className="min-w-0"
                >
                    <DawStatusDot tone="success" aria-hidden="true" />
                    <span className="min-w-0 text-muted-foreground">{`Connected: ${routeSummary}${blockedNote}`}</span>
                </Row>
                <Button type="button" variant="ghost" size="xs" onClick={() => dispatchClearAllRoutes(activeRoutes)}>
                    Clear all
                </Button>
            </Row>
            <ul className="space-y-1">
                {activeRoutes.map((route, index) => {
                    const sourceName = sourceNames[index] ?? 'Missing track';
                    const tapDisabled = isRouteTapChangeBlocked(route, tracks, targetBlockedReason);
                    return (
                        <li key={route.id} className="flex items-center justify-between gap-2 text-[11px]">
                            <span className="truncate text-foreground">{sourceName}</span>
                            <Row gap={1} align="center" className="shrink-0">
                                <DawCompactSelect
                                    aria-label={`Tap point for ${sourceName}`}
                                    data-testid={`sidechain-tap-select-${route.id}`}
                                    value={route.tap}
                                    disabled={tapDisabled}
                                    onChange={(event) => {
                                        const nextTap = parseSidechainTap(event.target.value);
                                        if (nextTap) {
                                            dispatchTapChange(route, nextTap);
                                        }
                                    }}
                                >
                                    <option value="pre-fader">Pre-fader</option>
                                    <option value="post-fader">Post-fader</option>
                                </DawCompactSelect>
                                <Button
                                    type="button"
                                    variant="ghost"
                                    size="xs"
                                    aria-label={disconnectLabels[index]}
                                    onClick={() => dispatchDisconnectRoute(route)}
                                >
                                    Disconnect
                                </Button>
                            </Row>
                        </li>
                    );
                })}
            </ul>
        </Stack>
    );
};

const SidechainKeyStatus = ({
    statusId,
    tracks,
    activeRoutes,
    soleRoute,
    targetBlockedReason,
    hasCandidates,
}: SidechainKeyStatusProps): ReactElement => {
    if (activeRoutes.length === 0) {
        let guidance = 'No key connected. Choose a track to trigger gain reduction.';
        if (targetBlockedReason !== null) {
            guidance = getTargetBlockedGuidance(targetBlockedReason);
        } else if (!hasCandidates) {
            guidance = 'Add another audio, MIDI, or bus track to use as a key input.';
        }
        return (
            <p
                id={statusId}
                role="status"
                data-testid="sidechain-key-status"
                className="text-[11px] text-muted-foreground"
            >
                {guidance}
            </p>
        );
    }

    if (soleRoute) {
        const sourceName = getTrackDisplayName(tracks, soleRoute.sourceTrackId);
        const blockedNote = targetBlockedReason !== null ? ` — ${targetBlockedReason}. Choose None to disconnect.` : '';
        return (
            <Row
                id={statusId}
                role="status"
                data-testid="sidechain-key-status"
                gap={1.5}
                align="center"
                className="text-[11px]"
            >
                <DawStatusDot tone="success" aria-hidden="true" />
                <span className="min-w-0 text-muted-foreground">
                    {`Connected: ${sourceName} (${soleRoute.tap})${blockedNote}`}
                </span>
            </Row>
        );
    }

    return (
        <MultiRouteKeyStatus
            statusId={statusId}
            tracks={tracks}
            activeRoutes={activeRoutes}
            targetBlockedReason={targetBlockedReason}
        />
    );
};

type SidechainKeySelectProps = {
    selectId: string;
    statusId: string;
    trackId: string;
    deviceId: string;
    tracks: readonly Track[];
    candidateTracks: readonly Track[];
    activeRoutes: readonly SidechainRoute[];
    otherRoutes: readonly SidechainRoute[];
    soleRoute: SidechainRoute | null;
    targetBlockedReason: string | null;
};

const SidechainKeySelect = ({
    selectId,
    statusId,
    trackId,
    deviceId,
    tracks,
    candidateTracks,
    activeRoutes,
    otherRoutes,
    soleRoute,
    targetBlockedReason,
}: SidechainKeySelectProps): ReactElement => {
    const selectValue = soleRoute?.sourceTrackId ?? '';
    const soleSourceInCandidates =
        soleRoute !== null && candidateTracks.some((candidate) => candidate.id === soleRoute.sourceTrackId);
    const selectDisabled = activeRoutes.length === 0 && (candidateTracks.length === 0 || targetBlockedReason !== null);

    return (
        <Row gap={2} align="center">
            <label htmlFor={selectId} className="shrink-0 text-xs text-muted-foreground">
                Key Input
            </label>
            <DawCompactSelect
                id={selectId}
                aria-describedby={statusId}
                data-testid="sidechain-key-select"
                className="min-w-0 flex-1"
                value={selectValue}
                disabled={selectDisabled}
                onChange={(event) =>
                    dispatchKeySourceChange({
                        nextSourceId: event.target.value,
                        trackId,
                        deviceId,
                        activeRoutes,
                        soleRoute,
                    })
                }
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
                            {formatCandidateLabel(candidate, disabledReason)}
                        </option>
                    );
                })}
            </DawCompactSelect>
        </Row>
    );
};

type SidechainTapSelectProps = {
    tapSelectId: string;
    soleRoute: SidechainRoute;
    tracks: readonly Track[];
    targetBlockedReason: string | null;
};

const SidechainTapSelect = ({
    tapSelectId,
    soleRoute,
    tracks,
    targetBlockedReason,
}: SidechainTapSelectProps): ReactElement => {
    const disabled = isRouteTapChangeBlocked(soleRoute, tracks, targetBlockedReason);

    return (
        <Row gap={2} align="center">
            <label htmlFor={tapSelectId} className="shrink-0 text-xs text-muted-foreground">
                Tap Point
            </label>
            <DawCompactSelect
                id={tapSelectId}
                data-testid="sidechain-tap-select"
                className="min-w-0 flex-1"
                value={soleRoute.tap}
                disabled={disabled}
                onChange={(event) => {
                    const nextTap = parseSidechainTap(event.target.value);
                    if (nextTap) {
                        dispatchTapChange(soleRoute, nextTap);
                    }
                }}
            >
                <option value="pre-fader">Pre-fader</option>
                <option value="post-fader">Post-fader</option>
            </DawCompactSelect>
        </Row>
    );
};

export const SidechainKeySection = ({ trackId, deviceId }: SidechainKeySectionProps): ReactElement => {
    const selectId = useId();
    const tapSelectId = useId();
    const statusId = useId();
    const tracks = useStoreSelector(trackStore, (state) => state?.tracks ?? EMPTY_TRACKS);
    const sidechainRoutes = useStoreSelector(sidechainStore, (state) => state?.routes ?? EMPTY_ROUTES);

    const activeRoutes = sidechainRoutes.filter(
        (route) => route.targetTrackId === trackId && route.targetDeviceId === deviceId
    );
    const activeRouteIds = new Set(activeRoutes.map((route) => route.id));
    const otherRoutes = sidechainRoutes.filter((route) => !activeRouteIds.has(route.id));
    const targetBlockedReason = getTargetBlockedReason(tracks.find((track) => track.id === trackId));

    const candidateTracks = tracks.filter(
        (track) =>
            track.id !== trackId &&
            getTrackEligibility(track.kind).acceptsRoutingEndpoint &&
            track.kind !== 'master' &&
            track.kind !== 'folder'
    );

    let soleRoute: SidechainRoute | null = null;
    if (activeRoutes.length === 1) {
        soleRoute = activeRoutes[0] ?? null;
    }

    return (
        <div>
            <SectionHeader title="Sidechain Key" />
            <SurfaceCard className="p-2">
                <Stack gap={2}>
                    <SidechainKeySelect
                        selectId={selectId}
                        statusId={statusId}
                        trackId={trackId}
                        deviceId={deviceId}
                        tracks={tracks}
                        candidateTracks={candidateTracks}
                        activeRoutes={activeRoutes}
                        otherRoutes={otherRoutes}
                        soleRoute={soleRoute}
                        targetBlockedReason={targetBlockedReason}
                    />
                    {soleRoute ? (
                        <SidechainTapSelect
                            tapSelectId={tapSelectId}
                            soleRoute={soleRoute}
                            tracks={tracks}
                            targetBlockedReason={targetBlockedReason}
                        />
                    ) : null}
                    <SidechainKeyStatus
                        statusId={statusId}
                        tracks={tracks}
                        activeRoutes={activeRoutes}
                        soleRoute={soleRoute}
                        targetBlockedReason={targetBlockedReason}
                        hasCandidates={candidateTracks.length > 0}
                    />
                </Stack>
            </SurfaceCard>
        </div>
    );
};
