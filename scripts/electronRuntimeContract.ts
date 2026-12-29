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
    version: '45.8.2',
    specifier: '45.8.2',
    integrity: 'sha512-m8Nk0X0bvjDBzMiFaOAW55ZuL/Bd8E76RpWfKCLDnQSNck+pVjAVybLfSAd5ju6boPpZsetOKpTs/7/RND9mTQ==',
    license: 'MIT',
    repository: 'https://github.com/electron/electron',
    revision: '829b69e8cb3579771a0412e5ba35f46aabc55de8',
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
            archive: 'electron-v45.8.2-darwin-arm64.zip',
            sha256: '4b70082b29acbb746d1a0d4f20290ca7f988f2c07a29a2082b2b3b88bac79b1e',
            ffmpegArchive: 'ffmpeg-v45.8.2-darwin-arm64.zip',
            ffmpegArchiveSha256: '82ad36e0e33d49ca1b8e24f018d0feb74f642c1f8c2f1d3d119a344d2fc1d40c',
            ffmpegSha256: '987be5c7e8cb6dc3ec4913f1078b85b5b91d04e53ebce392a9c7a01c3c56d028',
            noticesSha256: 'c53638bf45845d195cc3db2c21163eb4b515e7c8e4dd2d3637881d4be235f1b8',
        },
        {
            platform: 'linux',
            arch: 'arm64',
            archive: 'electron-v45.8.2-linux-arm64.zip',
            sha256: '95495383472fad0dd0ad369db46ec53b59ec74b47ce44efc3f67011b8b31eecc',
            ffmpegArchive: 'ffmpeg-v45.8.2-linux-arm64.zip',
            ffmpegArchiveSha256: 'e91052de32e4795e85b4c9578f6cc1e306303204b58078c1b72644bce84a5dfa',
            ffmpegSha256: '07637ea54da4e356d0b7a77885f956d6017b21388516be81459d44225f1731c2',
            noticesSha256: 'c53638bf45845d195cc3db2c21163eb4b515e7c8e4dd2d3637881d4be235f1b8',
        },
        {
            platform: 'linux',
            arch: 'x64',
            archive: 'electron-v45.8.2-linux-x64.zip',
            sha256: 'fac4e412c83c71d4fe78c098aba46486db84e76e7511bce28dfe914ee2c737a3',
            ffmpegArchive: 'ffmpeg-v45.8.2-linux-x64.zip',
            ffmpegArchiveSha256: '65ff7234ca4d1e75eac7b188fb02c055b5b502b05b6c5ee4a7b4da250471de17',
            ffmpegSha256: '3e3c1777b268e76a7433e778f0a0e9668e468f70368f5efc0f64266d1f1d587c',
            noticesSha256: 'c53638bf45845d195cc3db2c21163eb4b515e7c8e4dd2d3637881d4be235f1b8',
        },
        {
            platform: 'win32',
            arch: 'x64',
            archive: 'electron-v45.8.2-win32-x64.zip',
            sha256: '995589212d0daceb6e37e828dcc565765c343aba9bf2b7acbc4f912c8b1be3b3',
            ffmpegArchive: 'ffmpeg-v45.8.2-win32-x64.zip',
            ffmpegArchiveSha256: '4b751554d9d914290c8292622df5997cfa8fd5055b63d1704b601bcf051418f1',
            ffmpegSha256: '22996d33741bc8eeea2417d739d22b73fe810647303c14b5843196268c8ba4d7',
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
