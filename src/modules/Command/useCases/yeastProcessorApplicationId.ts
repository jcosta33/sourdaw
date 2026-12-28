const YEAST_PROCESSOR_ID_PREFIX = 'yeast-processor-';

export function createYeastProcessorApplicationId(): string {
    return `${YEAST_PROCESSOR_ID_PREFIX}${crypto.randomUUID()}`;
}
