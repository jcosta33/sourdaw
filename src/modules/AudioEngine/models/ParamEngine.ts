/**
 * The parameter surface every latent built-in engine shares, live in its
 * worklet and on the main thread where the offline capture builds a throwaway
 * copy. A device's `apply<Device>Param` writes through it, so both places hand
 * the engine the same name and the same value for one saved parameter.
 */
export type ParamEngine = {
    set_param(name: string, value: number): void;
};
