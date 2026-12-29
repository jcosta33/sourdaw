type WithheldTouchTerminal = {
    key: string;
    phase: 'withheld' | 'withdrawn';
};

export const withheldTouchTerminals = new Map<symbol, WithheldTouchTerminal>();

export const recordingLifecycle = { generation: 0 };
