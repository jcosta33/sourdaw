import { getOnboardingStorage } from './getOnboardingStorage';
import { ONBOARDING_COMPLETED_KEY } from './onboardingStorageKey';

export function readOnboardingCompleted(): boolean | null {
    const storage = getOnboardingStorage();
    if (storage === null) {
        return null;
    }
    try {
        return storage.getItem(ONBOARDING_COMPLETED_KEY) === '1';
    } catch {
        return null;
    }
}
