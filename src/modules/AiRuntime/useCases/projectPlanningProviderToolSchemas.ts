import { ANALYSIS_MEASURE_TOOL_NAME } from '../models/AgentToolCatalogNames';
import { type PlanningProfile, READONLY_ANSWER_TOOL_NAMES } from '../models/PlanningProfile';
import { type ToolSchema } from '../models/ToolDefinitions';
import { WORKFLOW_CAPABILITY_TOOL_NAME } from '../models/WorkflowCapability';

import { projectReadonlyAnswerMeasurementToolSchema } from './projectReadonlyAnswerMeasurementToolSchema';

/**
 * Projects the advertised tool schemas for the active planning profile.
 * Explain (`readonly-answer`) keeps only read-only tools with preview/proposal stripped from
 * `analysis.measure`; general planning exposes all offered schemas directly without blanking.
 */
export function projectPlanningProviderToolSchemas(
    schemas: readonly ToolSchema[],
    profile?: PlanningProfile
): ToolSchema[] {
    if (profile !== 'readonly-answer') {
        return [...schemas];
    }
    return schemas
        .filter(
            (schema) =>
                schema.function.name !== WORKFLOW_CAPABILITY_TOOL_NAME &&
                READONLY_ANSWER_TOOL_NAMES.has(schema.function.name)
        )
        .map((schema) => {
            if (schema.function.name === ANALYSIS_MEASURE_TOOL_NAME) {
                return projectReadonlyAnswerMeasurementToolSchema(schema);
            }
            return schema;
        });
}
