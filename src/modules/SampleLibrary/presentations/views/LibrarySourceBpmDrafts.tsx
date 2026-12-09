import { createContext, type ReactNode, use, useState } from 'react';

import { type SampleRecord } from '../../models/LibraryTypes';

type Draft = { sync: SampleRecord['sync']; value: string };
type Drafts = {
    read: (sample: SampleRecord) => string | undefined;
    write: (sample: SampleRecord, value: string) => void;
};

const Context = createContext<Drafts | null>(null);

export const LibrarySourceBpmDraftsProvider = ({ children }: { children: ReactNode }) => {
    const [drafts, setDrafts] = useState<ReadonlyMap<string, Draft>>(() => new Map());
    return (
        <Context
            value={{
                // A replaced backing file receives a new sync object even if its path is reused.
                read: (sample) => {
                    const draft = drafts.get(sample.id);
                    return draft?.sync === sample.sync ? draft.value : undefined;
                },
                write: (sample, value) => {
                    setDrafts((current) => new Map(current).set(sample.id, { sync: sample.sync, value }));
                },
            }}
        >
            {children}
        </Context>
    );
};

export const useLibrarySourceBpmDrafts = (): Drafts => {
    const drafts = use(Context);
    if (!drafts) {
        throw new Error('LibrarySourceBpmDraftsProvider is required');
    }
    return drafts;
};
