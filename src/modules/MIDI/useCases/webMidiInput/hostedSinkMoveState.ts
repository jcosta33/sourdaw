/**
 * The hosted device the live input last reached by the project's structure:
 * one id, not a record of anything held (the engine owns that). Compared with
 * the next reading to see whether input stopped reaching that device.
 */
export type StructuralHostedSink = Readonly<{ trackId: string; deviceId: string }>;

export const hostedSinkMoveState: { sink: StructuralHostedSink | null } = {
    sink: null,
};
