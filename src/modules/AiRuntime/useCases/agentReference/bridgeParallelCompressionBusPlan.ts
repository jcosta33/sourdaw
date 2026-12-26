import { resolveSendLevelFields, SEND_LEVEL_LAW } from '#/utils/audioLevelLaw';

import { type ProjectContext } from '../../models/ProjectContext';
import { type RuntimeAction } from '../../models/RuntimeAction';
import { hasExactKeys } from '../../transformers/llmActionStrategies/bridgeArgumentGuards';
import { type ToolCallResult } from '../../transformers/toolCallParser';

import { type BatchLocalActionIdentity } from '../batchBindings/BatchLocalActionIdentity';
import {
    BATCH_LOCAL_BINDING_PATTERN,
    GENERATED_BATCH_LOCAL_ID_PREFIXES,
} from '../batchBindings/batchLocalBindingProducers';
import { getBestAgentReferenceNameRanges } from './getBestAgentReferenceNameRanges';
import { normalizePromptText } from './groundingStrategies/normalizePromptText';

const BUS_NAME = 'Parallel Compression';
const COMPRESSOR_TYPE = 'builtin-compressor';
const REQUEST_PREFIX = /^\s*(?:create|add|make)\s+a\s+parallel[- ]compression\s+bus\s+fed\s+post[- ]fader\s+from\s+/iu;
const SEND_SPECIFICATION = /^(?<source>.+?)\s+at\s+(?<level>-?\d+(?:\.\d+)?)\s*dB[.!]?\s*$/iu;

type UnadmittedRequest = { status: 'none' } | { status: 'rejected'; reason: string };
type Request = UnadmittedRequest | { status: 'resolved'; sourceId: string; levelDb: number };
type Plan =
    | UnadmittedRequest
    | { status: 'accepted'; actions: RuntimeAction[]; identities: BatchLocalActionIdentity[]; sourceId: string };

function readParallelBusBinding(createBus: ToolCallResult | undefined): string | null {
    if (createBus?.name !== 'createBus') {
        return null;
    }
    const { binding, name } = createBus.arguments;
    if (
        typeof binding !== 'string' ||
        !BATCH_LOCAL_BINDING_PATTERN.test(binding) ||
        name !== BUS_NAME ||
        !hasExactKeys(createBus.arguments, ['binding', 'name'])
    ) {
        return null;
    }
    return binding;
}

function matchesPostFaderSend(
    send: Record<string, unknown>,
    destination: string,
    { sourceId, levelDb }: { sourceId: string; levelDb: number }
): boolean {
    const sendKeys = ['trackId', 'busId', 'levelDb'];
    const isPostFaderSend =
        hasExactKeys(send, sendKeys) || (send.preFader === false && hasExactKeys(send, [...sendKeys, 'preFader']));
    return isPostFaderSend && send.trackId === sourceId && send.busId === destination && send.levelDb === levelDb;
}

function hasExactRecipe(calls: readonly ToolCallResult[], request: { sourceId: string; levelDb: number }): boolean {
    const [createBus, ...effects] = calls;
    const binding = readParallelBusBinding(createBus);
    const addDevice = effects.find((call) => call.name === 'addDevice');
    const addSend = effects.find((call) => call.name === 'addSend');
    if (effects.length !== 2 || binding === null || !addDevice || !addSend) {
        return false;
    }
    const destination = `$${binding}`;
    return (
        addDevice.arguments.trackId === destination &&
        addDevice.arguments.deviceType === COMPRESSOR_TYPE &&
        hasExactKeys(addDevice.arguments, ['trackId', 'deviceType']) &&
        matchesPostFaderSend(addSend.arguments, destination, request)
    );
}

function resolveEditableSourceBus(source: string, context: ProjectContext): string | null {
    const sourceReadings = new Set([source, source.replace(/^the\s+/iu, '')]);
    const ids = new Set(
        [...sourceReadings].flatMap((reading) =>
            getBestAgentReferenceNameRanges(reading, context.tracks, 'exact')
                .filter(({ start, end }) => start === 0 && end === reading.length)
                .map(({ id }) => id)
        )
    );
    if (ids.size !== 1) {
        return null;
    }
    const bus = context.tracks.find((track) => ids.has(track.id));
    if (bus?.kind !== 'bus' || bus.frozen === true || bus.clips.some((clip) => clip.locked === true)) {
        return null;
    }
    return bus.id;
}

function readRequest(prompt: string, context: ProjectContext): Request {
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
    const sourceId = resolveEditableSourceBus(groups.source, context);
    if (sourceId === null) {
        return { status: 'rejected', reason: 'Parallel compression requires one named, editable source bus.' };
    }
    const levelDb = Number(groups.level);
    if (!resolveSendLevelFields({ levelDb }, SEND_LEVEL_LAW.unity).ok) {
        return { status: 'rejected', reason: 'The parallel compression send level is outside the supported range.' };
    }
    return { status: 'resolved', sourceId, levelDb };
}

/** A literal request for parallel compression states one complete routing recipe, including its processing. */
export function bridgeParallelCompressionBusPlan(input: {
    calls: readonly ToolCallResult[];
    context: ProjectContext;
    prompt: string;
    literal: boolean;
}): Plan {
    const { calls, context, prompt, literal } = input;
    const request = readRequest(prompt, context);
    if (request.status !== 'resolved') {
        return request;
    }
    if (context.tracks.some((track) => normalizePromptText(track.name) === normalizePromptText(BUS_NAME))) {
        return { status: 'rejected', reason: 'The Parallel Compression bus name is already in use.' };
    }
    if (!(context.availableDeviceTypes ?? []).some((device) => device.id === COMPRESSOR_TYPE)) {
        return { status: 'rejected', reason: 'Parallel compression requires the built-in Compressor device.' };
    }
    if (!literal || !hasExactRecipe(calls, request)) {
        return {
            status: 'rejected',
            reason: 'Provider plan must create the parallel bus, insert its compressor, and add the stated post-fader send.',
        };
    }

    const busId = `${GENERATED_BATCH_LOCAL_ID_PREFIXES.createBus}${crypto.randomUUID()}`;
    const deviceId = `${GENERATED_BATCH_LOCAL_ID_PREFIXES.addDevice}${crypto.randomUUID()}`;
    const { sourceId, levelDb } = request;
    return {
        status: 'accepted',
        actions: [
            { type: 'createBus', payload: { name: BUS_NAME } },
            { type: 'addDevice', payload: { trackId: busId, deviceType: COMPRESSOR_TYPE } },
            {
                type: 'addSend',
                payload: { trackId: sourceId, busId, levelDb, preFader: false, expectedAbsent: true },
            },
        ],
        identities: [
            { actionType: 'createBus', actionOrdinal: 0, busId, expectedAbsentTrackNames: [BUS_NAME], initialGain: 1 },
            { actionType: 'addDevice', actionOrdinal: 0, deviceId },
        ],
        sourceId,
    };
}
