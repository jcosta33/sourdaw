/**
 * Runtime payload validators for RuntimeAction variants.
 *
 * §91.1 — The AI action pipeline receives actions from the LLM (or preset
 * fast-paths) as plain JSON. Prior to this file only three action types
 * had runtime validation; the other ~230 passed through with unchecked
 * payloads. An LLM hallucination that produced `{ type: 'removeTrack',
 * payload: { trackId: 'some-random-string' } }` would reach the handler
 * and quietly delete whatever matched.
 *
 * Design:
 *
 *   1. \`PayloadValidator<T>\` is a type guard narrowing \`unknown\` to the
 *      action variant's payload shape.
 *   2. \`PAYLOAD_VALIDATORS\` is a \`Record<RuntimeActionType, ...>\` with
 *      \`satisfies\` so TypeScript enforces that every current and future
 *      action type is listed. A new action type → compile error here.
 *   3. Each entry is either a real validator (destructive / high-risk
 *      actions) or the sentinel \`'unchecked'\` for pure UI-state toggles
 *      and fast-path presets where the payload shape is immaterial to
 *      security. The sentinel is explicit — there is no silent default.
 *
 * What's validated: everything that persists state, mutates the project
 * graph, spawns side-effectful work (exports, imports, plugin loads), or
 * controls transport/playback. What isn't: pure workspace UI toggles
 * (openMixer, toggleSidebar, setEditingTool, etc.), view state, and
 * transient AI lifecycle events. The line is "would a malformed payload
 * cause data loss, persistent corruption, or an exploit".
 */
import { trackPanPayloadValidators } from '#/modules/Arrangement/useCases';
import { transportTimelinePayloadValidators } from '#/modules/Transport/useCases';

import { type RuntimeActionType } from '../models/RuntimeAction';
import { type transportTimelineActionNames } from '../transformers/llmActionStrategies/transportTimelineStrategy';

import { automationPayloadValidators } from './actionPayloadValidation/automationPayloadValidators';
import { clipPayloadValidators } from './actionPayloadValidation/clipPayloadValidators';
import { type PayloadValidator } from './actionPayloadValidation/contracts';
import { devicePayloadValidators } from './actionPayloadValidation/devicePayloadValidators';
import { midiPayloadValidators } from './actionPayloadValidation/midiPayloadValidators';
import { mixPayloadValidators } from './actionPayloadValidation/mixPayloadValidators';
import { projectPayloadValidators } from './actionPayloadValidation/projectPayloadValidators';
import { timelinePayloadValidators } from './actionPayloadValidation/timelinePayloadValidators';
import { trackPayloadValidators } from './actionPayloadValidation/trackPayloadValidators';
import { workspacePayloadValidators } from './actionPayloadValidation/workspacePayloadValidators';
import { yeastPayloadValidators } from './actionPayloadValidation/yeastPayloadValidators';

export type { PayloadValidator } from './actionPayloadValidation/contracts';

const transportContribution = transportTimelinePayloadValidators satisfies {
    [ActionType in (typeof transportTimelineActionNames)[number]]: PayloadValidator<ActionType> | 'unchecked';
};

const validators = {
    ...transportContribution,
    ...trackPanPayloadValidators,
    ...trackPayloadValidators,
    ...clipPayloadValidators,
    ...devicePayloadValidators,
    ...automationPayloadValidators,
    ...mixPayloadValidators,
    ...midiPayloadValidators,
    ...timelinePayloadValidators,
    ...projectPayloadValidators,
    ...workspacePayloadValidators,
    ...yeastPayloadValidators,
} as const satisfies {
    [ActionType in RuntimeActionType]: PayloadValidator<ActionType> | 'unchecked';
};

// Export as Record for runtime lookup.
export const PAYLOAD_VALIDATORS: {
    [ActionType in RuntimeActionType]: PayloadValidator<ActionType> | 'unchecked';
} = validators;
