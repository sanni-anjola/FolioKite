# Development guide

For work after the first beta, see the [M6 reader guide](notes/M6.md), [M7 password guide](notes/M7.md), [M8 form guide](notes/M8.md), [M9 Fill & Sign guide](notes/M9.md), [M10 review guide](notes/M10.md), [several changes in one copy](notes/one-save.md) and [reader roadmap](reader-roadmap.md).

FolioKite is a [Tauri 2](https://v2.tauri.app) app with a Rust core and a React interface. It runs [qpdf](https://github.com/qpdf/qpdf) and [Tesseract](https://github.com/tesseract-ocr/tesseract) as separate programs.

| Folder | Contents |
| --- | --- |
| `apps/desktop` | The Tauri app and its commands |
| `packages/ui`, `packages/client` | Interface, PDF rendering and the bridge to Rust |
| `crates/core`, `crates/engines` | Page rules, PDF, image and OCR work |
| `scripts` | Staging the engines, building and packaging |
| `licenses/windows` | License texts for the libraries in the Windows app |
| `docs/notes` | Design notes and measurements from each milestone |

## Set up

Install Node (see `.node-version`), pnpm (see `package.json`), Rust, the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) for your system, qpdf 11.7 or newer, Tesseract 5 with English data, and Python 3.12 for the signature tools.

- **Mac:** `brew install qpdf tesseract`
- **Windows:** `choco install qpdf tesseract`. Set `QPDF_BIN` to the folder that contains `qpdf.exe`.
- **Ubuntu:** `sudo apt install qpdf tesseract-ocr tesseract-ocr-eng`

Then run:

```sh
pnpm install --frozen-lockfile
pnpm setup:signatures
node scripts/engine.mjs
pnpm dev
```

`scripts/engine.mjs` copies the engines into the app and writes the third-party notices. Run it again after updating qpdf or Tesseract. It stops if a bundled library has no license text. For a new Windows library, add the text to `licenses/windows` and an entry to `scripts/windows.mjs`.

## Test

```sh
cargo fmt --all --check
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo test --locked --workspace
pnpm typecheck
pnpm lint
pnpm test
```

Some slower tests are ignored by default because they need generated scans or a special drive. Each one says what it needs. The notes for [large files](notes/M1.md) and [OCR](notes/M4.md) explain how to generate the scans.

To test refusal on an exFAT volume without exclusive renames or hard links, mount the volume and run the following command.

```sh
FOLIOKITE_EXFAT=/path/to/folder cargo test -p foliokite-engines --lib exfat_volume -- --ignored
```

## Package

`pnpm package:local` builds an installer with checksums and notices in `output/desktop/M5`. It never replaces an existing installer. To use another folder, run `pnpm desktop` and then `node scripts/package.mjs <folder>`.

A Mac build needs the macOS version its Homebrew engines were built for, or newer. That's usually the version you build on, so share the builds from GitHub Actions instead of your own.

## Release

1. Set `version` in the root `Cargo.toml`. It's the only place the version is set. Run `cargo check` to update `Cargo.lock`. Linux can treat `0.1.0-beta.1` as newer than `0.1.0`, so follow a beta with a higher number, such as `0.1.1`.
2. Update `.github/release-notes.md`: what's new, what to check and the download sizes. Remove the beta note for a stable release. Keep `{version}` in the download links, because the release workflow fills it in. To retake the README's pictures, run `M5_GUIDE=1 pnpm test installation`.
3. Commit, push to `main` and wait for the [Desktop workflow](../.github/workflows/desktop.yml) to pass. Check that the macOS version in its log still matches the README and the release notes.
4. Push a matching tag, such as `v0.2.0`. The [release workflow](../.github/workflows/release.yml) builds every installer and creates a draft release. A tag with a hyphen, such as `v0.2.0-beta.1`, is marked as a pre-release.
5. Try the installers, then publish the draft.
6. Update the version and sizes in the README's download links. Do this after publishing, because the links don't work before then.
