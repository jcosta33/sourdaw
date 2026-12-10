type Span = { start: number; end: number };

/** One character of the request, where it stands, and what its compatibility form writes for it. */
type CompatibilityCharacter = Span & { form: string };

/**
 * A request in its NFKC compatibility form, normalized one character at a time so that every offset into the form
 * maps back to the character the request wrote: "２１" reads as "21" and "⅓" as "1⁄3", while a span read there
 * still quotes "２１" and "⅓".
 */
export type CompatibilityForm = {
    /**
     * A text aligned with the request, the request masked or blanked, in compatibility form: a character the text
     * keeps is normalized as the request's, and one it replaced keeps its filler, repeated to the same length.
     */
    write: (aligned: string) => string;
    /** Where a span of the compatibility form stands in the request. */
    toRequestSpan: <Read extends Span>(span: Read) => Read;
};

function readCharacters(request: string): CompatibilityCharacter[] {
    const characters: CompatibilityCharacter[] = [];
    let start = 0;
    for (const character of request) {
        const end = start + character.length;
        characters.push({ start, end, form: character.normalize('NFKC') });
        start = end;
    }
    return characters;
}

export function readCompatibilityForm(request: string): CompatibilityForm {
    const characters = readCharacters(request);
    const origins = characters.flatMap((character) => Array.from({ length: character.form.length }, () => character));
    return {
        write: (aligned) =>
            characters
                .map(({ start, end, form }) => {
                    const written = aligned.slice(start, end);
                    return written === request.slice(start, end) ? form : written.charAt(0).repeat(form.length);
                })
                .join(''),
        toRequestSpan: (span) => ({
            ...span,
            start: origins[span.start]?.start ?? request.length,
            end: origins[span.end - 1]?.end ?? request.length,
        }),
    };
}
