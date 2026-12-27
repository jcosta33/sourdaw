import { clapAuxReturnProjectLifetime } from '../../stores/clapAuxReturnWitnessStore';

export function captureClapAuxReturnProject(): () => boolean {
    const generation = clapAuxReturnProjectLifetime.generation;
    return () => generation === clapAuxReturnProjectLifetime.generation;
}
