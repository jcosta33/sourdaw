/**
 * FM, String, Granular, Additive and Sampler bring controls of their own. Every other engine plays unison.
 */
export function engineHasOwnControls(engine: number): boolean {
    return [2, 3, 4, 5, 6].includes(engine);
}
