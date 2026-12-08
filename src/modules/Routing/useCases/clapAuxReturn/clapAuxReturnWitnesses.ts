import { type ClapAuxReturn } from '../../events/routingAppActions';

import { clapAuxReturnKey } from '../../stores/clapAuxReturnKey';
import { clapAuxReturnWitnessStore } from '../../stores/clapAuxReturnWitnessStore';

type Witness = Readonly<{ instanceId: string; layoutWitness: string; name: string }>;

let projectGeneration = 0;

export function captureClapAuxReturnProject(): () => boolean {
    const generation = projectGeneration;
    return () => generation === projectGeneration;
}

export function rememberClapAuxReturnWitness(route: ClapAuxReturn, witness: Witness): void {
    const witnesses = new Map(clapAuxReturnWitnessStore.value);
    witnesses.set(clapAuxReturnKey(route), witness);
    clapAuxReturnWitnessStore.set(witnesses);
}

export function resetClapAuxReturnWitnesses(): void {
    projectGeneration += 1;
    clapAuxReturnWitnessStore.set(new Map());
}
