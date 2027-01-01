# Relinking LGPL Components

Every binary release must offer its exact Sourdaw source archive beside the download under terms
that permit modification and relinking. Install that archive's pinned Node and pnpm versions, then
install dependencies from its lockfile. Desktop releases must also include the complete corresponding
source and build material required to rebuild the shipped Electron FFmpeg library. Do not distribute
a binary without the matching archive. Do not distribute a desktop binary without the matching
Electron FFmpeg source and build material.

Use the corresponding-source bundle produced by `scripts/releaseProof.ts assemble-source` (verified
by `scripts/releaseProof.ts check-source`) when publishing binary releases that distribute the Faust
compiler WASM or lamejs. That bundle carries Git source archives, commit objects and `.trees` Git
tree-object packs for Sourdaw, Electron, FFmpeg, Faust (`faust`), the Faust libraries (`faustlibraries`)
and `lamejs`, plus Electron build inputs, alongside `corresponding-source-proof.json`. Source releases
distributing Faust compiler WASM or lamejs should
publish the matching release corresponding-source bundle alongside the Sourdaw source archive.
Publishing those release assets is a separate step and is not automated by `assemble-source`.

## FaustWasm

The runtime package is 0.20.2 under LGPL-2.1-or-later. Its npm gitHead is recorded honestly in
[SOURCES.json](./SOURCES.json); that upstream archive was unavailable. The wrapper's corresponding
source is shipped as `public/legal/faustwasm-0.20.2-corresponding-source.tar.gz` (SHA-256
`7a6f0939e8905e40b7733f8e17cf5c806f3c89fb6c5291985dcc6deb883b3682`).

1. Extract the capsule and follow its `README.md`. `node provision.mjs ../faust-build-cache` verifies
   source inputs and installs the exact locked build tools without lifecycle scripts. Modify the editable
   wrapper/worklet TypeScript, then rebuild with `node build.mjs ./rebuilt-first`. That verification recipe
   requires released bytes; after intentional source modifications, retain its build steps and update the
   expected executable hashes to describe your replacement. Install the rebuilt wrapper as
   `@grame/faustwasm`, preserving Sourdaw's import name. The three small worklet entrypoints and their
   build script are explicitly labeled Sourdaw reconstructions, independently verified against released
   executable bytes; they are not claimed to come from the unavailable upstream commit.
2. To modify the compiler, use the version-matched Faust compiler archive
   `source/faust-21884a6d63713ff99dca2fef95c33aecaedfe643.tar.gz` and libraries archive
   `source/faustlibraries-42fab480c778df7bad5c6b620ca4fd005b2bfe9b.tar.gz` from the accompanying
   corresponding-source bundle. Their pinned upstream references are
   https://github.com/grame-cncm/faust/archive/21884a6d63713ff99dca2fef95c33aecaedfe643.tar.gz and
   https://github.com/grame-cncm/faustlibraries/archive/42fab480c778df7bad5c6b620ca4fd005b2bfe9b.tar.gz,
   and [SOURCES.json](./SOURCES.json) records both commits under `faustwasm` `sources` (`faust-core` and
   `faust-libraries`). The wrapper capsule also includes all 55 exact bundled library source files and maps
   their original paths to installed paths.

    Extract `source/faust-21884a6d63713ff99dca2fef95c33aecaedfe643.tar.gz` into `<work>/faust` and
    `source/faustlibraries-42fab480c778df7bad5c6b620ca4fd005b2bfe9b.tar.gz` into `<work>/faust/libraries`
    (`mkdir -p <work>/faust/libraries` first; each archive wraps its files in `<prefix>-<commit>/`, so pass
    `--strip-components=1` to `tar -xzf <archive> -C <dir>`). The `libraries` path in the `faust` commit is a
    Git submodule (gitlink) placeholder; extracting the libraries tree there puts the library sources at the
    exact `../libraries` path that `build/Makefile` resolves from `<work>/faust/build` (the working directory
    of `make -C <work>/faust/build wasmlib`), so `../libraries` is `<work>/faust/libraries`, not
    `<work>/libraries`. The `wasmlib` target copies the `*.lib` files from that `libraries` root and its
    Makefile-listed `.lib` subdirectories (see `wasmlib` in `build/Makefile` for the authoritative list) plus
    `../architecture/webaudio/mixer32.wasm` and `mixer64.wasm` from the `faust` tree.

    Install and activate an Emscripten SDK so `emcc` and `em++` are on `PATH`, and install CMake and GNU
    make. Upstream `build/Makefile` (`VERSION := 2.90.19`) and `build/emcc/CMakeLists.txt` (`CMAKE_CXX_COMPILER`
    set to `em++` and `WASM_LINK_FLAGS`) are authoritative for compiler and linker flags. Upstream
    `build/Makefile` copies `libfaust-wasm.*` into `build/lib` at the end of `wasmlib` but never creates
    that directory, which is absent from a fresh source checkout, so create it first and run:

    ```sh
    mkdir -p <work>/faust/build/lib
    make -C <work>/faust/build wasmlib
    ```

    This produces `build/lib/libfaust-wasm.js`, `build/lib/libfaust-wasm.wasm` and
    `build/lib/libfaust-wasm.data` under `<work>/faust/`; replace the three files under `public/faust/`.
    Wrapper byte-reproduction is proven for the wrapper only: a compiler WASM rebuild was not part of the
    wrapper byte-reproduction proof, and Sourdaw has not established byte-equivalence of this recipe's
    output with the shipped `libfaust-wasm.wasm` (2.90.19 version match and commit `21884a6d` are verified,
    not proven by binary hash). Another interface-compatible LGPL compiler version may also be used.

3. Run `pnpm build` for web or `pnpm desktop:build` for desktop. Preserve the component's license,
   attribution and corresponding source when distributing your replacement.

## lamejs

The shipped `@breezystack/lamejs` package is version 1.2.7 (package license `LGPL-3.0`; Sourdaw records
it as `LGPL-3.0-only` in [SOURCES.json](./SOURCES.json)). Its source commit
`1fb0ef5fa177413107e2e107d054a9b994e3f79c` comes from
`https://github.com/gideonstele/lamejs` and is recorded in `SOURCES.json` `sources` with relationship
`npm-gitHead`. The modifiable source entry is `src/js/index.js` under `src/js/`.

1. Extract `source/lamejs-1fb0ef5fa177413107e2e107d054a9b994e3f79c.tar.gz` from the corresponding-source
   bundle (or the pinned `SOURCES.json` archive URL) with its top-level revision directory stripped so
   `package.json`, `pnpm-lock.yaml`, `vite.config.ts` and `src/js/` are at the working root. Edit the
   sources under `src/js/`.
2. Use pnpm 8 (`pnpm-lock.yaml` declares `lockfileVersion: '6.0'`) and run `pnpm install --frozen-lockfile`,
   then `pnpm build`. The package `build` script runs `vite build`; `vite.config.ts` builds ES and IIFE
   bundles from `./src/js/index.js` into `dist/` (`dist/lamejs.js` and `dist/lamejs.iife.js`, the package's
   `module` and `main` entries). Upstream `vite.config.ts` also declares a copy from `./src/type.d.ts`,
   which is absent at this commit, while `package.json` `types`/`exports` and `files` reference the root
   `type.d.ts` — keep root `type.d.ts` at the package root when packaging (or point the local copy source
   at `./type.d.ts` if you want it copied into `dist/`). Sourdaw imports `{ Mp3Encoder }` from
   `@breezystack/lamejs`. Byte-identical reproduction of the published package's prebuilt
   `dist/lamejs.js` is not established here; rebuilding modified source is what this recipe enables.
   Retain the LAME license notices when distributing packages: `public/legal/LGPL-3.0-and-GPL-3.0.txt`
   (the `LGPL-3.0` text) and `public/legal/lamejs-NOTICE.txt` already ship under `public/legal/` and must
   remain in distributed packages alongside the upstream `LICENSE`.
3. Pack the rebuilt checkout (`pnpm pack`) or point a package override at the rebuilt directory, then
   install it as `@breezystack/lamejs` without changing Sourdaw's import name or the package `exports`
   shape (for example, a downstream `pnpm.overrides` entry mapping `@breezystack/lamejs` to the rebuilt
   tarball or `file:` directory). Run `pnpm build` for web or `pnpm desktop:build` for desktop.

## Electron FFmpeg

Desktop packages ship Electron's official non-proprietary `libffmpeg` build, distributed by Electron
as `ffmpeg-v<version>-<platform>-<arch>.zip` and pinned in
[ELECTRON-SOURCES.json](./ELECTRON-SOURCES.json). It is built from FFmpeg revision
`9db86ce5b5b454dfc96c435f9f0723012980c37f` under LGPL-2.1-or-later and excludes the AAC and H.264
software decoders, while retaining MP3, FLAC, Vorbis and Opus decoders.

1. Build an ABI-compatible FFmpeg library from revision
   `9db86ce5b5b454dfc96c435f9f0723012980c37f`, pinned in
   [ELECTRON-SOURCES.json](./ELECTRON-SOURCES.json), or another compatible LGPL version. Build it with
   a configuration compatible with that non-proprietary library, and do not reintroduce unlicensed
   AAC or H.264 software decoders into a replacement you distribute.
2. Replace `libffmpeg.dylib` inside the macOS Electron framework, `libffmpeg.so` on Linux, or
   `ffmpeg.dll` on Windows.
3. Repackage the application. Re-sign macOS and Windows packages after replacement.

The stock packaging path verifies the library it ships. Its `afterExtract` hook replaces Electron's
bundled `libffmpeg` with Electron's pinned non-proprietary build, and its `afterPack` hook rejects a
packaged library whose SHA-256 differs from the `ffmpegSha256` pinned in
[ELECTRON-SOURCES.json](./ELECTRON-SOURCES.json) and `scripts/electronRuntimeContract.ts`.
`pnpm release:proof` checks the packaged macOS `libffmpeg.dylib` against that pinned build, allowing
for signing changes, and records its digest. A replacement built from modified source therefore
needs matching pins and hooks: update the pinned digests and packaging hooks so they stage and
accept your replacement, or replace the library after packaging and re-sign the package. Desktop
builds use ad-hoc macOS signing by default; rebuilding repacks and re-signs the modified
application.
