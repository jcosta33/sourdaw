import { type ToolSchema } from '../../../models/Tools/Types';

import { walkSchemaNode } from './toolSchemaProjectionCore';

/**
 * Projects a Sourdaw {@link ToolSchema} into the `input_schema` Anthropic's strict
 * tool use expects when a tool call sets `strict: true`.
 *
 * Anthropic's strict grammar constrains `type`, `enum`, `required` and
 * `additionalProperties`, but not numeric or string bounds, so those are stripped and
 * restated in the description as guidance. `$ref` requires a resolvable `$defs` entry
 * and Sourdaw schemas carry none, so any `$ref` is rejected. `oneOf` is rewritten onto
 * `anyOf`, since only `anyOf` and `allOf` are supported. `maxItems` and `uniqueItems`
 * are stripped; `minItems` is clamped to 0 or 1. Unlike OpenAI, optional properties may
 * stay absent from `required` and are simply omitted from the call.
 *
 * Every numeric and string bound has one source of truth in payload validation, which
 * checks the app-action payload after a tool call resolves; this projection never
 * duplicates those bounds on the wire.
 */
export function projectAnthropicStrictToolSchema(schema: ToolSchema): ToolSchema {
    const projectedParameters = walkSchemaNode(schema.function.parameters, [schema.function.name], {
        forceAllRequired: false,
    });

    return {
        ...schema,
        function: {
            ...schema.function,
            parameters: projectedParameters as ToolSchema['function']['parameters'],
        },
    };
}
