import { glutenRecoveryState } from './nativeGlutenRecoveryState';

export function retireGlutenRecoveryObserver(): void {
    if (glutenRecoveryState.pending.size === 0 && glutenRecoveryState.unsubscribe) {
        glutenRecoveryState.unsubscribe();
        glutenRecoveryState.unsubscribe = null;
    }
}
