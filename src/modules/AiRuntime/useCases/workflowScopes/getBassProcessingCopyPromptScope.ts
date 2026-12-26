import { type BassProcessingCopyCapability } from '../../models/BassProcessingCopyCapability';
import {
    type ProjectContext,
    type ProjectContextAdjustmentLayer,
    type ProjectContextAdjustmentRegion,
    type ProjectContextSection,
    type ProjectContextTrack,
} from '../../models/ProjectContext';

type BassProcessingCopyPlanEntry = {
    layer: ProjectContextAdjustmentLayer;
    sourceRegion: ProjectContextAdjustmentRegion;
    targetRegion: Omit<ProjectContextAdjustmentRegion, 'id'>;
};

export type BassProcessingCopyRequestScope = {
    status: 'request';
    capability: BassProcessingCopyCapability;
    bassTracks: ProjectContextTrack[];
    entries: BassProcessingCopyPlanEntry[];
    protectedObjects: Array<{ id: string; name: string }>;
    protectedAutomationLaneIds: string[];
    sourceSection: ProjectContextSection;
    targetSection: ProjectContextSection;
};

export type BassProcessingCopyPromptScope = { status: 'invalid'; reason: string } | BassProcessingCopyRequestScope;

function normalizeText(value: string): string {
    return value
        .toLocaleLowerCase()
        .replaceAll(/[^\p{L}\p{N}]+/gu, ' ')
        .trim();
}

function findUniqueSection(context: ProjectContext, name: string): ProjectContextSection | null {
    const normalizedName = normalizeText(name);
    const matches = (context.sections ?? []).filter((section) => normalizeText(section.name) === normalizedName);
    return matches.length === 1 ? (matches[0] ?? null) : null;
}

function isBassTrack(track: ProjectContextTrack): boolean {
    if (track.kind !== 'audio' && track.kind !== 'midi') {
        return false;
    }
    return track.canonicalRole?.role === 'bass';
}

function isUnplacedBassTrack(track: ProjectContextTrack | undefined): boolean {
    if (!track || (track.kind !== 'audio' && track.kind !== 'midi')) {
        return false;
    }
    const unplaced = track.canonicalRole === undefined || track.canonicalRole.role === 'unknown';
    return unplaced && /(?:^| )bass(?: |$)/u.test(normalizeText(track.name));
}

function regionsOverlap(
    left: Pick<ProjectContextAdjustmentRegion, 'startBeat' | 'endBeat'>,
    right: Pick<ProjectContextAdjustmentRegion, 'startBeat' | 'endBeat'>
): boolean {
    return left.startBeat < right.endBeat && right.startBeat < left.endBeat;
}

function toSectionSummary(section: ProjectContextSection) {
    return {
        id: section.id,
        name: section.name,
        startBeat: section.startBeat,
        endBeat: section.endBeat,
    };
}

function isDistortionDevice(device: ProjectContextTrack['devices'][number]): boolean {
    return /(?:^|[ -])distortion(?:[ -]|$)/u.test(normalizeText(`${device.type} ${device.name ?? ''}`));
}

function projectLayerTargetRegions(input: {
    layer: ProjectContextAdjustmentLayer;
    sourceRegions: readonly ProjectContextAdjustmentRegion[];
    targetSection: ProjectContextSection;
    delta: number;
}): { status: 'invalid'; reason: string } | { status: 'entries'; entries: BassProcessingCopyPlanEntry[] } {
    const { layer, sourceRegions, targetSection, delta } = input;
    const targetBounds = { startBeat: targetSection.startBeat, endBeat: targetSection.endBeat };
    const entries: BassProcessingCopyPlanEntry[] = [];
    for (const sourceRegion of sourceRegions) {
        const targetRegion = {
            startBeat: sourceRegion.startBeat + delta,
            endBeat: sourceRegion.endBeat + delta,
            blend: sourceRegion.blend,
            fadeInBeats: sourceRegion.fadeInBeats,
            fadeOutBeats: sourceRegion.fadeOutBeats,
        };
        const outOfBounds =
            targetRegion.startBeat < targetSection.startBeat || targetRegion.endBeat > targetSection.endBeat;
        if (outOfBounds || layer.regions.some((region) => regionsOverlap(region, targetBounds))) {
            return { status: 'invalid', reason: `EX-03 target region is not empty for layer: ${layer.id}` };
        }
        entries.push({ layer, sourceRegion, targetRegion });
    }
    return { status: 'entries', entries };
}

function collectLayerEntries(input: {
    layer: ProjectContextAdjustmentLayer;
    bassTrackIds: ReadonlySet<string>;
    sourceSection: ProjectContextSection;
    targetSection: ProjectContextSection;
    delta: number;
    tracksById: ReadonlyMap<string, ProjectContextTrack>;
}):
    | { status: 'invalid'; reason: string }
    | { status: 'protected'; layer: { id: string; name: string } }
    | { status: 'entries'; entries: BassProcessingCopyPlanEntry[] } {
    const { layer, bassTrackIds, sourceSection, targetSection, delta, tracksById } = input;
    const sourceBounds = { startBeat: sourceSection.startBeat, endBeat: sourceSection.endBeat };
    const targetBounds = { startBeat: targetSection.startBeat, endBeat: targetSection.endBeat };
    const sourceRegions = layer.regions.filter((region) => regionsOverlap(region, sourceBounds));
    const touchesSections =
        sourceRegions.length > 0 || layer.regions.some((region) => regionsOverlap(region, targetBounds));
    const ambiguousTrackId = layer.affectedTrackIds.find((trackId) => isUnplacedBassTrack(tracksById.get(trackId)));
    if (touchesSections && ambiguousTrackId !== undefined) {
        return { status: 'invalid', reason: `EX-03 track role is ambiguous: ${ambiguousTrackId}` };
    }
    if (sourceRegions.length === 0) {
        return { status: 'protected', layer: { id: layer.id, name: layer.name } };
    }
    const crossesSource = sourceRegions.some(
        (region) => region.startBeat < sourceSection.startBeat || region.endBeat > sourceSection.endBeat
    );
    if (crossesSource) {
        return { status: 'invalid', reason: `EX-03 source region crosses Chorus One: ${layer.id}` };
    }

    if (!layer.affectedTrackIds.some((trackId) => bassTrackIds.has(trackId))) {
        return { status: 'protected', layer: { id: layer.id, name: layer.name } };
    }
    const bassOnly =
        layer.affectedTrackIds.length > 0 && layer.affectedTrackIds.every((trackId) => bassTrackIds.has(trackId));
    const copyable = bassOnly && layer.enabled && Number.isFinite(layer.mix) && layer.mix > 0;
    if (!copyable) {
        return {
            status: 'invalid',
            reason: `EX-03 bass processing layer is not independently copyable: ${layer.id}`,
        };
    }

    return projectLayerTargetRegions({ layer, sourceRegions, targetSection, delta });
}

function collectBassProcessingEntries(input: {
    context: ProjectContext;
    bassTrackIds: ReadonlySet<string>;
    sourceSection: ProjectContextSection;
    targetSection: ProjectContextSection;
}):
    | { status: 'invalid'; reason: string }
    | { status: 'ok'; entries: BassProcessingCopyPlanEntry[]; protectedLayers: Array<{ id: string; name: string }> } {
    const { context, bassTrackIds, sourceSection, targetSection } = input;
    const delta = targetSection.startBeat - sourceSection.startBeat;
    const entries: BassProcessingCopyPlanEntry[] = [];
    const protectedLayers: Array<{ id: string; name: string }> = [];
    const tracksById = new Map(context.tracks.map((track) => [track.id, track]));

    for (const layer of context.adjustmentLayers ?? []) {
        const result = collectLayerEntries({
            layer,
            bassTrackIds,
            sourceSection,
            targetSection,
            delta,
            tracksById,
        });
        if (result.status === 'invalid') {
            return result;
        }
        if (result.status === 'protected') {
            protectedLayers.push(result.layer);
            continue;
        }
        entries.push(...result.entries);
    }
    return { status: 'ok', entries, protectedLayers };
}

function buildBassProcessingCapability(input: {
    baseRevision: string;
    sourceSection: ProjectContextSection;
    targetSection: ProjectContextSection;
    bassTracks: ProjectContextTrack[];
    entries: BassProcessingCopyPlanEntry[];
    protectedAutomationLanes: NonNullable<ProjectContext['automationLanes']>;
    protectedObjects: Array<{ id: string; name: string }>;
}): BassProcessingCopyCapability {
    return {
        schemaVersion: 1,
        baseRevision: input.baseRevision,
        actionType: 'addAdjustmentRegion',
        sourceSection: toSectionSummary(input.sourceSection),
        targetSection: toSectionSummary(input.targetSection),
        bassTracks: input.bassTracks.map((track) => ({ id: track.id, name: track.name })),
        sourceProcessing: input.entries.map((entry) => ({
            layerId: entry.layer.id,
            layerName: entry.layer.name,
            effectType: entry.layer.effectType,
            affectedTrackIds: [...entry.layer.affectedTrackIds],
            enabled: entry.layer.enabled,
            mix: entry.layer.mix,
            parameters: entry.layer.parameters.map(({ name, value, unit }) => ({ name, value, unit })),
            sourceRegion: structuredClone(entry.sourceRegion),
            targetRegion: structuredClone(entry.targetRegion),
        })),
        exactPlan: input.entries.map((entry) => ({ layerId: entry.layer.id, ...entry.targetRegion })),
        protectedAutomationLanes: input.protectedAutomationLanes.map((lane) => ({
            id: lane.id,
            trackId: lane.trackId,
            parameterId: lane.parameterId,
            name: lane.name,
            enabled: lane.enabled,
            points: lane.points.map((point) => structuredClone(point)),
        })),
        protectedObjectIds: input.protectedObjects.map((object) => object.id),
        constraints: {
            preserveSourceProcessing: true,
            preserveTargetDistortionAutomation: true,
            requireFreshConfirmation: true,
        },
    };
}

function findProtectedDistortionLanes(input: {
    context: ProjectContext;
    bassTracks: ProjectContextTrack[];
    bassTrackIds: ReadonlySet<string>;
    targetSection: ProjectContextSection;
}): NonNullable<ProjectContext['automationLanes']> | null {
    const distortionDeviceIds = new Set(
        input.bassTracks.flatMap((track) => track.devices.filter(isDistortionDevice).map((device) => device.id))
    );
    const lanes = (input.context.automationLanes ?? []).filter((lane) => {
        if (!input.bassTrackIds.has(lane.trackId)) {
            return false;
        }
        const deviceId = lane.parameterId.split(':', 1)[0];
        return deviceId !== undefined && distortionDeviceIds.has(deviceId);
    });
    const hasTargetPoint = lanes.some((lane) =>
        lane.points.some(
            (point) => point.beat >= input.targetSection.startBeat && point.beat <= input.targetSection.endBeat
        )
    );
    return lanes.length > 0 && hasTargetPoint ? lanes : null;
}

export function getBassProcessingCopyPromptScope(
    context: ProjectContext,
    baseRevision = 'unbound'
): BassProcessingCopyPromptScope {
    const sourceSection = findUniqueSection(context, 'Chorus One');
    const targetSection = findUniqueSection(context, 'Chorus Two');
    if (!sourceSection || !targetSection) {
        return { status: 'invalid', reason: 'EX-03 requires unique Chorus One and Chorus Two sections' };
    }
    const sourceDuration = sourceSection.endBeat - sourceSection.startBeat;
    const targetDuration = targetSection.endBeat - targetSection.startBeat;
    if (sourceDuration <= 0 || targetDuration !== sourceDuration) {
        return { status: 'invalid', reason: 'EX-03 requires equal positive source and target section durations' };
    }

    const bassTracks = context.tracks.filter(isBassTrack);
    if (bassTracks.length === 0) {
        return { status: 'invalid', reason: 'EX-03 requires at least one unambiguous bass track' };
    }
    if (bassTracks.some((track) => track.frozen === true)) {
        return { status: 'invalid', reason: 'EX-03 bass targets must be unfrozen' };
    }
    const bassTrackIds = new Set(bassTracks.map((track) => track.id));
    const collected = collectBassProcessingEntries({ context, bassTrackIds, sourceSection, targetSection });
    if (collected.status === 'invalid') {
        return collected;
    }
    const { entries, protectedLayers } = collected;
    if (entries.length === 0) {
        return { status: 'invalid', reason: 'EX-03 found no section-bounded bass processing to copy' };
    }

    const protectedAutomationLanes = findProtectedDistortionLanes({
        context,
        bassTracks,
        bassTrackIds,
        targetSection,
    });
    if (!protectedAutomationLanes) {
        return { status: 'invalid', reason: 'EX-03 requires existing Chorus Two bass distortion automation' };
    }

    const targetedLayerIds = new Set(entries.map((entry) => entry.layer.id));
    const protectedObjects = [
        ...context.tracks
            .filter((track) => !bassTrackIds.has(track.id))
            .map((track) => ({ id: track.id, name: track.name })),
        ...protectedLayers.filter((layer) => !targetedLayerIds.has(layer.id)),
        ...protectedAutomationLanes.map((lane) => ({
            id: lane.id,
            name: `${lane.name}: ${lane.points
                .map((point) => `${String(point.beat)}→${String(point.value)} (${point.curve})`)
                .join(', ')}`,
        })),
    ];
    const capability = buildBassProcessingCapability({
        baseRevision,
        sourceSection,
        targetSection,
        bassTracks,
        entries,
        protectedAutomationLanes,
        protectedObjects,
    });
    return {
        status: 'request',
        capability,
        bassTracks,
        entries,
        protectedObjects,
        protectedAutomationLaneIds: protectedAutomationLanes.map((lane) => lane.id),
        sourceSection,
        targetSection,
    };
}
