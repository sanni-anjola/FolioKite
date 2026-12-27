# FolioKite

An offline PDF workspace built with Rust, Tauri 2 and React.

**M4** is ready to try on Apple Silicon. Open a scan and choose **OCR** to add searchable English text. Select pages, keep browsing during recognition and check uncertain words against the page before saving a copy. See the [OCR guide, benchmarks and limitations](docs/M4.md).

Choose **Merge PDFs** or **Images to PDF** on the home screen. Open a single PDF and choose **Organize** to reorder pages, split, extract or export them as PNG or JPEG files. Drag a selection or move it directly to a numbered position. See the [organizer guide and large-file results](docs/M3.md).

Open or drop a PDF and choose **Compress** for a recommendation. Review the projected sizes when available, or enter an optional limit in KB or MB. Compare **Original** and **Result** on any page. **Make smaller** starts again from the original. **Save result** writes a separate copy. All processing stays on your device.

Use **Resize** for A4, A5, Letter or custom paper sizes. Rotate pages before compressing or resizing to include the rotations in the result. Use **Try a sample PDF** to explore the editor and press **?** for shortcuts.

Mac builds include qpdf, Tesseract and English language data and use an ad hoc signature. They have not been notarized, so macOS blocks a downloaded copy until you choose **Open Anyway** in Privacy & Security. Windows and Linux builds are configured in [CI](.github/workflows/desktop.yml) and still need validation on those systems.

## Run locally

Use Node from `.node-version`, pnpm from `package.json`, Rust from `rust-toolchain.toml`, and the [Tauri 2 system prerequisites](https://v2.tauri.app/start/prerequisites/). Install qpdf 11 or newer. The Mac packaging script expects Homebrew qpdf and tesseract. Linux uses /usr/bin/qpdf. For Windows, set QPDF_BIN to the installation directory containing qpdf.exe and its DLLs and include it on PATH.

For offline OCR on Windows, install Tesseract 5 under `%ProgramFiles%\Tesseract-OCR` with `tessdata/eng.traineddata` and `tessdata/pdf.ttf`. On Debian or Ubuntu install `tesseract-ocr` and `tesseract-ocr-eng`. Missing OCR dependencies leave other tools available.

```sh
pnpm install --frozen-lockfile
node scripts/engine.mjs
pnpm dev
```

Run `pnpm desktop` for a release build in `target/release/bundle/`. On macOS and Windows the prebuild step stages native dependencies into the app. The Debian package depends on system qpdf, Tesseract and English OCR data. The optional `pnpm dev:web` starts a browser UI test adapter. It supports preview and rotation with a 64 MiB input limit and does not represent the desktop processing path.

`pnpm package:local` also creates a disk image or installer with checksums and notices in `output/desktop/M5`. Pass another folder to keep an earlier build. A Mac build requires the macOS version its Homebrew engines were built for or newer, usually the version you build on. CI builds on macOS 15 and prints the exact minimum, which was 15.8.2 on the first run. Check that `.github/release-notes.md` still matches before publishing.

## Release

1. Set `version` in `apps/desktop/src-tauri/tauri.conf.json` and commit.
2. Push a matching tag, such as `v0.1.0`. The [release workflow](.github/workflows/release.yml) tests and packages the app for Apple silicon Macs, Windows and Linux.
3. Review the draft on the Releases page, try the installers, and publish it.

Standard GitHub runners are free for public repositories.

## Verification

```sh
cargo fmt --all --check
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo test --locked --workspace
pnpm typecheck
pnpm lint
pnpm build
pnpm test
```

Playwright uses installed Chrome locally and Chromium in CI. See [M1 results and large-file verification](docs/M1.md) for additional tests. Python is only used for generating test data and independent verification.

## Project notes

- [Implementation plan](IMPLEMENTATION_PLAN.md)
- [M0 compression and OCR experiments](docs/M0.md)
- [M2 compression, page sizing and measurements](docs/M2.md)
- [M0 measurements](docs/m0-results.json)
- [M3 page organization and image conversion](docs/M3.md)
- [M4 searchable scans and accuracy checks](docs/M4.md)
