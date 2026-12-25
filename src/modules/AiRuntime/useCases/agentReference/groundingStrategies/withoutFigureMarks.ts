/** The segment without the marks a figure carries: a percent sign and a slash directly between two digits. */
export function withoutFigureMarks(segment: string): string {
    return segment.replaceAll('%', '').replaceAll(/(?<=\p{N})\/(?=\p{N})/gu, '');
}
