const YEAST_PROCESSOR_ID_PREFIX = 'yeast-processor-';
const YEAST_PROCESSOR_ID_PATTERN = /^yeast-processor-[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/u;

export function createYeastProcessorApplicationId(): string {
    return `${YEAST_PROCESSOR_ID_PREFIX}${crypto.randomUUID()}`;
}

export function isYeastProcessorApplicationId(value: unknown): value is string {
    return typeof value === 'string' && YEAST_PROCESSOR_ID_PATTERN.test(value);
}
