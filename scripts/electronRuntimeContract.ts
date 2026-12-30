export type ElectronReleaseTarget = {
    platform: 'darwin' | 'linux' | 'win32';
    arch: 'arm64' | 'x64';
    archive: string;
    sha256: string;
    ffmpegArchive: string;
    ffmpegArchiveSha256: string;
    ffmpegSha256: string;
    noticesSha256: string;
};

export type ElectronRuntimeContract = {
    schemaVersion: 1;
    package: 'electron';
    version: string;
    specifier: string;
    integrity: string;
    license: 'MIT';
    repository: string;
    revision: string;
    licenseSha256: string;
    chromium: {
        version: string;
        repository: string;
        revision: string;
    };
    node: {
        version: string;
        repository: string;
        revision: string;
    };
    ffmpeg: {
        repository: string;
        revision: string;
        license: 'LGPL-2.1-or-later';
    };
    targets: ElectronReleaseTarget[];
};

export const MACOS_MINIMUM_SYSTEM_VERSION = '13.0';
export const MACOS_ELECTRON_FRAMEWORK_VERSION_PATH = 'Contents/Frameworks/Electron Framework.framework/Versions/A';
export const MACOS_ELECTRON_FFMPEG_PATH = `${MACOS_ELECTRON_FRAMEWORK_VERSION_PATH}/Libraries/libffmpeg.dylib`;

export const ELECTRON_RUNTIME_CONTRACT: ElectronRuntimeContract = {
    schemaVersion: 1,
    package: 'electron',
    version: '45.8.3',
    specifier: '45.8.3',
    integrity: 'sha512-Vw6IddBVwV6xCBpdLPOl7aPUUhLI7ZWbA7733YU1TXKj16d2tJ+5/6IsRA9K37Y9JtHNDE7NRn6ufcHYH8KrtA==',
    license: 'MIT',
    repository: 'https://github.com/electron/electron',
    revision: '3063fa910c04f81378d6d50fe1927cad605131bf',
    licenseSha256: '5154e165bd6c2cc0cfbcd8916498c7abab0497923bafcd5cb07673fe8480087d',
    chromium: {
        version: '156.0.8078.159',
        repository: 'https://chromium.googlesource.com/chromium/src',
        revision: 'cabfd9f86d24cac5d80b14fe5922086df8517f4d',
    },
    node: {
        version: 'v24.24.0',
        repository: 'https://github.com/nodejs/node',
        revision: '5ce7963b998f5e944b6f18def1dbe23e7e2e164d',
    },
    ffmpeg: {
        repository: 'https://chromium.googlesource.com/chromium/third_party/ffmpeg',
        revision: '9db86ce5b5b454dfc96c435f9f0723012980c37f',
        license: 'LGPL-2.1-or-later',
    },
    targets: [
        {
            platform: 'darwin',
            arch: 'arm64',
            archive: 'electron-v45.8.3-darwin-arm64.zip',
            sha256: '84f1ec67f762bcdefc201c230cbbf289259e9e095ff7327094f6a3c9776a9cb2',
            ffmpegArchive: 'ffmpeg-v45.8.3-darwin-arm64.zip',
            ffmpegArchiveSha256: '28f248207ee3eb984be9ea1a435ab6c59cb2fe461faad4d1f9326facf3d76a5a',
            ffmpegSha256: '9968fca06aed6753ce2f6079c01d9455e80e63afe900377bd82b4990f79b57f6',
            noticesSha256: 'c53638bf45845d195cc3db2c21163eb4b515e7c8e4dd2d3637881d4be235f1b8',
        },
        {
            platform: 'linux',
            arch: 'arm64',
            archive: 'electron-v45.8.3-linux-arm64.zip',
            sha256: '25f49e194042f771abd72b5524ed4750112d4da7101a3ee35f788c8ddbe1f447',
            ffmpegArchive: 'ffmpeg-v45.8.3-linux-arm64.zip',
            ffmpegArchiveSha256: '9fc39b70e8f6573914fe3c4a06f1fb57b53fa8c6ce1867c88478aebaa7073df3',
            ffmpegSha256: 'bf0532599fcc7c6a75ab79a01c93473c5cc757f12c05b7dc3ca72f6b3e27e755',
            noticesSha256: 'c53638bf45845d195cc3db2c21163eb4b515e7c8e4dd2d3637881d4be235f1b8',
        },
        {
            platform: 'linux',
            arch: 'x64',
            archive: 'electron-v45.8.3-linux-x64.zip',
            sha256: '274b637d90afc70e027efac2423161769b4ccc953c3af248d0287af6e6fe5d4c',
            ffmpegArchive: 'ffmpeg-v45.8.3-linux-x64.zip',
            ffmpegArchiveSha256: 'd3eaad314a5516f3e8c3a24c208cf9859ac8742dae56aad351d793b9fe2c6dd6',
            ffmpegSha256: 'ff6693d83c30fc1e2bc791abf4750f4b4ae832be75430bd09468649381ed6eae',
            noticesSha256: 'c53638bf45845d195cc3db2c21163eb4b515e7c8e4dd2d3637881d4be235f1b8',
        },
        {
            platform: 'win32',
            arch: 'x64',
            archive: 'electron-v45.8.3-win32-x64.zip',
            sha256: 'ecd177071a451c969516cc945187ea1c9dcd5c95804c852081e8d36a994c7600',
            ffmpegArchive: 'ffmpeg-v45.8.3-win32-x64.zip',
            ffmpegArchiveSha256: 'c6eb904d882aa9bcf561947b23b31176904285629ce8cb6dcf49c564b099ea8a',
            ffmpegSha256: '3b86b373764a06ad7ce62519714e9b79c26fdd6ccfa945d3b4aab562e354d513',
            noticesSha256: '438eec3367c72097014af514ec0b7ddb3c8cc0830f7f699ab396931ed96ee888',
        },
    ],
};

const ARCH_NAMES: Readonly<Record<number, string>> = {
    0: 'ia32',
    1: 'x64',
    2: 'armv7l',
    3: 'arm64',
    4: 'universal',
};

export function electronReleaseTarget(
    platform: string,
    arch: number,
    contract: ElectronRuntimeContract = ELECTRON_RUNTIME_CONTRACT
): ElectronReleaseTarget | undefined {
    const archName = ARCH_NAMES[arch];
    return contract.targets.find((target) => target.platform === platform && target.arch === archName);
}
