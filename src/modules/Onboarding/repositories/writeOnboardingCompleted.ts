import { logger } from '#/infra/logger/appLogger';

import { getOnboardingStorage } from './getOnboardingStorage';
import { ONBOARDING_COMPLETED_KEY } from './onboardingStorageKey';

export function writeOnboardingCompleted(): void {
    const storage = getOnboardingStorage();
    if (storage === null) {
        return;
    }
    try {
        storage.setItem(ONBOARDING_COMPLETED_KEY, '1');
    } catch {
        logger.debug('Onboarding completion storage write was refused');
    }
}
