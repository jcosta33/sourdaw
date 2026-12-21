export type ElectronReleaseTarget = {
    platform: 'darwin' | 'linux' | 'win32';
    arch: 'arm64' | 'x64';
    archive: string;
    sha256: string;
    noticesSha256: string;
    ffmpegSha256?: string;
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
    version: '45.6.1',
    specifier: '45.6.1',
    integrity: 'sha512-HgOQLBBGC7adDbgrU/d75XczdR/MFledQootE+nLeXieizOCKaY32LmSb5yzz8MD7R4ILv8FF4ygkl8YmXk8Lw==',
    license: 'MIT',
    repository: 'https://github.com/electron/electron',
    revision: '5be310e6f2e0fe786f6496fb7cfbf113f99c8139',
    licenseSha256: '5154e165bd6c2cc0cfbcd8916498c7abab0497923bafcd5cb07673fe8480087d',
    chromium: {
        version: '156.0.8078.129',
        repository: 'https://chromium.googlesource.com/chromium/src',
        revision: '1a2e4e6fe632976b81792a677a258fff32de7c05',
    },
    node: {
        version: 'v24.23.0',
        repository: 'https://github.com/nodejs/node',
        revision: '77ab945455a12bfcef0b1dc6c4a0b1dc6c76cee5',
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
            archive: 'electron-v45.6.1-darwin-arm64.zip',
            sha256: 'dc75a922132e76691ab5fbbbd35c57faf0f584752ceb047cdb1cd207b3711eec',
            ffmpegSha256: '69293fe1de3c4dcb03790ca82646887298e5be803c8285a7863d4550b4884e18',
            noticesSha256: 'fc062f6fafed2689fda0d3e7d88b6375c9873fe18a73e38bebbca898cfc29618',
        },
        {
            platform: 'linux',
            arch: 'arm64',
            archive: 'electron-v45.6.1-linux-arm64.zip',
            sha256: '1943c907c218ad10579a0cab7b2a0e19c4ad3c3c0206f571de58b1cdba536213',
            noticesSha256: 'fc062f6fafed2689fda0d3e7d88b6375c9873fe18a73e38bebbca898cfc29618',
        },
        {
            platform: 'linux',
            arch: 'x64',
            archive: 'electron-v45.6.1-linux-x64.zip',
            sha256: 'c0970f342bf3d1483195437015f1bb0d319478f6c3d210d538ed21e4222f6a3c',
            noticesSha256: 'fc062f6fafed2689fda0d3e7d88b6375c9873fe18a73e38bebbca898cfc29618',
        },
        {
            platform: 'win32',
            arch: 'x64',
            archive: 'electron-v45.6.1-win32-x64.zip',
            sha256: 'e7677a96d51a3c6f4eb6b3d9fc68600f50720e31b9d9ce2f5afab1bbe091348d',
            noticesSha256: '18dafa1588a758ede0cd0026f2878c8d613a88b99f05930816307b4ec340228e',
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
