import { createContext } from 'react';

import { type ClipReceiving } from './ClipSlot';

/** The piano roll knows which clips are open and which takes new notes; the editor around it draws the slot. */
export const ClipReceivingContext = createContext<ClipReceiving | undefined>(undefined);
