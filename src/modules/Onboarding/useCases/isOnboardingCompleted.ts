import { readOnboardingCompleted } from '../repositories/readOnboardingCompleted';

export const isOnboardingCompleted = (): boolean => readOnboardingCompleted() ?? true;
