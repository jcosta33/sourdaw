type LoopStationCapturePort = {
    isRecordingEngaged: () => boolean;
};

let registeredPort: LoopStationCapturePort | null = null;

/**
 * Transport may not import SessionLauncher, which owns the Loop Station, so the composition
 * root fills this from SessionLauncher's contract surface.
 */
export const loopStationCapturePort = {
    configure(port: LoopStationCapturePort): void {
        registeredPort = port;
    },
    /** Reading before registration throws: answering "not recording" would let a seek drop the pass. */
    read(caller: string): LoopStationCapturePort {
        if (registeredPort === null) {
            throw new Error(
                `${caller}: the Loop Station capture reader is not registered; call registerSupportingServicePorts() from #/app/registerSupportingServicePorts (bootstrap does this)`
            );
        }
        return registeredPort;
    },
};
