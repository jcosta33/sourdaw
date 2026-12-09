import { clapAuxReturnProjectLifetime, clapAuxReturnWitnessStore } from '../../stores/clapAuxReturnWitnessStore';

export function resetClapAuxReturnWitnesses(): void {
    clapAuxReturnProjectLifetime.generation += 1;
    clapAuxReturnWitnessStore.set(new Map());
}
