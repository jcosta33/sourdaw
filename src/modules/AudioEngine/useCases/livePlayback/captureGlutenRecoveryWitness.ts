import { glutenRecoveryState } from './nativeGlutenRecoveryState';

export function captureGlutenRecoveryWitness() {
    return glutenRecoveryState.witness;
}
