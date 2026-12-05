import { resolveSendLevelFields, SEND_LEVEL_LAW } from '#/utils/audioLevelLaw';

import { type ProjectContext } from '../../models/ProjectContext';
import { type RuntimeAction } from '../../models/RuntimeAction';
import { hasExactKeys } from '../../transformers/llmActionStrategies/bridgeArgumentGuards';
import { type ToolCallResult } from '../../transformers/toolCallParser';

import { BATCH_LOCAL_BINDING_PATTERN, GENERATED_BATCH_LOCAL_ID_PREFIXES } from './batchLocalBindingProducers';
import { type BatchLocalActionIdentity } from './BatchLocalActionIdentity';
import { getBestAgentReferenceNameRanges } from './getBestAgentReferenceNameRanges';
import { normalizePromptText } from './groundingStrategies/normalizePromptText';

const BUS_NAME = 'Parallel Compression';
const COMPRESSOR_TYPE = 'builtin-compressor';
const REQUEST_PREFIX = /^\s*(?:create|add|make)\s+a\s+parallel[- ]compression\s+bus\s+fed\s+post[- ]fader\s+from\s+/iu;
const SEND_SPECIFICATION = /^(?<source>.+?)\s+at\s+(?<level>-?\d+(?:\.\d+)?)\s*dB[.!]?\s*$/iu;

type Plan =
    | { status: 'none' }
    | { status: 'rejected'; reason: string }
    | { status: 'accepted'; actions: RuntimeAction[]; identities: BatchLocalActionIdentity[]; sourceId: string };

function hasExactRecipe(calls: readonly ToolCallResult[], sourceId: string, levelDb: number): boolean {
    const [createBus, ...effects] = calls;
    const addDevice = effects.find((call) => call.name === 'addDevice');
    const addSend = effects.find((call) => call.name === 'addSend');
    if (effects.length !== 2 || createBus?.name !== 'createBus' || !addDevice || !addSend) {
        return false;
    }
    const { binding, name } = createBus.arguments;
    if (
        typeof binding !== 'string' ||
        !BATCH_LOCAL_BINDING_PATTERN.test(binding) ||
        name !== BUS_NAME ||
        !hasExactKeys(createBus.arguments, ['binding', 'name'])
    ) {
        return false;
    }
    const destination = `$${binding}`;
    return (
        addDevice.arguments.trackId === destination &&
        addDevice.arguments.deviceType === COMPRESSOR_TYPE &&
        hasExactKeys(addDevice.arguments, ['trackId', 'deviceType']) &&
        addSend.arguments.trackId === sourceId &&
        addSend.arguments.busId === destination &&
        addSend.arguments.levelDb === levelDb &&
        hasExactKeys(addSend.arguments, ['trackId', 'busId', 'levelDb'])
    );
}

function resolveSource(source: string, context: ProjectContext): ProjectContext['tracks'][number] | undefined {
    const sourceReadings = new Set([source, source.replace(/^the\s+/iu, '')]);
    const ids = new Set(
        [...sourceReadings].flatMap((reading) =>
            getBestAgentReferenceNameRanges(reading, context.tracks, 'exact')
                .filter(({ start, end }) => start === 0 && end === reading.length)
                .map(({ id }) => id)
        )
    );
    return ids.size === 1 ? context.tracks.find((track) => ids.has(track.id)) : undefined;
}

/** A literal request for parallel compression states one complete routing recipe, including its processing. */
export function bridgeParallelCompressionBusPlan(input: {
    calls: readonly ToolCallResult[];
    context: ProjectContext;
    prompt: string;
    literal: boolean;
}): Plan {
    const { calls, context, prompt, literal } = input;
    const prefix = REQUEST_PREFIX.exec(prompt)?.[0];
    if (prefix === undefined) {
        return { status: 'none' };
    }
    const groups = SEND_SPECIFICATION.exec(prompt.slice(prefix.length))?.groups;
    if (groups?.source === undefined || groups.level === undefined) {
        return {
            status: 'rejected',
            reason: 'The parallel compression request needs one source and an exact send level.',
        };
    }
    const source = resolveSource(groups.source, context);
    if (source?.kind !== 'bus' || source.frozen === true || source.clips.some((clip) => clip.locked === true)) {
        return { status: 'rejected', reason: 'Parallel compression requires one named, editable source bus.' };
    }
    if (context.tracks.some((track) => normalizePromptText(track.name) === normalizePromptText(BUS_NAME))) {
        return { status: 'rejected', reason: 'The Parallel Compression bus name is already in use.' };
    }
    if (!(context.availableDeviceTypes ?? []).some((device) => device.id === COMPRESSOR_TYPE)) {
        return { status: 'rejected', reason: 'Parallel compression requires the built-in Compressor device.' };
    }
    const levelDb = Number(groups.level);
    const level = resolveSendLevelFields({ levelDb }, SEND_LEVEL_LAW.unity);
    if (!literal || !level.ok || !hasExactRecipe(calls, source.id, levelDb)) {
        return {
            status: 'rejected',
            reason: 'Provider plan must create the parallel bus, insert its compressor, and add the stated post-fader send.',
        };
    }

    const busId = `${GENERATED_BATCH_LOCAL_ID_PREFIXES.createBus}${crypto.randomUUID()}`;
    const deviceId = `${GENERATED_BATCH_LOCAL_ID_PREFIXES.addDevice}${crypto.randomUUID()}`;
    return {
        status: 'accepted',
        actions: [
            { type: 'createBus', payload: { name: BUS_NAME } },
            { type: 'addDevice', payload: { trackId: busId, deviceType: COMPRESSOR_TYPE } },
            {
                type: 'addSend',
                payload: { trackId: source.id, busId, levelDb, preFader: false, expectedAbsent: true },
            },
        ],
        identities: [
            { actionType: 'createBus', actionOrdinal: 0, busId, expectedAbsentTrackNames: [BUS_NAME], initialGain: 1 },
            { actionType: 'addDevice', actionOrdinal: 0, deviceId },
        ],
        sourceId: source.id,
    };
}
