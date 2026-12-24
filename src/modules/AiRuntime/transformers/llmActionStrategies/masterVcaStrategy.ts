import { FADER_MAX_GAIN, type LevelArgument, TRACK_FADER_LAW } from '#/utils/audioLevelLaw';

import { type ProjectContext } from '../../models/ProjectContext';
import { type RuntimeAction, type RuntimeActionType } from '../../models/RuntimeAction';
import { type LlmActionRejection } from '../llmActionBridgeContracts';
import { type ToolCallResult } from '../toolCallParser';

import {
    describeLevelArgumentRefusal,
    hasExactKeys,
    readResolvedLevelArgument,
    rejection,
} from './bridgeArgumentGuards';
import { createLlmActionStrategyRegistry } from './createLlmActionStrategyRegistry';

/** The master level in the form the request stated, for the handler to resolve. */
function toMasterGainPayload(argument: LevelArgument) {
    if ('linear' in argument) {
        return { gain: argument.linear };
    }
    if ('absoluteDb' in argument) {
        return { gainDb: argument.absoluteDb };
    }
    return { deltaDb: argument.deltaDb };
}

export const masterVcaActionNames = ['setMasterGain', 'setTrackVca'] as const satisfies readonly Extract<
    RuntimeActionType,
    string
>[];

export type MasterVcaCallName = (typeof masterVcaActionNames)[number];

type MasterVcaStrategyInput = {
    call: ToolCallResult;
    context: ProjectContext;
    index: number;
};

type MasterVcaStrategy<Name extends MasterVcaCallName> = (
    input: MasterVcaStrategyInput
) => Extract<RuntimeAction, { type: Name }> | LlmActionRejection;

type MasterVcaStrategyDefinition<Name extends MasterVcaCallName> = {
    [StrategyName in Name]: {
        name: StrategyName;
        transform: MasterVcaStrategy<StrategyName>;
    };
}[Name];

function findVcaTrack(context: ProjectContext, vcaTrackId: unknown) {
    if (typeof vcaTrackId !== 'string') {
        return undefined;
    }
    return context.tracks.find((candidate) => candidate.kind === 'vca' && candidate.id === vcaTrackId);
}

function findVcaMemberTrack(context: ProjectContext, trackId: unknown) {
    if (typeof trackId !== 'string') {
        return undefined;
    }
    const track = context.tracks.find((candidate) => candidate.id === trackId);
    if (
        !track ||
        (track.kind !== 'audio' && track.kind !== 'midi' && track.kind !== 'bus' && track.kind !== 'folder')
    ) {
        return undefined;
    }
    return track;
}

export function normalizeVcaGroupName(name: string): string {
    return name
        .toLocaleLowerCase()
        .replaceAll(/[^\p{L}\p{N}]+/gu, ' ')
        .trim();
}

const masterVcaStrategyDefinitions = [
    {
        name: 'setMasterGain',
        transform: ({ call, context, index }) => {
            const args = call.arguments;
            const keys = { linear: 'gain', absolute: 'gainDb', relative: 'deltaDb' };
            const control = {
                current: context.masterGain,
                law: TRACK_FADER_LAW,
                linearBounds: { min: 0, max: FADER_MAX_GAIN },
            };
            const level = readResolvedLevelArgument(args, keys, control);
            if (level === null || !hasExactKeys(args, [level.statedKey]) || level.linear === context.masterGain) {
                return rejection(
                    index,
                    call.name,
                    describeLevelArgumentRefusal(args, keys, control) ??
                        `Expected only a changed finite master gain from 0 through ${FADER_MAX_GAIN}`
                );
            }
            return { type: 'setMasterGain', payload: toMasterGainPayload(level.argument) };
        },
    },
    {
        name: 'setTrackVca',
        transform: ({ call, context, index }) => {
            const args = call.arguments;
            const track = findVcaMemberTrack(context, args.trackId);
            if (!hasExactKeys(args, ['trackId', 'vcaTrackId']) || !track) {
                return rejection(
                    index,
                    call.name,
                    'Expected an eligible existing track and a changed VCA track ID or null'
                );
            }
            if (args.vcaTrackId === null) {
                if ((track.vcaGroupId ?? null) === null) {
                    return rejection(
                        index,
                        call.name,
                        'Expected an eligible existing track with current VCA assignment'
                    );
                }
                return { type: 'setTrackVca', payload: { trackId: track.id, vcaTrackId: null } };
            }
            const vcaTrack = findVcaTrack(context, args.vcaTrackId);
            if (!vcaTrack || (track.vcaGroupId ?? null) === vcaTrack.id) {
                return rejection(
                    index,
                    call.name,
                    'Expected an eligible existing track and a different existing VCA track'
                );
            }
            return { type: 'setTrackVca', payload: { trackId: track.id, vcaTrackId: vcaTrack.id } };
        },
    },
] as const satisfies readonly MasterVcaStrategyDefinition<MasterVcaCallName>[];

export const masterVcaStrategyRegistry = createLlmActionStrategyRegistry<
    MasterVcaCallName,
    MasterVcaStrategyInput,
    RuntimeAction | LlmActionRejection
>(masterVcaStrategyDefinitions, masterVcaActionNames);

function isMasterVcaCallName(value: string): value is MasterVcaCallName {
    return masterVcaActionNames.some((actionName) => actionName === value);
}

export function bridgeMasterVcaToolCall(input: MasterVcaStrategyInput): RuntimeAction | LlmActionRejection | null {
    if (!isMasterVcaCallName(input.call.name)) {
        return null;
    }
    const strategy = masterVcaStrategyRegistry.get(input.call.name);
    if (!strategy) {
        throw new Error(`Missing LLM action strategy: ${input.call.name}`);
    }
    return strategy(input);
}
