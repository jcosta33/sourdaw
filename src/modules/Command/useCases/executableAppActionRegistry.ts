import { type AppAction, type AppActionType } from '#/utils/handlerContract';

import {
    automationRangeDescriptors,
    automationLaneDescriptors,
    automationMutationIdentityRulesByType,
    automationMutationIdempotenceByType,
} from './executableDescriptors/automationDescriptors';
import {
    chordTrackDescriptors,
    chordTrackMutationIdentityRulesByType,
    chordTrackMutationIdempotenceByType,
} from './executableDescriptors/chordTrackDescriptors';
import {
    clipDescriptors,
    clipMutationIdentityRulesByType,
    clipMutationIdempotenceByType,
} from './executableDescriptors/clipDescriptors';
import {
    clipEditDescriptors,
    clipEditMutationIdentityRulesByType,
    clipEditMutationIdempotenceByType,
} from './executableDescriptors/clipEditDescriptors';
import {
    clipTransformDescriptors,
    clipTransformMutationIdentityRulesByType,
    clipTransformMutationIdempotenceByType,
} from './executableDescriptors/clipTransformDescriptors';
import {
    markerSectionDescriptors,
    markerSectionMutationIdentityRulesByType,
    markerSectionMutationIdempotenceByType,
} from './executableDescriptors/markerSectionDescriptors';
import {
    midiNoteDescriptors,
    midiNoteMutationIdentityRulesByType,
    midiNoteMutationIdempotenceByType,
} from './executableDescriptors/midiNoteDescriptors';
import {
    mixerRoutingDescriptors,
    mixerRoutingMutationIdentityRulesByType,
    mixerRoutingMutationIdempotenceByType,
} from './executableDescriptors/mixerRoutingDescriptors';
import {
    projectSetupDescriptors,
    projectBriefDescriptors,
    projectAdjustmentDescriptors,
    projectRenderDescriptors,
    projectMutationIdentityRulesByType,
    projectMutationIdempotenceByType,
} from './executableDescriptors/projectDescriptors';
import {
    type ExecutableAppActionDescriptor,
    type ExecutableAppActionMutationIdentityRule,
} from './executableDescriptors/sharedDescriptorParts';
import {
    timelineEditDescriptors,
    timelineEditMutationIdentityRulesByType,
    timelineEditMutationIdempotenceByType,
} from './executableDescriptors/timelineEditDescriptors';
import {
    trackDisplayDescriptors,
    trackDisplayMutationIdentityRulesByType,
    trackDisplayMutationIdempotenceByType,
} from './executableDescriptors/trackDisplayDescriptors';
import {
    trackEditDescriptors,
    trackEditMutationIdentityRulesByType,
    trackEditMutationIdempotenceByType,
} from './executableDescriptors/trackEditDescriptors';
import {
    trackStateDescriptors,
    trackStateMutationIdentityRulesByType,
    trackStateMutationIdempotenceByType,
} from './executableDescriptors/trackStateDescriptors';
import {
    transportTimingDescriptors,
    transportPlaybackDescriptors,
    transportLoopDescriptors,
    transportMutationIdentityRulesByType,
    transportMutationIdempotenceByType,
} from './executableDescriptors/transportDescriptors';
import {
    yeastProcessorDescriptors,
    yeastProcessorMutationIdentityRulesByType,
    yeastProcessorMutationIdempotenceByType,
} from './executableDescriptors/yeastProcessorDescriptors';

export type {
    ExecutableAppActionDerivedMutationIdentityArgument,
    ExecutableAppActionDiscoverability,
    ExecutableAppActionMutationIdentityArgument,
    ExecutableAppActionMutationIdentityRule,
    ExecutableAppActionParentTrackTargetCapability,
    ExecutableAppActionRisk,
    ExecutableAppActionTargetCapability,
    ExecutableAppActionTargetRule,
    ExecutableAppActionValueRule,
} from './executableDescriptors/sharedDescriptorParts';

export const executableAppActionDescriptors = [
    ...projectSetupDescriptors,
    ...clipDescriptors,
    ...clipEditDescriptors,
    ...clipTransformDescriptors,
    ...midiNoteDescriptors,
    ...trackEditDescriptors,
    ...transportTimingDescriptors,
    ...projectBriefDescriptors,
    ...transportPlaybackDescriptors,
    ...markerSectionDescriptors,
    ...transportLoopDescriptors,
    ...mixerRoutingDescriptors,
    ...projectAdjustmentDescriptors,
    ...automationRangeDescriptors,
    ...projectRenderDescriptors,
    ...automationLaneDescriptors,
    ...yeastProcessorDescriptors,
    ...trackDisplayDescriptors,
    ...trackStateDescriptors,
    ...chordTrackDescriptors,
    ...timelineEditDescriptors,
] as const satisfies readonly ExecutableAppActionDescriptor[];

type Simplify<Value> = { [Key in keyof Value]: Value[Key] };

type RequiredSchemaKey<Schema extends { properties: Record<string, unknown> }> = Extract<
    Schema extends { required: readonly (infer Required)[] } ? Required : never,
    keyof Schema['properties']
>;

type OptionalSchemaKey<Schema extends { properties: Record<string, unknown> }> = Exclude<
    keyof Schema['properties'],
    RequiredSchemaKey<Schema>
>;

type InferJsonSchemaObject<Schema extends { properties: Record<string, unknown> }> = Simplify<
    { [Key in RequiredSchemaKey<Schema>]-?: InferJsonSchema<Schema['properties'][Key]> } & {
        [Key in OptionalSchemaKey<Schema>]?: InferJsonSchema<Schema['properties'][Key]>;
    }
>;

type InferJsonSchema<Schema> = Schema extends { anyOf: readonly (infer Alternative)[] }
    ? InferJsonSchema<Alternative>
    : Schema extends { enum: readonly (infer Value)[] }
      ? Value
      : Schema extends { type: 'string' }
        ? string
        : Schema extends { type: 'number' | 'integer' }
          ? number
          : Schema extends { type: 'boolean' }
            ? boolean
            : Schema extends { type: 'array'; items: infer Item }
              ? InferJsonSchema<Item>[]
              : Schema extends { type: 'object'; properties: infer Properties extends Record<string, unknown> }
                ? InferJsonSchemaObject<Schema & { properties: Properties }>
                : never;

type DescriptorAction<Descriptor> = Descriptor extends {
    actionType: infer ActionType extends AppActionType;
    parameters: infer Parameters extends { properties: Record<string, unknown> };
}
    ? { type: ActionType; payload: InferJsonSchemaObject<Parameters> }
    : never;

export type ExecutableAppActionType = (typeof executableAppActionDescriptors)[number]['actionType'];
export type ExecutableProviderAction = DescriptorAction<(typeof executableAppActionDescriptors)[number]>;
export type ExecutableAppAction = Extract<AppAction, { type: ExecutableAppActionType }>;

export const executableAppActionMutationIdentityRulesByType = {
    ...projectMutationIdentityRulesByType,
    ...clipMutationIdentityRulesByType,
    ...clipEditMutationIdentityRulesByType,
    ...clipTransformMutationIdentityRulesByType,
    ...midiNoteMutationIdentityRulesByType,
    ...trackEditMutationIdentityRulesByType,
    ...transportMutationIdentityRulesByType,
    ...markerSectionMutationIdentityRulesByType,
    ...mixerRoutingMutationIdentityRulesByType,
    ...automationMutationIdentityRulesByType,
    ...yeastProcessorMutationIdentityRulesByType,
    ...trackDisplayMutationIdentityRulesByType,
    ...trackStateMutationIdentityRulesByType,
    ...chordTrackMutationIdentityRulesByType,
    ...timelineEditMutationIdentityRulesByType,
} as const satisfies Record<ExecutableAppActionType, readonly ExecutableAppActionMutationIdentityRule[]>;

export const executableAppActionMutationIdempotenceByType = {
    ...projectMutationIdempotenceByType,
    ...clipMutationIdempotenceByType,
    ...clipEditMutationIdempotenceByType,
    ...clipTransformMutationIdempotenceByType,
    ...midiNoteMutationIdempotenceByType,
    ...trackEditMutationIdempotenceByType,
    ...transportMutationIdempotenceByType,
    ...markerSectionMutationIdempotenceByType,
    ...mixerRoutingMutationIdempotenceByType,
    ...automationMutationIdempotenceByType,
    ...yeastProcessorMutationIdempotenceByType,
    ...trackDisplayMutationIdempotenceByType,
    ...trackStateMutationIdempotenceByType,
    ...chordTrackMutationIdempotenceByType,
    ...timelineEditMutationIdempotenceByType,
} as const satisfies Record<ExecutableAppActionType, boolean>;

export const executableAppActionDescriptorByType: ReadonlyMap<string, (typeof executableAppActionDescriptors)[number]> =
    new Map(executableAppActionDescriptors.map((descriptor) => [descriptor.actionType, descriptor]));

export function isExecutableAppActionType(actionType: string): actionType is ExecutableAppActionType {
    return executableAppActionDescriptorByType.has(actionType);
}
