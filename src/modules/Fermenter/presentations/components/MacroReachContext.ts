import { createContext, use } from 'react';

import { type KnobReach } from '#/components/daw/KnobReachArc';

/** By parameter id, the span the chosen macro moves it over. */
export const MacroReachContext = createContext<ReadonlyMap<string, KnobReach>>(new Map());

/** The span of one parameter, or undefined where the chosen macro does not move it. */
export function useMacroReach(paramId: string | undefined): KnobReach | undefined {
    const reachByParam = use(MacroReachContext);

    return paramId ? reachByParam.get(paramId) : undefined;
}
