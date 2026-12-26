import { getPluginById, isReverbDeviceType } from '#/modules/Arrangement/useCases';
import { getDeviceChainTailSeconds } from '#/modules/AudioEngine/useCases';

import { type BackingVocalPlateCapability } from '../../models/BackingVocalPlateCapability';
import { type ProjectContext, type ProjectContextSection, type ProjectContextTrack } from '../../models/ProjectContext';

import { resolveAvailableCharacterDevice } from './resolveAvailableCharacterDevice';

const BUS_NAME = 'Backing Vocal Plate';
const BUS_BINDING = 'backing-vocal-plate';
const FILTER_DEVICE_TYPE = 'builtin-filter';
const PLATE_CHARACTER = 'plate';
const SEND_LEVEL_DB = -18;
const SEND_LEVEL = 10 ** (SEND_LEVEL_DB / 20);
const AUTOMATION_TAIL_BARS = 4;
const AUTOMATION_TARGET_LEVEL_DB = -10;
const RENDER_SAMPLE_RATE = 44_100;

type BackingVocalPlatePromptScope =
    | { status: 'invalid'; reason: string }
    | {
          status: 'request';
          capability: BackingVocalPlateCapability;
          backingVocals: ProjectContextTrack[];
          chorusSections: ProjectContextSection[];
          protectedObjects: Array<{ id: string; name: string }>;
      };

function normalizeText(value: string): string {
    return value
        .toLocaleLowerCase()
        .replaceAll(/[^\p{L}\p{N}]+/gu, ' ')
        .trim();
}

function isBackingVocal(track: ProjectContextTrack): boolean {
    if (track.kind !== 'audio' && track.kind !== 'midi') {
        return false;
    }
    const name = normalizeText(track.name);
    return /^(?:(?:backing|background|bg) (?:vocal|vocals|vox)|bgv|bvs?|bv)(?: (?:high|low|mid|left|right|l|r|double|doublet|[0-9]+))*$/u.test(
        name
    );
}

function isLeadVocal(track: ProjectContextTrack): boolean {
    if (track.kind !== 'audio' && track.kind !== 'midi') {
        return false;
    }
    return /^(?:lead (?:vocal|vocals|vox))(?: (?:main|double|left|right|l|r|[0-9]+))*$/u.test(
        normalizeText(track.name)
    );
}

function hasAmbiguousVocalRole(track: ProjectContextTrack): boolean {
    if (track.kind !== 'audio' && track.kind !== 'midi') {
        return false;
    }
    return /\b(?:vocal|vocals|vox|bgv|bvs?|bv)\b/u.test(normalizeText(track.name));
}

function classifyChorusSection(section: ProjectContextSection): 'chorus' | 'not-chorus' | 'ambiguous' {
    const normalizedName = normalizeText(section.name);
    const tokens = normalizedName.split(' ').filter(Boolean);
    const chorusIndexes = tokens.flatMap((token, index) => (token === 'chorus' ? [index] : []));
    if (chorusIndexes.length === 0) {
        return normalizedName.includes('chorus') ? 'ambiguous' : 'not-chorus';
    }
    if (chorusIndexes.length > 1) {
        return 'ambiguous';
    }
    const chorusIndex = chorusIndexes[0];
    const prefix = chorusIndex === undefined ? undefined : tokens[chorusIndex - 1];
    if (prefix === 'pre' || prefix === 'post') {
        return 'not-chorus';
    }
    return 'chorus';
}

function isReverbDevice(device: ProjectContextTrack['devices'][number]): boolean {
    return isReverbDeviceType(device.type);
}

function getProtectedObjects(context: ProjectContext, backingVocals: readonly ProjectContextTrack[]) {
    const backingIds = new Set(backingVocals.map((track) => track.id));
    const protections: Array<{ id: string; name: string }> = [];
    for (const track of context.tracks) {
        if (!backingIds.has(track.id)) {
            protections.push({ id: track.id, name: track.name });
        }
        for (const device of track.devices) {
            if (!backingIds.has(track.id) || !isReverbDevice(device)) {
                protections.push({
                    id: device.id,
                    name: `${track.name} ${device.name ?? device.type}`,
                });
            }
        }
        for (const clip of track.clips) {
            protections.push({ id: clip.id, name: `${track.name} ${clip.name}` });
        }
    }
    return protections;
}

function getPlateRenderTailSeconds(plateDeviceType: string): number | null {
    const descriptor = getPluginById(plateDeviceType);
    if (!descriptor?.tail) {
        return null;
    }
    const parameterValues = Object.fromEntries(
        descriptor.parameters.map((parameter) => [parameter.id, parameter.defaultValue])
    );
    const estimate = getDeviceChainTailSeconds({
        devices: [
            {
                id: 'planned-backing-vocal-plate',
                type: descriptor.id,
                parameterValues,
                bypassed: false,
            },
        ],
        tailForDeviceType: (deviceType) => getPluginById(deviceType)?.tail,
        hostedTailSamplesByInstanceId: {},
        engineSampleRate: null,
    });
    return Number.isFinite(estimate.seconds) && estimate.seconds > 0 ? estimate.seconds : null;
}

function buildBackingVocalPlateCapability(input: {
    baseRevision: string;
    backingVocals: ProjectContextTrack[];
    chorusSections: NonNullable<ProjectContext['sections']>;
    protectedObjects: Array<{ id: string; name: string }>;
    removableReverbs: Array<{ track: ProjectContextTrack; device: ProjectContextTrack['devices'][number] }>;
    plateDeviceType: string;
    automationLengthBeats: number;
    renderTailSeconds: number;
}): BackingVocalPlateCapability {
    const sectionIds = input.chorusSections.map((section) => section.id);
    const trackIds = input.backingVocals.map((track) => track.id);
    const orderedToolPlan: BackingVocalPlateCapability['orderedToolPlan'] = [
        ...input.removableReverbs.map(({ device }) => ({ name: 'removeDevice', arguments: { deviceId: device.id } })),
        { name: 'createBus', arguments: { name: BUS_NAME, binding: BUS_BINDING } },
        { name: 'addDevice', arguments: { trackId: `$${BUS_BINDING}`, deviceType: FILTER_DEVICE_TYPE } },
        { name: 'addDevice', arguments: { trackId: `$${BUS_BINDING}`, deviceType: input.plateDeviceType } },
        ...trackIds.map((trackId) => ({
            name: 'addSend',
            arguments: { trackId, busId: `$${BUS_BINDING}`, level: SEND_LEVEL, preFader: false },
        })),
        ...trackIds.flatMap((trackId) =>
            input.chorusSections.map((section) => ({
                name: 'automateParameterRange',
                arguments: {
                    trackId,
                    parameterId: `send:$${BUS_BINDING}`,
                    range: { startBeat: section.endBeat - input.automationLengthBeats, endBeat: section.endBeat },
                    valueDb: AUTOMATION_TARGET_LEVEL_DB,
                    rampIn: input.automationLengthBeats,
                },
            }))
        ),
        { name: 'renderProjectSections', arguments: { sectionIds } },
    ];
    return {
        schemaVersion: 1,
        baseRevision: input.baseRevision,
        backingVocals: input.backingVocals.map((track) => ({
            trackId: track.id,
            trackName: track.name,
            removableReverbDeviceIds: track.devices.filter(isReverbDevice).map((device) => device.id),
        })),
        protectedObjects: input.protectedObjects,
        chorusSections: input.chorusSections.map((section) => ({
            sectionId: section.id,
            sectionName: section.name,
            startBeat: section.startBeat,
            endBeat: section.endBeat,
            automationStartBeat: section.endBeat - input.automationLengthBeats,
        })),
        fixedValues: {
            busName: BUS_NAME,
            filterDeviceType: FILTER_DEVICE_TYPE,
            filterType: 1,
            highPassHz: 250,
            plateDeviceType: input.plateDeviceType,
            sendLevelDb: SEND_LEVEL_DB,
            sendLevel: SEND_LEVEL,
            sendPreFader: false,
            automationTailBars: AUTOMATION_TAIL_BARS,
            automationTargetLevelDb: AUTOMATION_TARGET_LEVEL_DB,
            renderSampleRate: RENDER_SAMPLE_RATE,
            renderTailSeconds: input.renderTailSeconds,
        },
        orderedToolPlan,
    };
}

function resolveBackingVocalPlateDevices(
    context: ProjectContext
): { status: 'invalid'; reason: string } | { status: 'ok'; plateDeviceType: string; renderTailSeconds: number } {
    const availableDeviceTypes = new Set((context.availableDeviceTypes ?? []).map((device) => device.id));
    if (!availableDeviceTypes.has(FILTER_DEVICE_TYPE)) {
        return { status: 'invalid', reason: 'EX-01 requires the built-in Filter device' };
    }
    const plateDevice = resolveAvailableCharacterDevice(PLATE_CHARACTER);
    if (plateDevice.status === 'unresolved') {
        return { status: 'invalid', reason: `EX-01 requires an available plate reverb: ${plateDevice.reason}` };
    }
    const plateDeviceType = plateDevice.deviceType;
    if (!availableDeviceTypes.has(plateDeviceType)) {
        return { status: 'invalid', reason: `EX-01 plate reverb ${plateDeviceType} is not in the planner catalogue` };
    }
    const renderTailSeconds = getPlateRenderTailSeconds(plateDeviceType);
    if (renderTailSeconds === null) {
        return { status: 'invalid', reason: `EX-01 requires a bounded render-tail declaration for ${plateDeviceType}` };
    }
    return { status: 'ok', plateDeviceType, renderTailSeconds };
}

function resolveBackingVocalChorusSections(
    context: ProjectContext,
    automationLengthBeats: number
): { status: 'invalid'; reason: string } | { status: 'ok'; chorusSections: NonNullable<ProjectContext['sections']> } {
    const sectionClassifications = (context.sections ?? []).map((section) => ({
        classification: classifyChorusSection(section),
        section,
    }));
    const ambiguousChorusSections = sectionClassifications.filter(
        ({ classification }) => classification === 'ambiguous'
    );
    if (ambiguousChorusSections.length > 0) {
        return {
            status: 'invalid',
            reason: `EX-01 found unclassified chorus-like sections: ${ambiguousChorusSections
                .map(({ section }) => section.name)
                .join(', ')}`,
        };
    }
    const classifiedChoruses = sectionClassifications.filter(({ classification }) => classification === 'chorus');
    const chorusSections = classifiedChoruses
        .map(({ section }) => section)
        .toSorted((left, right) => left.startBeat - right.startBeat || left.id.localeCompare(right.id));
    if (
        chorusSections.length === 0 ||
        chorusSections.some(
            (section) =>
                !Number.isFinite(section.startBeat) || section.endBeat - section.startBeat < automationLengthBeats
        )
    ) {
        return { status: 'invalid', reason: 'EX-01 requires every chorus to span at least four complete bars' };
    }
    return { status: 'ok', chorusSections };
}

export function getBackingVocalPlatePromptScope(
    context: ProjectContext,
    baseRevision = 'unbound'
): BackingVocalPlatePromptScope {
    const backingVocals = context.tracks.filter(isBackingVocal);
    const leadVocals = context.tracks.filter(isLeadVocal);
    const ambiguousVocals = context.tracks.filter(
        (track) => hasAmbiguousVocalRole(track) && !isBackingVocal(track) && !isLeadVocal(track)
    );
    if (backingVocals.length === 0) {
        return { status: 'invalid', reason: 'EX-01 requires at least one unambiguous backing-vocal track' };
    }
    if (leadVocals.length === 0) {
        return { status: 'invalid', reason: 'EX-01 requires at least one unambiguous protected lead vocal' };
    }
    if (ambiguousVocals.length > 0) {
        return {
            status: 'invalid',
            reason: `EX-01 found ambiguous vocal roles: ${ambiguousVocals.map((track) => track.name).join(', ')}`,
        };
    }
    if (backingVocals.some((track) => track.frozen === true || track.automationMode === 'off')) {
        return { status: 'invalid', reason: 'EX-01 backing vocals must be unfrozen and automation-enabled' };
    }
    if (context.tracks.some((track) => normalizeText(track.name) === normalizeText(BUS_NAME))) {
        return { status: 'invalid', reason: `EX-01 bus name is already in use: ${BUS_NAME}` };
    }
    const devices = resolveBackingVocalPlateDevices(context);
    if (devices.status === 'invalid') {
        return devices;
    }
    const [numerator, denominator] = context.timeSignature;
    const automationLengthBeats = numerator * (4 / denominator) * AUTOMATION_TAIL_BARS;
    if (!Number.isFinite(automationLengthBeats) || automationLengthBeats <= 0) {
        return { status: 'invalid', reason: 'EX-01 requires one finite positive project time signature' };
    }
    const sections = resolveBackingVocalChorusSections(context, automationLengthBeats);
    if (sections.status === 'invalid') {
        return sections;
    }
    const removableReverbs = backingVocals.flatMap((track) =>
        track.devices.filter(isReverbDevice).map((device) => ({ track, device }))
    );
    if (removableReverbs.length === 0) {
        return { status: 'invalid', reason: 'EX-01 found no backing-vocal reverb device to remove' };
    }
    const protectedObjects = getProtectedObjects(context, backingVocals);
    const capability = buildBackingVocalPlateCapability({
        baseRevision,
        backingVocals,
        chorusSections: sections.chorusSections,
        protectedObjects,
        removableReverbs,
        plateDeviceType: devices.plateDeviceType,
        automationLengthBeats,
        renderTailSeconds: devices.renderTailSeconds,
    });
    return { status: 'request', capability, backingVocals, chorusSections: sections.chorusSections, protectedObjects };
}
