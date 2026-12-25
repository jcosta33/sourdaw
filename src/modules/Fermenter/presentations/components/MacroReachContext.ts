import { createContext } from 'react';

import { type KnobReach } from '#/components/daw/KnobReachArc';

/** By parameter id, the span the chosen macro moves it over. */
export const MacroReachContext = createContext<ReadonlyMap<string, KnobReach>>(new Map());
