# FolioKite

*PDFs, scans and images, on your own computer.*

Desktop implementation plan • Proposed release 0.1 • Rust and Tauri 2

**M1 status** — [Apple Silicon desktop workflow verified](docs/M1.md). Windows and Linux packaging jobs are configured. Native checks on those systems and Intel Mac remain open.

## 1. What a friend should be able to do

Download an installer, open FolioKite, drop in a document, choose a tool, inspect the result and save a new file. Once the app and any optional tools are installed, this entire workflow should work in airplane mode. No account, upload, telemetry, local HTTP server or background service is needed.

Two tasks drive the first release.

1. **Shrink a large PDF.** Suggest a size based on its content, compare fine print, then save or choose Make smaller. Offer a custom ceiling only when needed.
2. **Make a scan searchable.** Recognize text from the original, preserve page appearance, then save with optional compression and verify search and selection.

Use **FolioKite** for display names and **foliokite** for internal package names. Keep the existing checkout path. Before distributing builds, confirm name availability, choose a stable application identifier under a namespace the maintainer controls and record it with the release configuration. A preliminary name search is not trademark clearance.

### Scope for the first group

| Milestone | Deliverable | How we accept it |
| --- | --- | --- |
| First working build | Inspect and rotate a PDF, save a copy | One real document survives open → edit → save → reopen on each target OS |
| PDF alpha | Suggest file sizes, resize pages, merge, split, extract, reorder, rotate and remove pages | A friend can prepare a document for an upload portal offline |
| Private 0.1 | Add JPG/PNG ↔ PDF and searchable English scans, finish installers and setup instructions | A friend on each supported OS can install and complete the two main tasks without a terminal |
| Later releases | Batch jobs, EPUB ↔ PDF, Office imports, additional OCR languages, optional engine downloads and signed updates | Add each conversion direction only after it passes its own test set |

Defer editing existing text, signing, redaction, password handling, cloud storage, accounts, subscriptions and arbitrary conversion between every format. No DRM removal. A web release has separate acceptance criteria in section 8.

## 2. First-run experience and everyday use

- **Home.** A drop area and an accessible file picker share the same import path. Show recent tools and a searchable list grouped under PDFs, Images and OCR. Keep filenames out of persistent history by default.
- **After import.** Confirm actual type and compatibility. Show file size, pages or chapters when available. For multiple files, show only compatible operations and explain any exclusion. Allow drag sorting and keyboard move buttons. Make the order explicit before merging.
- **Workspace.** Keep page thumbnails, main preview and tool controls visible together where space allows. Collapse the thumbnail strip on small windows. Offer undo and reset for changes to page selections. Render thumbnails lazily. Use system theme, visible focus, meaningful labels, keyboard shortcuts and progress announcements.
- **Processing.** Show the current stage, elapsed time and Cancel. Display percentages only when the engine reports measurable progress. Protect against duplicate submissions. On close, offer to cancel active work or keep the window open.
- **Result.** Show actual output bytes, warnings and a preview. Offer Save As, Show in Folder after save, and Start Again. Suggest names like report-compressed.pdf and scan-searchable.pdf. Preserve the source. Never automatically replace an existing file.
- **Settings → Converters.** List available features, detected engine version, setup instructions and a recheck button. Missing language data should affect only OCR. Bundle basic help locally.

## 3. Architecture and responsibilities

Use React, TypeScript, Vite and Tailwind for the interface. Use pnpm and Cargo workspaces with committed lockfiles. Start with one desktop application. Add a second application only when a web release is actually scheduled.

```text
apps/desktop/             Vite entry point and Tauri client
  src-tauri/              Tauri commands, native dialogs, per-window file access, packaging
packages/ui/              Shared React screens, tool settings, preview components
packages/client/          Typed operations, errors, transport interface and mock client
crates/core/              Rust operation schemas, validation, page plans, job policy
crates/engines/           Native PDF, image and OCR adapters plus process supervision
tests/fixtures/           Small synthetic or redistributable documents and expected results
docs/                     Build notes, engine inventory, platform test results and decisions
```

**Dependency rule.** UI components call a small client interface. Only the desktop implementation imports Tauri APIs. The Tauri layer owns native dialogs and translates selected files to job inputs. Rust core owns operation semantics, with no GUI, HTTP or shell dependencies. Native adapters own engine arguments and private staging paths. Keep the pure logic portable. External binaries will need a different execution environment on the web.

### One job from open to save

| Client operation | Behavior |
| --- | --- |
| `capabilities()` | Return supported inputs, outputs, options and reasons a tool is unavailable |
| `pickInputs()` / native drop | Register user-selected files in Rust, return opaque file IDs and safe display information |
| `inspect(fileId)` | Check type, size, structure, pages, encryption and applicable warnings |
| `start(request, onEvent)` | Validate a versioned operation and options, allocate a job ID and stream stage updates |
| `cancel(jobId)` | Stop queued or running work and clean incomplete output. Repeated calls are safe |
| `preview(resultId, page)` | Read a bounded preview from a staged result while the session owns it |
| `save(resultId)` / `discard(resultId)` | Commit through a native save dialog or release the staged result |

Implement the first operation as a Rust enum with typed options. Generate TypeScript bindings or validate shared JSON fixtures in CI so both sides agree on ranges, units, optional fields and errors. Example request for the compression milestone:

```json
{
  "schemaVersion": 1,
  "operation": "compressPdf",
  "inputs": ["file_01"],
  "options": { "quality": "auto" }
}
```

State transitions run from queued → inspecting → processing → validating → ready → saved or discarded. Failures and cancellation release resources. Preserve a ready result if the user dismisses Save As or the destination is unwritable. Use a [Tauri channel](https://v2.tauri.app/develop/calling-rust/#channels) for progress and a bounded binary read for previews. Avoid serializing whole PDFs as base64 JSON. Start with one heavy job at a time and allow the UI to remain responsive.

Use stable error codes such as unsupported input, protected document, converter missing, timeout, invalid output and insufficient space. Map each to a useful recovery action. A valid PDF that exceeds the target is a result with a warning.

## 4. Engines and conversion rules

| Area | Starting choice | Decision before shipping |
| --- | --- | --- |
| Preview | Locally packaged [PDF.js](https://github.com/mozilla/pdf.js), including worker, fonts and character maps | Check rendering and memory use on all three system webviews. Disable document scripting and external fetches |
| PDF transformations | Prototype [qpdf](https://qpdf.readthedocs.io/en/stable/cli.html) for page operations, checks and compression. Use [lopdf](https://github.com/J-F-Liu/lopdf) for page geometry in Rust | Prove rotation, selection, resource inheritance and page boxes on mixed documents. Ship one implementation per operation |
| Compression | qpdf for lossless and full-resolution image compression. Ghostscript for the M0 downsampling benchmark | Resolve distribution terms or qualify a native replacement before shipping. See [measurements](docs/M0.md) |
| Images | Rust image decoding and PDF embedding, PDF.js page rendering for export | Verify EXIF orientation, transparency, page dimensions, resolution and memory bounds |
| Searchable scans | Tesseract English text layer over the source or a reduced copy | Qualify a distributable rasterizer and validate text alignment on rotated and cropped pages |
| Later | Calibre for EPUB ↔ PDF and LibreOffice for Office → PDF | Evaluate each direction and packaging independently after 0.1 |

**Distribution decision.** Aim for self-contained PDF and image tools. Package approved binaries and dependencies for each architecture. Ship English OCR data when cleared for redistribution. Do not silently install additional software.

Track exact version, source, checksum, platform, required notices, redistribution terms and update owner for every shipped dependency. Review [qpdf](https://github.com/qpdf/qpdf), [Calibre](https://github.com/kovidgoyal/calibre) and [Artifex licensing](https://artifex.com/licensing) before choosing what to distribute or host. Treat the Ghostscript AGPL/commercial choice as an explicit decision. Launching an executable separately does not settle license questions.

### PDF behavior

- **Compress** suggests output sizes. Start with lossless optimization on text. For uniform scans estimate Detail, Balanced and Compact from a small sample. Label estimates clearly and omit unreliable predictions on mixed documents. Validate the selected full output, show actual bytes, and offer Make smaller from the original. Compact requires opt-in. Avoid rasterizing text. A custom maximum in decimal KB or MB is optional. If already under it, keep the original. Otherwise return the least aggressive validated fit or explain the miss and show the smallest improvement.
- **Large files** use 64-bit sizes, bounded previews and disk-backed jobs. Check scratch space and decoded pixel count before work. Keep only the best result and current trial. Benchmark memory by file size and page complexity. Avoid blanket upload-style caps.
- **OCR** reads original pixels page by page and adds an invisible text layer. Preserve existing selectable text. Flag uncertain recognition, let users inspect selections and test rotated, mixed and low-contrast pages before broadening support.
- **Resize pages** changes physical dimensions. Start with A4, A5, Letter and custom millimetres. Convert to PDF units, account for rotation, crop origin and page units, preserve aspect ratio and center the content. Fit without clipping. Transform supported link rectangles consistently or warn and decline unsupported cases. Verify page geometry to within 0.5 points.
- **Organize** stores an ordered list of source ID, one-based page number and rotation. Validate ranges, preserve deliberate duplicates and reject an empty output. Apply all edits once at export. For split, preflight names in a selected folder and report which outputs were saved if any write fails.
- **Protect fidelity.** Identify encrypted documents, signatures, forms and unsupported interactive features up front. Decline unsafe transformations for 0.1 with an explanation. Check bookmarks and links after page changes. Warn about losses before committing. Never promise preservation of digital signatures after a rewrite.

### Image behavior and deferred ebook work

- **EPUB → PDF.** Offer paper size, margins and base font size. Test title, author, cover, chapter order, table of contents, inline images and non-Latin text. Show the rendered PDF before saving.
- **PDF → EPUB.** Start with selectable, single-column text. Show a short extracted text sample and explain that layout will change. Detect likely scans or sparse text, flag complex layouts and stop on empty extraction. A future OCR step can help scanned books. Validate the EPUB package, spine and readable chapter text. Preview sanitized text without executing embedded HTML or loading remote resources. See [Calibre’s PDF input limitations](https://manual.calibre-ebook.com/conversion.html#convert-pdf-documents).
- **Images ↔ PDF.** Turn ordered JPG/PNG files into pages with fit and margin controls. Allow selected PDF pages to export as numbered JPG/PNG files with a resolution control. Process one page at a time and enforce pixel limits before allocation.

## 5. Local processing and failure handling

1. **Keep the desktop boundary narrow.** Configure [Tauri capabilities](https://v2.tauri.app/security/capabilities/) for the main window, restrict custom commands to intended callers and enforce a local content security policy. Use native dialogs and native drop events. Resolve IDs in Rust and check ownership on every call. Give the webview no arbitrary filesystem, network or shell access.
2. **Control converters.** Launch known executable paths directly with allowlisted arguments, private working directories, fixed internal filenames and minimal inherited environment. Verify expected versions. Never construct commands from filenames. Use OS process groups or Windows Job Objects for cancellation and timeouts. Cap stderr, disk use, memory and elapsed time. Move risky parsing into a supervised process where needed. Process separation alone does not provide a sandbox.
3. **Treat documents as untrusted.** Check actual signatures and structure. Bound page counts, decoded pixels and EPUB expansion. Reject archive traversal, unsafe links and external resource resolution. Test with a document that references a remote image. If an engine cannot prevent outbound requests, restrict that operation until network isolation or safe preprocessing is in place.
4. **Preserve originals.** Stage results in a private per-job directory. Reopen and verify them before offering Save As. Write to a temporary sibling of the destination, flush, then commit with collision protection. Reject source aliases, including hard links and symlinks. Check free space and handle mid-write disk exhaustion. On startup, remove only confirmed abandoned app-owned workspaces.
5. **Leave minimal traces.** Store theme, preferences and converter configuration locally. Keep diagnostic codes, versions and timings free of document names, paths and contents. Offer an explicit, reviewable diagnostic export. No automatic uploads or update checks in 0.1.

## 6. Build sequence and effort

Rough engineering effort for one experienced developer working full-time. These are planning estimates, with no commitment to public release dates. Re-estimate after the first two milestones. Allow extra calendar time for access to machines, signing and any licensing decisions.

| Order | Work and dependencies | Exit check | Days |
| --- | --- | --- | ---: |
| M0 · Feasibility complete | [PDF experiments](docs/M0.md) cover qpdf, downsampling, OCR and a 1 GB scan | Measurements, quality checks, licensing and release risks recorded | 2–3 |
| M1 · Desktop build verified on Apple Silicon | Scaffold workspaces, build a picker and preview, implement rotate → validate → save, set up CI builds on three OS families | Open the installed app on each platform, rotate a page offline and verify the source hash is unchanged | 4–6 |
| M2 · Size tools verified on Apple Silicon | [Local size tools](docs/M2.md) cover staged jobs, cancellation, estimates, progressive compression and page geometry | Compare forecast to actual size, offer a smaller option, handle an impossible ceiling and check page sizes | 5–8 |
| M3 · PDF and image tools verified on Apple Silicon | [Organizer and image conversion](docs/M3.md) cover ordering, range selection, merge, split, extract and both image directions | Mixed page sizes and rotations export in exact selected order. A multi-file export handles conflicts safely | 4–6 |
| M4 · Searchable scans | [English OCR, review, page selection and quality checks](docs/M4.md) implemented | Apple Silicon verified. Native Windows and Linux checks pending | 4–7 |
| M5 · Friends release | Accessibility and theme pass, packaged dependency checks, failure tests, native install tests and a short illustrated quick start | Meet the checklist below, record known issues, create private release artifacts and retain the last working build | 4–7 |

**Original planning range of 23–37 developer days** remains provisional. Re-estimate after M1 for OCR packaging, mixed pages and the downsampling decision. EPUB, language packs, signing enrollment and the web version are deferred.

### First implementation tickets

- [x] **01 · Fixture baseline.** Generate digital and scanned PDFs, record dimensions, hashes, sizes and reference text.
- [x] **02 · Engine experiments.** Compare compression modes, measure large-file memory, estimate sizes and check searchable scans.
- [x] **03 · Scaffold.** Pin the Rust and JS toolchains, create the workspaces, local development scripts and CI checks. Confirm local builds from lockfiles. Verify clean machines under ticket 06.
- [x] **04 · File handling.** Implement native file selection, file IDs, inspection, a local PDF preview and a safe save dialog.
- [x] **05 · One real job.** Implement rotation, job events, cancel, validation and cleanup. Exercise missing destinations, existing outputs, malformed input, changed sources and cancellation.
- [ ] **06 · Package immediately.** Mac arm64 bundle built and tested locally. Run the CI matrix and check fresh Windows, Linux and Mac installations.

## 7. Testing and distribution

### Target matrix

| Platform | Initial package | Required test |
| --- | --- | --- |
| macOS Apple Silicon and Intel | Separate arm64 and x64 DMGs | Launch from Applications, verify bundled binaries and OCR data discovery from Finder, test each architecture claimed |
| Windows 11 x64 | NSIS setup executable | Test standard-user install, spaces and Unicode in paths, cancellation and WebView2 availability |
| Linux x64 | AppImage first, Debian package if useful | Build on a compatible older baseline such as Ubuntu 22.04. Test on Ubuntu and a friend's actual distribution, including WebKitGTK and AppImage requirements |

Use the [Tauri build matrix](https://v2.tauri.app/distribute/pipelines/github/) with native OS runners. Package [external binaries](https://v2.tauri.app/develop/sidecar/) for the correct target triple, including their required libraries. Follow the [Linux compatibility guidance](https://v2.tauri.app/distribute/appimage/). Offline use after installation is the first promise. An entirely offline Windows setup may require the [WebView2 offline installer](https://v2.tauri.app/distribute/windows-installer/). Label untested architectures explicitly.

### Checks before sharing 0.1

- [ ] **Every change.** Run Rust formatting, Clippy, workspace tests, TypeScript checks, lint, UI tests and release builds. Run integration tests against pinned engine versions. Keep CI artifacts private during development.
- [ ] **Correctness.** Use fixtures for mixed orientation, nonzero crop boxes, scanned pages, photos, Unicode, multi-column text, broken files, encrypted inputs, forms and signed documents. Reopen exports with an independent reader. Compare page count, extracted sample text, page sizes, reading order and rendered screenshots with tolerance for font differences. When ebook work resumes, validate reference EPUBs with [EPUBCheck](https://www.w3.org/publishing/epubcheck/) and a separate reader.
- [ ] **Resilience.** Test cancellation, crash recovery, low disk space, missing executables, filenames with punctuation, unwritable folders, duplicate destinations and a deliberately oversized archive. Verify no orphan converter, partial final file or modified source.
- [ ] **Performance.** Benchmark a 100-page text PDF, a 50 MB scan and a 1 GB scan. Record first-preview time, peak memory, job duration and output size on representative hardware. Confirm the UI remains usable while a job runs. Use these measurements to set limits before inviting testers.
- [ ] **Privacy.** Test both offline and with network monitoring enabled. Verify no outbound requests from FolioKite or its child processes during import, preview and conversion. Check temp cleanup and inspect diagnostics for private content.
- [ ] **Install and update.** Test clean install, upgrade, rollback and uninstall on each supported target. Check [macOS signing and notarization](https://v2.tauri.app/distribute/sign/macos/) and [Windows signing](https://v2.tauri.app/distribute/sign/windows/) early. If a target blocks an unsigned build, resolve signing or mark the build unavailable. Do not ask friends to disable OS protections.
- [ ] **Handoff.** Share versioned installers, SHA-256 checksums, license notices, setup steps, tested platforms and known limitations via a private download link or [GitHub Releases](https://docs.github.com/en/repositories/releasing-projects-on-github/about-releases) with appropriate repository access. Use manual upgrades initially. Collect feedback on failures and confusing steps without asking for personal files.

## 8. Path to an online version

**Build now** — Stable operation schemas, typed errors, progress events, a capability list, shared screens and platform-independent fixtures. Add a CI rule that prevents shared UI from importing Tauri. Use a mock transport for UI tests. Represent file handles as opaque IDs across environments.

**First web milestone** — Create a Vite web entry point using the shared UI and a browser client. Start with merge, split, rotate and image export. Run work in a Web Worker using [pdf-lib](https://pdf-lib.js.org/) or a tested WebAssembly build of portable Rust code. Use browser file selection and downloads. Hide unsupported tools through capabilities. Compare results with desktop fixtures. Static hosting serves the app and assets. User files stay in the browser.

**Only when demand justifies server conversions** — Add an Axum API and isolated conversion workers that reuse native Rust adapters. Introduce explicit upload consent, file limits, per-user job access, rate limits, job cancellation, restricted worker networking, temporary storage expiry and deletion verification before accepting public documents. Recheck engine licensing for service use. Estimate operating costs from measured CPU time, memory, storage and bandwidth per job. Never switch from local processing to upload automatically.

**Release criterion for shared features** — Given the same fixture and options, desktop and browser must produce equivalent page order, readable content and documented warnings. They need not create byte-identical files. Keep the desktop app fully usable with the web service unavailable.
