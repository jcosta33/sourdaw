export function getProcessorEndedError(value: Record<string, unknown>): Error | undefined {
    if (value.type !== 'disposed' && value.type !== 'error') {
        return undefined;
    }
    const detail = typeof value.message === 'string' ? `: ${value.message}` : '';
    return new Error(`Levain processor ended during sample-bank loading${detail}`);
}
