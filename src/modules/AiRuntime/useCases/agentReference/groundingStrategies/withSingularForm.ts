import { getSingularForm } from '../getSingularForm';

/** A word as written and, where it reads as a plural, its singular: "buses" as "buses" and "bus". */
export function withSingularForm(word: string): string[] {
    const singular = getSingularForm(word);
    if (singular === null) {
        return [word];
    }
    return [word, singular];
}
