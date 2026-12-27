import { type GrandBouleMorphState } from '../models/GrandBouleMorphState';
import { projectGrandBouleMorphState } from '../models/ProjectGrandBouleMorphState';

export function projectGrandBouleMorphToNativePatch(morph: GrandBouleMorphState): Readonly<Record<string, number>> {
    return Object.fromEntries(projectGrandBouleMorphState(morph).map(({ name, value }) => [name, value]));
}
