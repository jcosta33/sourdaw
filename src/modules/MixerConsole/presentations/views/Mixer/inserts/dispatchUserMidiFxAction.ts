import { logger } from '#/infra/logger/appLogger';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { type AppAction } from '#/utils/handlerContract';

export async function dispatchUserMidiFxAction(action: AppAction): Promise<void> {
    try {
        await executeUserAppAction(action);
    } catch (error) {
        logger.error(new Error(`Failed to execute MIDI FX action: ${action.type}`, { cause: error }));
    }
}
