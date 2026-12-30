import { type CommittedLoopStation } from '#/utils/loopStationProjectData';

type CommittedLoopSlotsProvider = {
    read(): CommittedLoopStation['slots'];
    subscribe(refresh: () => void): () => void;
};

let provider: CommittedLoopSlotsProvider | null = null;

function requireProvider(): CommittedLoopSlotsProvider {
    if (provider === null) {
        throw new Error('committedLoopSlotsPort: no committed loop slots provider is registered');
    }
    return provider;
}

export const committedLoopSlotsPort = {
    configure(next: CommittedLoopSlotsProvider): void {
        provider = next;
    },
    read(): CommittedLoopStation['slots'] {
        return requireProvider().read();
    },
    subscribe(refresh: () => void): () => void {
        return requireProvider().subscribe(refresh);
    },
};
