import { type ClapAuxReturn } from '../../events/routingAppActions';
import { clapAuxReturnKey } from '../../stores/clapAuxReturnKey';
import { clapAuxReturnWitnessStore, type readClapAuxReturnWitness } from '../../stores/clapAuxReturnWitnessStore';

type Witness = NonNullable<ReturnType<typeof readClapAuxReturnWitness>>;

export function rememberClapAuxReturnWitness(route: ClapAuxReturn, witness: Witness): void {
    const witnesses = new Map(clapAuxReturnWitnessStore.value);
    witnesses.set(clapAuxReturnKey(route), witness);
    clapAuxReturnWitnessStore.set(witnesses);
}
