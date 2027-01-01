# Rebuild or replace Electron FFmpeg in Sourdaw

Use the version and source revisions from the package's `legal/ELECTRON-SOURCES.json`.
Look under `Contents/Resources` on macOS or `resources` on Windows and Linux.
The [repository copy](../public/legal/ELECTRON-SOURCES.json) describes the runtime
pinned by that checkout. The upstream links below document Electron 45.8.2.
For another runtime, read the same files at the Electron and Chromium revisions
recorded for your package.

## Prepare the matching source tree

Use a native host for the package target. Set up Electron Build Tools and the
upstream build prerequisites for that host. On Windows x64, use Visual Studio
with the required Windows SDK and set `DEPOT_TOOLS_WIN_TOOLCHAIN=0` before
syncing to use the local toolchain. On Linux x64, let the sync hooks provision the
pinned sysroot after installing the host build dependencies. On macOS arm64,
use the pinned Electron checkout's Xcode and SDK requirements.
[Build Tools](https://github.com/electron/electron/blob/829b69e8cb3579771a0412e5ba35f46aabc55de8/docs/development/build-instructions-gn.md#setting-up-electronbuild-tools-recommended) ·
[Windows prerequisites](https://github.com/electron/electron/blob/829b69e8cb3579771a0412e5ba35f46aabc55de8/docs/development/build-instructions-windows.md#prerequisites) ·
[Local Windows toolchain](https://github.com/electron/electron/blob/829b69e8cb3579771a0412e5ba35f46aabc55de8/docs/development/build-instructions-gn.md#im-being-asked-for-a-usernamepassword-for-chromium-internalgooglesourcecom) ·
[Linux prerequisites](https://github.com/electron/electron/blob/829b69e8cb3579771a0412e5ba35f46aabc55de8/docs/development/build-instructions-linux.md#prerequisites) ·
[macOS prerequisites](https://github.com/electron/electron/blob/829b69e8cb3579771a0412e5ba35f46aabc55de8/docs/development/build-instructions-macos.md#prerequisites)

Start with the release's exact source archives as the reference. In a new
workspace, configure an unmanaged Electron checkout and select the full
Electron revision from the manifest before syncing. Substitute that revision
for `<electron-revision>`. [Electron checkout instructions](https://github.com/electron/electron/blob/829b69e8cb3579771a0412e5ba35f46aabc55de8/docs/development/build-instructions-gn.md#getting-the-code)

```sh
gclient config --name src/electron --unmanaged https://github.com/electron/electron
git clone --no-checkout https://github.com/electron/electron.git src/electron
git -C src/electron checkout --detach "<electron-revision>"
gclient sync --with_branch_heads --with_tags
```

Electron's `DEPS` selects Chromium, whose `DEPS` selects
`src/third_party/ffmpeg`. During sync, the Electron patch hook uses
`patches/config.json` and applies the full `patches/ffmpeg/.patches` series in
order. Verify that the manifest's Chromium and FFmpeg base revisions are
ancestors of `HEAD` in `src` and `src/third_party/ffmpeg`, respectively, and
inspect the patch commits above those bases. Make your changes to the patched
FFmpeg tree after sync. [Electron dependencies and hooks](https://github.com/electron/electron/blob/829b69e8cb3579771a0412e5ba35f46aabc55de8/DEPS) ·
[Chromium's FFmpeg revision](https://github.com/chromium/chromium/blob/cabfd9f86d24cac5d80b14fe5922086df8517f4d/DEPS#L540) ·
[Electron patch configuration](https://github.com/electron/electron/blob/829b69e8cb3579771a0412e5ba35f46aabc55de8/patches/config.json#L4) ·
[FFmpeg patch order](https://github.com/electron/electron/blob/829b69e8cb3579771a0412e5ba35f46aabc55de8/patches/ffmpeg/.patches)

## Build the shared library

Use Electron's `release.gn` configuration. It enables the shared FFmpeg library
and inherits Chrome branding and proprietary codec support from `all.gn`. This
is the stock proprietary-codecs configuration; the FFmpeg bundled in Sourdaw's
desktop packages is the non-proprietary `ffmpeg-v...` build described below.
The sync hooks fetch the profile-guided optimization inputs. To fetch them
explicitly, run
`python3 src/electron/script/pgo/download-profiles.py --targets <platform>,v8-builtins`
from the workspace root. Use `macos-arm64`, `win-x64`, or `linux-x64` for
`<platform>`. The matching files under `build/pgo_profiles` pin the profile
names and digests. [Release arguments](https://github.com/electron/electron/blob/829b69e8cb3579771a0412e5ba35f46aabc55de8/build/args/release.gn) ·
[Shared arguments](https://github.com/electron/electron/blob/829b69e8cb3579771a0412e5ba35f46aabc55de8/build/args/all.gn#L53-L54) ·
[Profile download and verification](https://github.com/electron/electron/blob/829b69e8cb3579771a0412e5ba35f46aabc55de8/build/pgo_profiles/README.md)

From the workspace root, configure for your host. Use PowerShell on Windows.
[Release build setup](https://github.com/electron/electron/blob/829b69e8cb3579771a0412e5ba35f46aabc55de8/.github/workflows/pipeline-segment-electron-build.yml#L211-L233)

**Windows x64 and Linux x64**

```sh
e init -f --root=. --out=Default release --import release --target-cpu x64
```

**macOS arm64**

```sh
e init -f --root=. --out=Default release --import release --target-cpu arm64
```

After configuring, run the same build command on each platform.
[Release build command](https://github.com/electron/electron/blob/829b69e8cb3579771a0412e5ba35f46aabc55de8/.github/actions/build-electron/action.yml#L163-L195)

```sh
e build --target electron:release_build
```

Retrieve the library from `src/out/Default/dist.zip`. It contains `ffmpeg.dll`
on Windows, `libffmpeg.so` on Linux, and `libffmpeg.dylib` inside the Electron
framework on macOS. The official Linux archive includes a stripping step. A
local rebuild can produce different bytes from the upstream package. Verify
that it works in the app using the replacement procedure below.
[Distribution rules](https://github.com/electron/electron/blob/829b69e8cb3579771a0412e5ba35f46aabc55de8/BUILD.gn#L2129-L2156)

Electron's standalone `ffmpeg-v<version>-<platform>-<arch>.zip` is the FFmpeg
build Sourdaw ships. Its pinned `build/args/ffmpeg.gn` imports `all.gn` and sets
`is_component_ffmpeg = true`, `ffmpeg_branding = "Chromium"`, and
`proprietary_codecs = false`, so it excludes the AAC and H.264 software decoders.
The stock `release` configuration above inherits proprietary codecs and rebuilds
Electron's stock proprietary-codecs library. To rebuild the configuration Sourdaw
ships, build with the non-proprietary `build/args/ffmpeg.gn` arguments instead of
the stock `release` arguments.
[Standalone build step](https://github.com/electron/electron/blob/829b69e8cb3579771a0412e5ba35f46aabc55de8/.github/actions/build-electron/action.yml#L342-L348) ·
[Standalone arguments](https://github.com/electron/electron/blob/829b69e8cb3579771a0412e5ba35f46aabc55de8/build/args/ffmpeg.gn)

## Test a local replacement

Quit Sourdaw and its helper processes. Work in a private, writable copy of the
app and save the original library outside that copy. Use a replacement built
for the same platform and CPU that preserves the Electron FFmpeg interface.

- **macOS arm64.** Copy `Sourdaw.app` from the mounted DMG or extracted ZIP.
  Replace `Contents/Frameworks/Electron Framework.framework/Versions/A/Libraries/libffmpeg.dylib`
  inside the copy. Apply ad-hoc signing to the changed library, its enclosing
  framework, and the app, in that order. Preserve the existing entitlements and
  hardened runtime flags where present. Run `codesign --verify --deep --strict`
  on the modified bundle, then launch it. [Sourdaw package layout](../scripts/release-proof/contracts.ts) ·
  [Apple's nested signing instructions](https://developer.apple.com/library/archive/technotes/tn2206/_index.html)
- **Windows x64.** Install the NSIS package and copy its installed directory to
  a writable location. Replace `ffmpeg.dll` alongside `Sourdaw.exe` and launch
  that executable from the copy. [Electron Windows archive layout](https://github.com/electron/electron/blob/829b69e8cb3579771a0412e5ba35f46aabc55de8/script/zip_manifests/dist_zip.win.x64.manifest)
- **Linux x64.** Run the AppImage with `--appimage-extract` from a writable
  directory. Replace `libffmpeg.so` beside the executable in `squashfs-root`,
  then run `./squashfs-root/AppRun`. [AppImage extraction](https://docs.appimage.org/user-guide/run-appimages.html#extract-the-contents-of-an-appimage) ·
  [Sourdaw package smoke route](../scripts/smokeDesktopPackage.ts)

In a scratch project, import and play a short audio file that the replacement
is expected to support. Verify that the Web Audio decode succeeds. Sourdaw can
fall back to its WASM decoder, so check the app log for the Web Audio failure
message before counting the import as evidence. Confirm that a process involved
in the operation loaded the library from the modified copy. Inspect its loaded
files on macOS with `lsof -p <pid>`,
its loaded modules in 64-bit PowerShell with `Get-Process -Id <pid> -Module`,
or its mappings on Linux in `/proc/<pid>/maps`. Record the replacement library's
digest, observed module path, and media result. Repeat on each target before
claiming that the modified library loads and works. [Sourdaw audio decode path](../src/modules/AudioEngine/useCases/decodeAudioFileBuffer.ts)

## Accompany a public download with its source

Offer the exact Sourdaw source and matching Electron FFmpeg source and build
material beside the desktop downloads. Include the FFmpeg base tree, the full
ordered Electron patches, compilation and installation inputs, and instructions
to obtain the pinned Chromium dependencies and rebuild the shared library. Keep
the Electron license, bundled notices, and relinking directions with the package.
[Sourdaw relinking notice](../public/legal/RELINKING.md) · [Release proof](release.md#release-proof)

For each format, record the final download's SHA-256 and the hashes of the
FFmpeg library and notices found after installing or extracting that download.
Bind them to the matching source revisions, source archive digests, and build
recipe. Record the upstream runtime separately. If signing changes the packaged
library, retain its pre-sign digest and verify the signing step and final digest.
Distribution signing and verification apply to the public artifact. The replacement
test uses a private app copy. [Sourdaw distribution prerequisites](architecture/10-desktop-packaging.md#distribution-prerequisites)
