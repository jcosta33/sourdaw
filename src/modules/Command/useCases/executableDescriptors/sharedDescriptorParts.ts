import { type AppActionType } from '#/utils/handlerContract';

export type ExecutableAppActionRisk =
    'bounded-reversible' | 'broad-reversible' | 'destructive-reversible' | 'authority-sensitive' | 'external-effect';

export type ExecutableAppActionTargetCapability =
    | 'track'
    | 'folder-track'
    | 'armable-track'
    | 'duplicable-track'
    | 'removable-track'
    | 'hideable-track'
    | 'disableable-track'
    | 'routable-source'
    | 'bus'
    | 'output'
    | 'device-host-track'
    | 'device'
    | 'sidechain-capable-device'
    | 'device-parameter'
    | 'adjustment-layer'
    | 'vca-group'
    | 'vca-member-track'
    | 'automation-lane'
    | 'clip'
    | 'editable-clip'
    | 'editable-audio-clip'
    | 'editable-midi-clip'
    | 'writable-midi-clip';

export type ExecutableAppActionTargetRule = {
    argument: string;
    capability: ExecutableAppActionTargetCapability;
    allowBatchLocal?: boolean;
    cardinality?: 'many';
    dependsOn?: string;
    distinctFrom?: string;
    promptRole?: 'source' | 'destination' | 'members';
    optional?: boolean;
    nullable?: boolean;
};

export type ExecutableAppActionParentTrackTargetCapability =
    | 'track'
    | 'routable-source'
    | 'bus'
    | 'device'
    | 'sidechain-capable-device'
    | 'automation-lane'
    | 'clip'
    | 'editable-clip'
    | 'editable-audio-clip'
    | 'editable-midi-clip'
    | 'writable-midi-clip';

export type ExecutableAppActionDerivedMutationIdentityArgument = 'parentTrackIds';

export type ExecutableAppActionMutationIdentityArgument =
    | {
          argument: string;
          cardinality?: 'many';
          source?: 'provider';
      }
    | {
          argument: ExecutableAppActionDerivedMutationIdentityArgument;
          cardinality?: 'many';
          source: 'app-derived';
          targetCapabilities: readonly ExecutableAppActionParentTrackTargetCapability[];
      };

export type ExecutableAppActionMutationIdentityRule = {
    arguments: readonly ExecutableAppActionMutationIdentityArgument[];
    destructive?: false;
    fallbackArguments?: readonly ExecutableAppActionMutationIdentityArgument[];
    resourceFamily?: string;
    resourceReferenceOnly?: true;
};

export type ExecutableAppActionValueRule =
    | {
          argument: string;
          kind: 'number-if-present';
          scale?: 'automation-lane-range';
          levelForm?: 'absolute-decibel' | 'relative-decibel';
          descriptorUnitSource?: {
              deviceIdArgument: string;
              paramIdArgument: string;
          };
      }
    | { argument: string; kind: 'string-literal' };

/**
 * - `visible`: offered to providers.
 * - `hidden`: not offered, but a provider-authored command list may still name it (retired or
 *   application-composed commands).
 * - `withheld`: not offered, and refused from every provider-authored command list and transform emit,
 *   because the command cannot be grounded. It stays executable for the UI, undo and stored commands.
 */
export type ExecutableAppActionDiscoverability = 'hidden' | 'visible' | 'withheld';

export type ExecutableAppActionDescriptor = {
    actionType: AppActionType;
    operationVersion?: number;
    risk: ExecutableAppActionRisk;
    description: string;
    discoverability?: ExecutableAppActionDiscoverability;
    intentPhrases: readonly string[];
    selectionPhrases?: readonly string[];
    targetRules: readonly ExecutableAppActionTargetRule[];
    valueRules?: readonly ExecutableAppActionValueRule[];
    materializedArgumentsValidation?: 'owner-required';
    parameters: {
        properties: Record<string, unknown>;
        required: readonly string[];
    };
};

export const trackTargetRules = [
    { argument: 'trackId', capability: 'track' },
] as const satisfies readonly ExecutableAppActionTargetRule[];

export const existingTrackTargetRules = [
    { argument: 'trackId', capability: 'track', allowBatchLocal: false },
] as const satisfies readonly ExecutableAppActionTargetRule[];

export const SINGLETON_MUTATION_IDENTITY = [{ arguments: [] }] as const;
export const TRACK_MUTATION_IDENTITY = [{ arguments: [{ argument: 'trackId' }], resourceFamily: 'track' }] as const;

export const NO_MUTATION_IDENTITY = [] as const;

export const TRACK_RESOURCE_REFERENCE_IDENTITY = [
    { arguments: [{ argument: 'trackId' }], resourceFamily: 'track', resourceReferenceOnly: true },
] as const;

export function createParentTrackResourceReferenceIdentity(
    targetCapabilities: readonly ExecutableAppActionParentTrackTargetCapability[]
) {
    return [
        {
            arguments: [{ argument: 'parentTrackIds', cardinality: 'many', source: 'app-derived', targetCapabilities }],
            destructive: false,
            resourceFamily: 'track',
            resourceReferenceOnly: true,
        },
    ] as const;
}
