import { createContext } from 'react';

/** Identifies the Fermenter device instance rendered by the enclosing panel. */
export const FermenterDeviceContext = createContext<string | undefined>(undefined);
