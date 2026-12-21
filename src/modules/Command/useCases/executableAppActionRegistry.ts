import { type AppAction, type AppActionType } from '#/utils/handlerContract';

import {
    automationLaneDescriptors,
    automationMutationIdempotenceByType,
    automationMutationIdentityRulesByType,
    automationRangeDescriptors,
} from './executableDescriptors/automationDescriptors';
import {
    clipDescriptors,
    clipMutationIdempotenceByType,
    clipMutationIdentityRulesByType,
} from './executableDescriptors/clipDescriptors';
import {
    clipEditDescriptors,
    clipEditMutationIdempotenceByType,
    clipEditMutationIdentityRulesByType,
} from './executableDescriptors/clipEditDescriptors';
import {
    clipTransformDescriptors,
    clipTransformMutationIdempotenceByType,
    clipTransformMutationIdentityRulesByType,
} from './executableDescriptors/clipTransformDescriptors';
import {
    markerSectionDescriptors,
    markerSectionMutationIdempotenceByType,
    markerSectionMutationIdentityRulesByType,
} from './executableDescriptors/markerSectionDescriptors';
import {
    midiNoteDescriptors,
    midiNoteMutationIdempotenceByType,
    midiNoteMutationIdentityRulesByType,
} from './executableDescriptors/midiNoteDescriptors';
import {
    mixerRoutingDescriptors,
    mixerRoutingMutationIdempotenceByType,
    mixerRoutingMutationIdentityRulesByType,
} from './executableDescriptors/mixerRoutingDescriptors';
import {
    projectAdjustmentDescriptors,
    projectBriefDescriptors,
    projectMutationIdempotenceByType,
    projectMutationIdentityRulesByType,
    projectRenderDescriptors,
    projectSetupDescriptors,
} from './executableDescriptors/projectDescriptors';
import {
    type ExecutableAppActionDescriptor,
    type ExecutableAppActionMutationIdentityRule,
} from './executableDescriptors/sharedDescriptorParts';
import {
    timelineEditDescriptors,
    timelineEditMutationIdempotenceByType,
    timelineEditMutationIdentityRulesByType,
} from './executableDescriptors/timelineEditDescriptors';
import {
    trackDisplayDescriptors,
    trackDisplayMutationIdempotenceByType,
    trackDisplayMutationIdentityRulesByType,
} from './executableDescriptors/trackDisplayDescriptors';
import {
    trackEditDescriptors,
    trackEditMutationIdempotenceByType,
    trackEditMutationIdentityRulesByType,
} from './executableDescriptors/trackEditDescriptors';
import {
    trackStateDescriptors,
    trackStateMutationIdempotenceByType,
    trackStateMutationIdentityRulesByType,
} from './executableDescriptors/trackStateDescriptors';
import {
    transportLoopDescriptors,
    transportMutationIdempotenceByType,
    transportMutationIdentityRulesByType,
    transportPlaybackDescriptors,
    transportTimingDescriptors,
} from './executableDescriptors/transportDescriptors';
import {
    yeastProcessorDescriptors,
    yeastProcessorMutationIdempotenceByType,
    yeastProcessorMutationIdentityRulesByType,
} from './executableDescriptors/yeastProcessorDescriptors';

export type {
    ExecutableAppActionDerivedMutationIdentityArgument,
    ExecutableAppActionDirectionalIntent,
    ExecutableAppActionDiscoverability,
    ExecutableAppActionFigureBinding,
    ExecutableAppActionFigureForm,
    ExecutableAppActionMutationIdentityArgument,
    ExecutableAppActionMutationIdentityRule,
    ExecutableAppActionParentTrackTargetCapability,
    ExecutableAppActionRisk,
    ExecutableAppActionTargetCapability,
    ExecutableAppActionTargetRule,
    ExecutableAppActionTimePhraseBinding,
    ExecutableAppActionTimeQualifier,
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
    ...timelineEditMutationIdempotenceByType,
} as const satisfies Record<ExecutableAppActionType, boolean>;

export const executableAppActionDescriptorByType: ReadonlyMap<string, (typeof executableAppActionDescriptors)[number]> =
    new Map(executableAppActionDescriptors.map((descriptor) => [descriptor.actionType, descriptor]));

export function isExecutableAppActionType(actionType: string): actionType is ExecutableAppActionType {
    return executableAppActionDescriptorByType.has(actionType);
}
