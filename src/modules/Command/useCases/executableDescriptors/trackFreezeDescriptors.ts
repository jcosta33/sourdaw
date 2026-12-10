import {
    TRACK_MUTATION_IDENTITY,
    type ExecutableAppActionDescriptor,
    type ExecutableAppActionTargetRule,
} from './sharedDescriptorParts';

const existingFrozenTrackTargetRules = [
    { argument: 'trackId', capability: 'frozen-track', allowBatchLocal: false },
] as const satisfies readonly ExecutableAppActionTargetRule[];

/** Freeze edits swap a track between its live signal and a rendered take. Only the way back is agent-reachable. */
export const trackFreezeDescriptors = [
    {
        actionType: 'unfreezeTrack',
        risk: 'broad-reversible',
        description:
            'Unfreeze a frozen track so it plays its own clips and devices again instead of its rendered take.',
        intentPhrases: ['unfreeze track', 'unfreeze the track', 'unfreeze'],
        targetRules: existingFrozenTrackTargetRules,
        valueRules: [],
        timePhrases: [],
        figures: [],
        parameters: {
            properties: {
                trackId: { type: 'string', description: 'Existing frozen track ID' },
            },
            required: ['trackId'],
        },
    },
] as const satisfies readonly ExecutableAppActionDescriptor[];

export const trackFreezeMutationIdentityRulesByType = {
    unfreezeTrack: TRACK_MUTATION_IDENTITY,
} as const;

/** Whether applying the same command twice leaves the state one application leaves. */
export const trackFreezeMutationIdempotenceByType = {
    unfreezeTrack: true,
} as const;
