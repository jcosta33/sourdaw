export class SharedAssetSizeError extends Error {
    constructor() {
        super(
            'This cached audio exceeds the 512 MiB collaboration limit. Choose a shorter selection or place the supported original file.'
        );
    }
}
