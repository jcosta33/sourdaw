/**
 * Connects one source into an offline graph's destination input through a
 * deterministic sum. Shared offline builders omit it and connect directly, so
 * live topology stays unchanged.
 */
export type OfflineSumConnector = (source: AudioNode, destination: AudioNode) => void;
