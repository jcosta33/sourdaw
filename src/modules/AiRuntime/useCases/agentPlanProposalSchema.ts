const PLAN_BEAT_RANGE_SCHEMA = {
    type: 'object',
    properties: { startBeat: { type: 'number', minimum: 0 }, endBeat: { type: 'number', minimum: 0 } },
    required: ['startBeat', 'endBeat'],
} as const;

export const AGENT_PLAN_PROPOSAL_JSON_SCHEMA = {
    type: 'object',
    properties: {
        semantic: {
            type: 'object',
            properties: {
                classification: { type: 'string', enum: ['simple', 'complex'] },
                uncertainty: {
                    type: 'array',
                    maxItems: 32,
                    items: { type: 'string' },
                    description:
                        'ambiguous-target (which object), exploratory-outcome (matter of taste), conflicted-constraints (requests clash), capability-mismatch (no exact command).',
                },
            },
            required: ['classification', 'uncertainty'],
            additionalProperties: false,
        },
        objective: { type: 'string', minLength: 1, maxLength: 512 },
        constraints: { type: 'array', maxItems: 32, items: { type: 'string', maxLength: 512 } },
        scope: {
            type: 'object',
            properties: {
                targetIds: { type: 'array', maxItems: 128, items: { type: 'string', maxLength: 512 } },
                targetRanges: {
                    type: 'array',
                    maxItems: 128,
                    items: PLAN_BEAT_RANGE_SCHEMA,
                    description: 'Best omitted; else song beats covering all changes.',
                },
                protectedTargetIds: {
                    type: 'array',
                    maxItems: 128,
                    items: { type: 'string', maxLength: 512 },
                },
                protectedRanges: {
                    type: 'array',
                    maxItems: 128,
                    items: PLAN_BEAT_RANGE_SCHEMA,
                    description:
                        'Leave empty and keep commands off beats the user protects; any range here refuses a plan of commands.',
                },
            },
            required: ['targetIds', 'protectedTargetIds', 'protectedRanges'],
            additionalProperties: false,
        },
        capabilityIds: { type: 'array', maxItems: 32, items: { type: 'string', maxLength: 512 } },
        assetIds: { type: 'array', maxItems: 32, items: { type: 'string', maxLength: 512 } },
        alternatives: {
            type: 'array',
            maxItems: 32,
            items: {
                type: 'object',
                properties: {
                    id: { type: 'string', minLength: 1, maxLength: 128 },
                    label: { type: 'string', minLength: 1, maxLength: 512 },
                    changesAuthority: {
                        type: 'boolean',
                        description: 'True if it changes what may be edited or the outcome.',
                    },
                },
                required: ['id', 'label', 'changesAuthority'],
            },
        },
        validationStrategy: { type: 'array', maxItems: 32, items: { type: 'string', maxLength: 512 } },
        stoppingConditions: { type: 'array', maxItems: 32, items: { type: 'string', maxLength: 512 } },
    },
    required: [
        'semantic',
        'objective',
        'constraints',
        'scope',
        'capabilityIds',
        'assetIds',
        'alternatives',
        'validationStrategy',
        'stoppingConditions',
    ],
    additionalProperties: false,
} as const;
