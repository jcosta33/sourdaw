type TrackColorProvider = () => string;

let trackColorProvider: TrackColorProvider | null = null;

export const commandTrackDefaultsPort = {
    reserveTrackColor(): string {
        if (trackColorProvider === null) {
            throw new Error(
                'commandTrackDefaultsPort.reserveTrackColor: no track color provider is registered; call commandTrackDefaultsPort.setTrackColorProvider() from registerCorePorts() in src/app/bootstrap.ts'
            );
        }
        return trackColorProvider();
    },
    setTrackColorProvider(provider: TrackColorProvider): void {
        trackColorProvider = provider;
    },
};
