import { type ToolSchema } from '../models/ToolDefinitions';
import { createWorkflowCapabilityToolSchema, WORKFLOW_CAPABILITY_IDS } from '../models/WorkflowCapability';

import { getApplicationOwnedToolSchemas } from './getApplicationOwnedToolSchemas';

/** Exact provider-visible planning schema contract used for decision resume admission. */
export function getPlanningProviderSchemaContract(): { schemas: readonly ToolSchema[]; identity: string } {
    const schemas = [...getApplicationOwnedToolSchemas(), createWorkflowCapabilityToolSchema(WORKFLOW_CAPABILITY_IDS)];
    return {
        schemas,
        identity: JSON.stringify({
            schemas: schemas.map((schema) => ({
                name: schema.function.name,
                parameters: schema.function.parameters,
            })),
        }),
    };
}
