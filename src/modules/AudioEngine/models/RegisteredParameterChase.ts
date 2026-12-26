/** One controller message addressed to a channel, the shape the registered-parameter chase reads and writes. */
export type OfflineChannelControllerMessage = Readonly<{ channel: number; controller: number; value: number }>;

/**
 * The messages that restore the registered-parameter state (RPN, NRPN and their
 * data entry) the given controller messages leave, in the order the receiving
 * state machine reads them: each parameter that holds data behind its own
 * select, then the selection the messages left in force, the null included.
 * The messages are in stream order, every channel's mixed. The live chase reads
 * it through the `registeredParameterChase` port, not this state.
 */
export type OfflineRegisteredParameterChaseProjector = (
    messages: readonly OfflineChannelControllerMessage[]
) => readonly OfflineChannelControllerMessage[];
