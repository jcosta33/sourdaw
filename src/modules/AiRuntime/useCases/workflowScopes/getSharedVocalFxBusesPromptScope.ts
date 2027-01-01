import { getPluginById } from '#/modules/Arrangement/useCases';

import {
    type ProjectContext,
    type ProjectContextDevice,
    type ProjectContextDeviceParameter,
    type ProjectContextTrack,
} from '../../models/ProjectContext';
import {
    type SharedVocalFxBusesCapability,
    type SharedVocalFxEffectGroup,
} from '../../models/SharedVocalFxBusesCapability';
import { formatContextTrackName } from '../plannedActionDescriptions/formatContextTrackName';

const EFFECT_CONFIG = {
    delay: {
        binding: 'vocal-delay',
        busName: 'Vocal Delay',
        deviceType: 'builtin-delay',
        mixParameterId: 'delay-mix',
    },
    reverb: {
        binding: 'vocal-reverb',
        busName: 'Vocal Reverb',
        deviceType: 'builtin-reverb',
        mixParameterId: 'rev-mix',
    },
} as const;

type EffectKind = keyof typeof EFFECT_CONFIG;

type EffectSource = {
    track: ProjectContextTrack;
    device: ProjectContextDevice;
    parameters: ProjectContextDeviceParameter[];
};

export type SharedVocalFxBusesPromptScope =
    | { status: 'invalid'; reason: string }
    | {
          status: 'request';
          capability: SharedVocalFxBusesCapability;
          protectedObjects: Array<{ id: string; name: string }>;
      };

function normalizeText(value: string): string {
    return value
        .toLocaleLowerCase()
        .replaceAll(/[^\p{L}\p{N}]+/gu, ' ')
        .trim();
}

function isVocalTrack(track: ProjectContextTrack): boolean {
    if (track.kind !== 'audio' && track.kind !== 'midi') {
        return false;
    }
    const name = normalizeText(track.name);
    return /^(?:(?:(?:lead|main|backing|background|bg|harmony|stacked|double|doubled) )?(?:vocal|vocals|vox)(?: (?:lead|main|backing|background|bg|harmony|high|low|mid|left|right|l|r|double|doubled|stack|stacked|[0-9]+))*|(?:bgv|bvs?|bv)(?: (?:high|low|mid|left|right|l|r|double|doubled|[0-9]+))*)$/u.test(
        name
    );
}

function isVocalLikeTrack(track: ProjectContextTrack): boolean {
    if (track.kind !== 'audio' && track.kind !== 'midi') {
        return false;
    }
    return /\b(?:vocal|vocals|vox|bgv|bvs?|bv)\b/u.test(normalizeText(track.name));
}

function classifySupportedEffect(device: ProjectContextDevice): EffectKind | null {
    if (device.type === EFFECT_CONFIG.delay.deviceType) {
        return 'delay';
    }
    if (device.type === EFFECT_CONFIG.reverb.deviceType) {
        return 'reverb';
    }
    return null;
}

function looksLikeDelayOrReverb(device: ProjectContextDevice): boolean {
    const descriptorName = getPluginById(device.type)?.name ?? '';
    const name = normalizeText(`${device.type} ${device.name ?? ''} ${descriptorName}`);
    return /\b(?:delay|echo|reverb|verb|plate|room|hall|chamber)\b/u.test(name);
}

function getCompleteParameters(device: ProjectContextDevice): ProjectContextDeviceParameter[] | null {
    const descriptor = getPluginById(device.type);
    if (!descriptor) {
        return null;
    }
    const parameters: ProjectContextDeviceParameter[] = [];
    for (const descriptorParameter of descriptor.parameters) {
        const parameter = device.parameters?.find((candidate) => candidate.id === descriptorParameter.id);
        if (
            !parameter ||
            !Number.isFinite(parameter.value) ||
            parameter.value < descriptorParameter.minValue ||
            parameter.value > descriptorParameter.maxValue
        ) {
            return null;
        }
        parameters.push(parameter);
    }
    return parameters;
}

function collectEffectSources(vocalTracks: readonly ProjectContextTrack[]): {
    sources: EffectSource[];
    unsupportedNames: string[];
} {
    const sources: EffectSource[] = [];
    const unsupportedNames: string[] = [];
    for (const track of vocalTracks) {
        for (const device of track.devices) {
            const kind = classifySupportedEffect(device);
            if (kind === null) {
                if (looksLikeDelayOrReverb(device)) {
                    unsupportedNames.push(`${track.name} ${device.name ?? device.type}`);
                }
                continue;
            }
            const parameters = getCompleteParameters(device);
            if (parameters === null || device.bypassed) {
                unsupportedNames.push(`${track.name} ${device.name ?? device.type}`);
                continue;
            }
            sources.push({ track, device, parameters });
        }
    }
    return { sources, unsupportedNames };
}

function projectEffectGroupSources(
    sources: readonly EffectSource[],
    mixParameterId: string
): SharedVocalFxEffectGroup['sources'] | null {
    const projected: SharedVocalFxEffectGroup['sources'] = [];
    for (const source of sources) {
        const mix = source.parameters.find((parameter) => parameter.id === mixParameterId);
        if (!mix || !Number.isFinite(mix.value) || mix.value < 0 || mix.value > 0.5) {
            return null;
        }
        const dryScale = 1 - mix.value;
        const targetGain = source.track.gain * dryScale;
        const sendLevel = mix.value / dryScale;
        if (!Number.isFinite(targetGain) || !Number.isFinite(sendLevel) || sendLevel < 0 || sendLevel > 1) {
            return null;
        }
        projected.push({
            trackId: source.track.id,
            trackName: source.track.name,
            deviceId: source.device.id,
            deviceName: source.device.name ?? source.device.type,
            originalGain: source.track.gain,
            targetGain,
            originalMix: mix.value,
            sendLevel,
            preFader: false as const,
        });
    }
    return projected;
}

function buildEffectGroup(kind: EffectKind, allSources: readonly EffectSource[]): SharedVocalFxEffectGroup | null {
    const config = EFFECT_CONFIG[kind];
    const sources = allSources.filter((source) => classifySupportedEffect(source.device) === kind);
    if (sources.length < 2) {
        return null;
    }
    if (
        sources.some(
            (source, index) =>
                sources.findIndex(
                    (candidate) =>
                        candidate.track.id === source.track.id && candidate.device.type === source.device.type
                ) !== index
        )
    ) {
        return null;
    }
    const referenceParameters = sources[0]?.parameters;
    if (!referenceParameters) {
        return null;
    }
    const referenceShared = referenceParameters.filter((parameter) => parameter.id !== config.mixParameterId);
    const haveSharedConfiguration = sources.every((source) => {
        const shared = source.parameters.filter((parameter) => parameter.id !== config.mixParameterId);
        return (
            shared.length === referenceShared.length &&
            shared.every((parameter, index) => {
                const referenceParameter = referenceShared[index];
                return (
                    referenceParameter !== undefined &&
                    parameter.id === referenceParameter.id &&
                    parameter.value === referenceParameter.value
                );
            })
        );
    });
    if (!haveSharedConfiguration) {
        return null;
    }
    const projectedSources = projectEffectGroupSources(sources, config.mixParameterId);
    if (projectedSources === null) {
        return null;
    }
    return {
        kind,
        busName: config.busName,
        binding: config.binding,
        deviceType: config.deviceType,
        mixParameterId: config.mixParameterId,
        sharedParameterValues: referenceShared.map((parameter) => ({
            parameterId: parameter.id,
            parameterName: parameter.name,
            value: parameter.value,
            unit: parameter.unit,
        })),
        sources: projectedSources,
    };
}

function resolveTrackOutputName(outputId: string | undefined, context: ProjectContext): string {
    if (!outputId || outputId === 'master') {
        return 'master';
    }
    return formatContextTrackName(outputId, context) ?? 'output';
}

function collectTrackProtections(
    track: ProjectContextTrack,
    context: ProjectContext,
    isVocal: boolean,
    removedDeviceIds: ReadonlySet<string>
): Array<{ id: string; name: string }> {
    const trackName = formatContextTrackName(track.id, context) ?? track.name;
    const outputName = resolveTrackOutputName(track.outputId, context);
    let entries: Array<{ id: string; name: string }>;
    if (isVocal) {
        entries = [
            { id: `${track.id}:pan`, name: `${trackName} pan ${String(track.pan)}` },
            { id: `${track.id}:output`, name: `${trackName} output ${outputName}` },
            { id: `${track.id}:mute`, name: `${trackName} muted ${String(track.muted)}` },
            { id: `${track.id}:solo`, name: `${trackName} soloed ${String(track.soloed)}` },
        ];
    } else {
        entries = [{ id: track.id, name: trackName }];
    }
    for (const device of track.devices) {
        if (!removedDeviceIds.has(device.id)) {
            entries.push({ id: device.id, name: `${trackName} ${device.name ?? device.type}` });
        }
    }
    for (const clip of track.clips) {
        entries.push({ id: clip.id, name: `${trackName} ${clip.name}` });
    }
    for (const send of track.sends ?? []) {
        const busName = formatContextTrackName(send.busId, context) ?? 'bus';
        entries.push({
            id: `${track.id}:send:${send.busId}`,
            name: `${trackName} send ${busName} level ${String(send.level)} ${send.preFader ? 'pre-fader' : 'post-fader'}`,
        });
    }
    return entries;
}

function getProtectedObjects(
    context: ProjectContext,
    vocalTracks: readonly ProjectContextTrack[],
    removedDeviceIds: ReadonlySet<string>
): Array<{ id: string; name: string }> {
    const vocalIds = new Set(vocalTracks.map((track) => track.id));
    const protections: Array<{ id: string; name: string }> = [
        { id: 'master:gain', name: `Master gain ${String(context.masterGain)}` },
    ];
    for (const track of context.tracks) {
        protections.push(...collectTrackProtections(track, context, vocalIds.has(track.id), removedDeviceIds));
    }
    for (const lane of context.automationLanes ?? []) {
        if (vocalIds.has(lane.trackId)) {
            protections.push({ id: lane.id, name: `${lane.name} automation` });
        }
    }
    return [...new Map(protections.map((protection) => [protection.id, protection])).values()];
}

function buildSharedVocalFxOrderedPlan(
    sources: ReturnType<typeof collectEffectSources>['sources'],
    delayGroup: NonNullable<ReturnType<typeof buildEffectGroup>>,
    reverbGroup: NonNullable<ReturnType<typeof buildEffectGroup>>
): SharedVocalFxBusesCapability['orderedToolPlan'] {
    return [
        ...sources.flatMap((source) => {
            const kind = classifySupportedEffect(source.device);
            const group = kind ? [delayGroup, reverbGroup].find((candidate) => candidate.kind === kind) : undefined;
            const projected = group?.sources.find((candidate) => candidate.deviceId === source.device.id);
            if (!projected) {
                return [];
            }
            return [
                { name: 'removeDevice', arguments: { deviceId: source.device.id } },
                { name: 'setTrackGain', arguments: { trackId: source.track.id, gain: projected.targetGain } },
            ];
        }),
        ...[delayGroup, reverbGroup].flatMap((group) => [
            { name: 'createBus', arguments: { name: group.busName, binding: group.binding } },
            { name: 'addDevice', arguments: { trackId: `$${group.binding}`, deviceType: group.deviceType } },
        ]),
        ...[delayGroup, reverbGroup].flatMap((group) =>
            group.sources.map((source) => ({
                name: 'addSend',
                arguments: {
                    trackId: source.trackId,
                    busId: `$${group.binding}`,
                    level: source.sendLevel,
                    preFader: source.preFader,
                },
            }))
        ),
    ];
}

function hasUnsafeVocalTopology(
    context: ProjectContext,
    vocalTracks: readonly ProjectContextTrack[],
    sources: ReturnType<typeof collectEffectSources>['sources']
): boolean {
    const sourceCountByTrack = new Map<string, number>();
    for (const source of sources) {
        sourceCountByTrack.set(source.track.id, (sourceCountByTrack.get(source.track.id) ?? 0) + 1);
    }
    const unsafeTrack = vocalTracks.some((track) => {
        const source = sources.find((candidate) => candidate.track.id === track.id);
        return (
            sourceCountByTrack.get(track.id) !== 1 ||
            track.devices.at(-1)?.id !== source?.device.id ||
            track.pan !== 0 ||
            track.outputId !== 'master' ||
            track.gain > 1 ||
            (track.vcaGroupId !== null && track.vcaGroupId !== undefined) ||
            (track.sends?.length ?? 0) > 0
        );
    });
    const hasVocalAutomation = (context.automationLanes ?? []).some((lane) =>
        vocalTracks.some((track) => track.id === lane.trackId)
    );
    return unsafeTrack || hasVocalAutomation;
}

function validateSharedVocalPrerequisites(
    context: ProjectContext
): { status: 'invalid'; reason: string } | { status: 'ok'; vocalTracks: ProjectContextTrack[] } {
    const vocalTracks = context.tracks.filter(isVocalTrack);
    const ambiguousVocals = context.tracks.filter((track) => isVocalLikeTrack(track) && !isVocalTrack(track));
    if (vocalTracks.length === 0) {
        return { status: 'invalid', reason: 'EX-08 requires at least one unambiguous vocal track' };
    }
    if (ambiguousVocals.length > 0) {
        return {
            status: 'invalid',
            reason: `EX-08 found ambiguous vocal tracks: ${ambiguousVocals.map((track) => track.name).join(', ')}`,
        };
    }
    if (vocalTracks.some((track) => track.frozen === true)) {
        return { status: 'invalid', reason: 'EX-08 vocal tracks must be unfrozen' };
    }
    const duplicateBus = context.tracks.find((track) =>
        Object.values(EFFECT_CONFIG).some((config) => normalizeText(track.name) === normalizeText(config.busName))
    );
    if (duplicateBus) {
        return { status: 'invalid', reason: `EX-08 shared-bus name is already in use: ${duplicateBus.name}` };
    }
    const availableDeviceTypes = new Set((context.availableDeviceTypes ?? []).map((device) => device.id));
    if (
        !availableDeviceTypes.has(EFFECT_CONFIG.delay.deviceType) ||
        !availableDeviceTypes.has(EFFECT_CONFIG.reverb.deviceType)
    ) {
        return { status: 'invalid', reason: 'EX-08 requires the built-in Delay and Reverb devices' };
    }
    return { status: 'ok', vocalTracks };
}

export function getSharedVocalFxBusesPromptScope(
    context: ProjectContext,
    baseRevision = 'unbound'
): SharedVocalFxBusesPromptScope {
    const prerequisites = validateSharedVocalPrerequisites(context);
    if (prerequisites.status === 'invalid') {
        return prerequisites;
    }
    const { vocalTracks } = prerequisites;
    const { sources, unsupportedNames } = collectEffectSources(vocalTracks);
    if (unsupportedNames.length > 0) {
        return {
            status: 'invalid',
            reason: `EX-08 cannot preserve unsupported, bypassed, or incomplete vocal effects: ${unsupportedNames.join(', ')}`,
        };
    }
    if (hasUnsafeVocalTopology(context, vocalTracks, sources)) {
        return {
            status: 'invalid',
            reason: 'EX-08 can preserve balance only for centered, non-VCA, unity-or-lower master-routed vocals with one tail effect and no existing sends or automation',
        };
    }
    const delayGroup = buildEffectGroup('delay', sources);
    const reverbGroup = buildEffectGroup('reverb', sources);
    if (!delayGroup || !reverbGroup) {
        return {
            status: 'invalid',
            reason: 'EX-08 requires one complete shared delay configuration and one complete shared reverb configuration',
        };
    }
    const removedDeviceIds = new Set(sources.map((source) => source.device.id));
    const protectedObjects = getProtectedObjects(context, vocalTracks, removedDeviceIds);
    return {
        status: 'request',
        protectedObjects,
        capability: {
            schemaVersion: 1,
            baseRevision,
            effectGroups: [delayGroup, reverbGroup],
            protectedObjects,
            orderedToolPlan: buildSharedVocalFxOrderedPlan(sources, delayGroup, reverbGroup),
        },
    };
}
