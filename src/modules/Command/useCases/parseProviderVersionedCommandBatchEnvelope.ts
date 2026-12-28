import { isProviderWithheldAppActionType } from './isProviderWithheldAppActionType';
import { isYeastProcessorActionType } from './isYeastProcessorActionType';
import { parseVersionedCommandBatchEnvelope } from './parseVersionedCommandBatchEnvelope';

/** Provider and external-client entry: persisted local batches use the general parser. */
export function parseProviderVersionedCommandBatchEnvelope(
    serialized: string
): ReturnType<typeof parseVersionedCommandBatchEnvelope> {
    const parsed = parseVersionedCommandBatchEnvelope(serialized);
    if (parsed.status === 'invalid') {
        return parsed;
    }
    const unaddressedYeast = parsed.envelope.commands.some((command) => {
        if (!isYeastProcessorActionType(command.operation)) {
            return false;
        }
        const deviceId = command.arguments.deviceId;
        return typeof deviceId !== 'string' || !deviceId.trim() || deviceId.startsWith('$');
    });
    if (unaddressedYeast) {
        return { status: 'invalid', reason: 'Yeast provider command requires an explicit stable device ID.' };
    }
    const withheld = parsed.envelope.commands.find((command) => isProviderWithheldAppActionType(command.operation));
    if (withheld) {
        return {
            status: 'invalid',
            reason: `Command operation is withheld from provider input: ${withheld.operation}`,
        };
    }
    return parsed;
}
