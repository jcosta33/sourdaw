import { type ToolSchema } from '../../../models/Tools/Types';

import { walkSchemaNode } from './toolSchemaProjectionCore';

/**
 * Projects a Sourdaw {@link ToolSchema} into the `parameters` shape OpenAI's strict
 * function calling and strict structured outputs expect when a tool sets `strict: true`.
 *
 * OpenAI rejects a strict tool whose schema is outside the structured-outputs subset:
 * every object node sets `additionalProperties: false` and every property in
 * `properties` is listed in `required`. An optional source property becomes
 * required-and-nullable. `oneOf` is rewritten onto `anyOf`; `anyOf` and `allOf` are
 * projected, while `not`, `dependentRequired`, `dependentSchemas` and
 * `if`/`then`/`else` are rejected. Numeric and string bounds are stripped, as are
 * `maxItems` as policy and `uniqueItems`; `minItems` is left to the shared 0/1 clamp,
 * which loosens its wire minimum while payload validation still enforces the source bound.
 * `$ref` is supported only against
 * an in-document `$defs` registry and Sourdaw schemas carry none, so any `$ref` is
 * rejected.
 *
 * `walkSchemaNode` with `forceAllRequired: true` forces every property from the source
 * schema's `required` and non-`required` lists onto the projected `required` array, so
 * the model must return `null` for an optional property rather than omit the key.
 */
export function projectOpenAiStrictToolSchema(schema: ToolSchema): ToolSchema {
    const projectedParameters = walkSchemaNode(schema.function.parameters, [schema.function.name], {
        forceAllRequired: true,
    });

    return {
        ...schema,
        function: {
            ...schema.function,
            parameters: projectedParameters as ToolSchema['function']['parameters'],
        },
    };
}
