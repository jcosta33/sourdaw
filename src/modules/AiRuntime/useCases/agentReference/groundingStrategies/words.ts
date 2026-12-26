import { escapeRegExp } from '../../../transformers/escapeRegExp';

/** Any whitespace between a phrase's words: "louder or quieter". */
const SPACED = String.raw`\s+`;
/** Spaces or a hyphen between a phrase's words, for a compound written either way: "low end", "low-end". */
export const HYPHEN_OR_SPACE = String.raw`[\s-]+`;

/** The letters that follow a prefix some listed phrases share, and whether a phrase ends there. */
type PhraseNode = { next: Map<string, PhraseNode>; ends: boolean };

function addPhrase(root: PhraseNode, phrase: string): void {
    let node = root;
    for (const character of phrase) {
        const child = node.next.get(character) ?? { next: new Map<string, PhraseNode>(), ends: false };
        node.next.set(character, child);
        node = child;
    }
    node.ends = true;
}

/**
 * What may follow a shared prefix. A phrase that ends at a prefix a longer one continues is the optional
 * ending, tried after the continuation, so the longer phrase is still read first.
 */
function readContinuations(node: PhraseNode, separator: string): string {
    const branches = Array.from(node.next, ([character, child]) => {
        const written = character === ' ' ? separator : escapeRegExp(character);
        return `${written}${readContinuations(child, separator)}`;
    });
    if (branches.length === 0) {
        return '';
    }
    const body = branches.length === 1 ? (branches[0] ?? '') : `(?:${branches.join('|')})`;
    return node.ends ? `(?:${body})?` : body;
}

/**
 * Build a single closed-list alternation pattern, longest phrase first, with shared prefixes factored.
 */
export function words(list: readonly string[], separator: string = SPACED): string {
    const root: PhraseNode = { next: new Map<string, PhraseNode>(), ends: false };
    for (const phrase of list) {
        addPhrase(root, phrase);
    }
    return `(?:${readContinuations(root, separator)})`;
}
