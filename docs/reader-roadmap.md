# FolioKite reader and document tools

Proposed next milestones after [0.1.0-beta.1](https://github.com/sanni-anjola/FolioKite/releases/tag/v0.1.0-beta.1) · Rust, Tauri 2, React and PDF.js

## What opening a PDF should feel like

Double-click a rental application. FolioKite opens the first page, ready to read. If it needs a password, the password prompt comes first. If it has fillable fields, a quiet **Fill form** action takes you to the first field. If it is a scan, **Fill & Sign** lets you type on the page, check boxes and place a signature without running OCR. Save a copy, reopen it and print it. The original stays untouched.

Opening FolioKite without a file still goes to Home, with **Open PDF**, **Merge PDFs**, **Images to PDF** and the existing tools. Opening a document from the operating system, a file picker or a drop goes to the same reader. Leave the choice of default PDF app to the user.

### One workspace

```text
  ◆ application.pdf    [ Read  Comment  Fill & Sign  Pages ]    Find  Print  Tools  Save a copy
 ──────────────────────────────────────────────────────────────────────────────────────────────
  ☰ │ [ 1 ]    │    ┌────────────────────────────────────┐    │ Tools                  ×
  ▤ │ [ 2 ]    │    │ Rental application                 │    │ [ What do you want… ⌘K ]
  ✎ │ [ 3 ]    │    │                                    │    │
    │          │    │ Name    [                        ] │    │ Highlight and comment  H
    │          │    │                                    │    │ Fill in and sign       S
    │          │    │ □ I agree                          │    │ Redact
    │          │    └────────────────────────────────────┘    │ Compress
    │          │        ( ‹  2 / 8  ›   −  75% ⌃  + )         │
```

- Keep the page central and never cover it with a list. The left side shows where people are: contents, thumbnails and bookmarks. The right side shows what they are doing: the list of tools, one tool, or Comment and Fill & Sign. Show a short reason when a document restricts an action.
- Put what people do most in the top bar: **Read**, **Comment**, **Fill & Sign** and **Pages**. List everything in a searchable **Tools** panel beside the page. Keep how the page looks in one View menu. Keep the current dedicated tool controls and result comparison where useful.
- Preserve page, scroll position, zoom and selection when entering or leaving a tool. Returning from a preview restores the working document. Never discard drafts when a dialog is canceled.
- Separate temporary view rotation from changing saved page rotation. Reading, zooming and searching never mark a document as edited.
- Collect comments, filled-in marks, turned pages and the results of tools, and write them into one copy. List them before saving, each with **Undo**. See [the notes](notes/one-save.md).
- Open every file in its own tab with its own files, undo, drafts and unsaved state. Ask **Save a copy**, **Discard** or **Cancel** when closing an edited document. Run one job at a time across tabs. See [the notes](notes/tabs-and-recent-files.md).

## Starting point

The [first plan](notes/implementation-plan.md) scoped the preview and conversion tools to 0.1. The released app already has a canvas, virtual thumbnails, keyboard navigation, rotation, local processing, staged exports and installation checks. Reuse these pieces.

| Current behavior | Change needed |
| --- | --- |
| [Document::open](../crates/engines/src/document.rs) counts pages before checking encryption and rejects AcroForms and encrypted files together. | Inspect before selecting the opening path. Distinguish password required, incorrect password, readable, unsupported and damaged. Decide which operations are safe separately. |
| [Document::preview](../crates/engines/src/document.rs) exports a single page with qpdf. [The renderer](../packages/client/src/render.ts) destroys the PDF.js document after painting. | Read the original through a bounded range interface for outlines, cross-page links, text and widgets. Keep the existing preview path for compatible tool results and simple files. Never reconstruct a form or verify a signature from page fragments. |
| [The desktop session](../apps/desktop/src-tauri/src/main.rs) owns a source, prepared output and job state. | Keep paths native. Bind a revision, permissions, pending edits and cancellable reads to each open document ID. Reject stale replies and invalidate handles on close. |
| [The editor](../packages/ui/src/Editor.tsx) combines navigation and document operations. | Extract a reader surface, navigation controls, text and annotation layers, and optional tool panels. Keep Tauri imports out of shared UI. |

## M6 — Open and read

**First release slice.** Open a regular PDF from the operating system, scroll continuously, search, select and copy text, follow an internal link and print. Retain the current PDF tools.

1. **M6.1 · Prove the document path.** Compare current page extraction with one PDF.js document per open file. Prototype `readRange(id, revision, offset, length)` with bounded binary responses, offset and length checks, source-change checks, cancellation and backpressure. Use [PDF.js range loading](https://mozilla.github.io/pdf.js/api/draft/module-pdfjsLib.html) with streaming and auto-fetch disabled for the experiment. Measure actual bytes requested and memory over time. Range requests alone do not guarantee bounded memory. Keep the existing path available until the prototype meets the large-file checks below.
2. **M6.2 · Open from anywhere.** Register PDF as a supported type using [Tauri file associations](https://v2.tauri.app/reference/config/#fileassociations). Route macOS open events and Windows/Linux launch paths into the same validated native open queue. Handle cold launch, a running instance, multiple paths, spaces, Unicode and repeated events. Evaluate [single-instance forwarding](https://v2.tauri.app/plugin/single-instance/) on installed builds. Never treat a second file as consent to merge or discard the first.
3. **M6.3 · Reading surface.** Virtualize continuous pages of different sizes. Offer single-page view, fit width, fit page, zoom, jump to page, thumbnails, outline, internal links and back navigation. Use a shared PDF-to-screen transform for crop, rotation and zoom. Render a selectable text layer and accessible controls. Re-render visible detail on zoom within a pixel budget.
4. **M6.4 · Search and print.** Find text progressively in the background, highlight matches and let users jump before the search finishes. Include existing OCR text. Offer OCR when a scan lacks text. Support system print with page ranges, orientation, actual size and fit. Test native print output separately on each OS. Keep printing disabled where fidelity or permissions cannot be established.
5. **M6.5 · Safety.** Detect signed, certified, interactive and unsupported documents. Offer read-only view where faithful rendering is possible. Label existing signatures **Present · not verified**. Do not execute document scripts, launch embedded programs, submit forms or fetch remote content. Confirm external web links explicitly. Disable unsafe actions in Rust as well as the UI.

**Exit check.** From Finder, Explorer and a Linux file manager, open an installed build with no home-screen detour. Open a second document while edits are pending and cancel without data loss. Search, copy, print and reopen a normal PDF. Confirm a signed PDF stays unchanged and cannot enter a rewrite tool. Run the existing tool suite and the large-file checks.

## M7 — Passwords and protection

Ship **open with a known password** first. Then add **Protect a copy**. Keep password entry available from the reader without forcing a conversion.

- Probe for encryption before page count. Distinguish an open password from permissions on an already readable document. Offer retry and cancel. Enforce each document's allowed actions, including copy, printing, filling and modification. Keep unsupported security handlers closed with a specific explanation.
- Use the existing [qpdf interfaces](https://qpdf.readthedocs.io/en/stable/cli.html) or a maintained binding. Test private input for credentials, including both new passwords on export. Never pass secrets as command-line arguments, put them in logs or store them in preferences. Scope credentials to the open document, clear on close or lock, and avoid decrypted scratch copies.
- Let the user set and confirm a password on an eligible unsigned copy. Use the engine's supported AES-256 profile. Validate opening the copy with the supplied password and rejection of an incorrect one before delivery. Reopen in an independent reader.
- Keep protected files read-only until a save path preserves their protection and permissions. Never silently export an unprotected copy. Consider an explicit remove-protection action later for authorized owners. No guessing, recovery or bypass features.

**Exit check.** Cover correct, incorrect, blank and Unicode passwords, cancellation, restricted documents, unsupported encryption, locked large files and closing during a job. Inspect logs, process arguments, caches and crash recovery for secrets or plaintext.

## M8 — Fill interactive forms

See the [desktop implementation, limitations and test results](notes/M8.md).

Support standard AcroForms with text, multiline text, checkboxes, radio groups, lists and dropdowns. Show required and read-only state, support Tab and Shift+Tab, and offer **Next required field**. Keep edits when a page scrolls out of view. Respect shared field values across repeated widgets.

- Use PDF.js widget metadata and accessible controls. Keep the draft keyed by stable field identity across the whole document. Resolve edits through an undoable transaction, including mirrored fields and button export values.
- Prototype a native writer on a small fixture set before committing to a library. Require preserved field trees, widget appearances, fonts, Unicode, print fidelity and bounded memory. Compare PDF.js output on small fixtures, but avoid routing a complete large output through the webview.
- **Save fillable copy** keeps fields editable. Offer **Flatten a copy** separately only after checking visible appearances and explaining the loss of interactivity. Never flatten by rasterizing entire pages.
- Treat dynamic XFA, script-dependent validation or calculations, unsupported fonts and certified locks conservatively. Show a specific limitation. Never imply calculated totals are correct when scripts were skipped. An empty signature field is different from an existing certificate signature.

**Exit check.** Fill a multipage application, change a repeated field, undo, save, reopen, edit again and print. Compare field values and appearance in two independent readers. Verify unsupported and signed files cannot be changed through another tool.

## M9 — Fill flat pages and add a visible signature

See the [desktop implementation, limitations and test results](notes/M9.md).

For [flat forms](https://helpx.adobe.com/acrobat/desktop/work-with-pdf-forms/fill-sign-forms/flat-forms.html), place text, dates, ticks, crosses, initials and signatures directly on any permitted page. Let people draw, type or import a signature image, then move, resize, duplicate, delete or undo before saving. Keep signature artwork in memory for the session by default.

Store positions in PDF page coordinates. Write text, paths and transparent images over the existing page content. Preserve its scan, vectors and OCR layer. Use **Add visible signature** and explain that this inserts a mark without verifying identity. It must never complete a certificate-only signature field or display a verification badge.

**Exit check.** Fill a rotated and cropped scan without OCR. Check placement at multiple zoom levels, after reopening and when printed. Compare original image streams. Confirm no signature artwork persists in preferences.

## M10 — Annotate and review

See the [desktop implementation, limitations and test results](notes/M10.md).

Add text highlights, underlines, strike-through, sticky notes, freehand ink and a comments list. Use standard PDF annotations with appearances. Preserve annotations from other applications. Support undo, keyboard navigation and optional flattening on a separate copy. A black rectangle does not remove underlying content. Real redaction is a [tool of its own](notes/reader-tools.md).

**Exit check.** Reopen comments in another reader, edit supported notes, print with and without comments, and preserve unknown annotations. Test text selection across line wraps and rotated pages.

## M11 — Certificate signatures

Plan this separately from visible signing. Begin with **inspect and validate**, then consider **sign with a digital ID**. Use established PDF signature and certificate libraries. Evaluate a maintained PAdES-capable SDK against offline operation, licensing, supported operating systems and key storage before promising delivery.

- Verify the original bytes and each signed revision. Report integrity, signer trust, later changes and timestamp status separately. Show **Unknown** for checks that cannot be completed offline. No background network calls.
- Enforce certification and field locks. Allow additional signatures only after incremental saving preserves prior revisions and independent validation confirms the result. Prohibit normal rewrites of previously signed documents.
- Put the public certificates between the signer and the root into the signed file. They come from the keychain, the Windows certificate stores or the token, each link is checked, and the root itself is left out. People who check a signature offline choose only the root. The Windows build machine signs with test keys from its own certificate store.
- Keep private keys in an OS credential provider or supported token. Show the selected identity, placement and final document before signing. Make any optional timestamp or online certificate checks explicit. See [certificate signing](https://helpx.adobe.com/acrobat/desktop/e-sign-documents/fill-sign-documents/add-digital-sign.html) and [certification permissions](https://helpx.adobe.com/acrobat/desktop/e-sign-documents/manage-digital-signatures/certify-pdfs.html).

**Exit check.** Independently validate a signed copy and test modified content, unknown trust, expired certificates, offline status, multiple signatures, canceled signing and restricted changes. Keep signing unavailable on platforms that fail these checks.

## Shared engineering and release checks

**Document policy.** Return an opaque ID, revision, safe metadata and per-action availability with reasons through [the shared client](../packages/client/src/index.ts). Recheck policy in Rust on every command. Apply the most restrictive relevant rule when a file belongs to several categories.

| Document | Open behavior | Initial write policy |
| --- | --- | --- |
| Ordinary PDF or scan | Reader, plus OCR suggestion when useful | Existing tools save separate copies |
| Password required | Prompt before revealing content | Read-only until protected saving is validated |
| Unsigned AcroForm | Show fields, enable filling in M8 | Save fillable copy once supported. Block conversions that lose fields |
| Signed or certified | Read-only with explicit verification status | No rewrite, flatten or visual signing |
| Unsupported or incomplete rendering | Explain the limitation | Block misleading edits and exports. Allow printing what is shown |

**Save integrity.** Keep original bytes unchanged. Stage and validate a separate result, detect external source changes, preserve the draft on failure and refuse to replace another writer's output. M8 removed the placeholder-and-replace fallback. On filesystems without a safe no-replace operation, saves now ask for a different destination.

**Performance.** Use the existing 100-page text PDF, 50 MB scan, 1.05 GB scan and 10,000-page navigation fixture. Add a large text-heavy file, a form with repeated widgets, a searchable scan and a document with oversized images. Measure cold open, first visible page, jump to last page, peak combined app and worker memory, bytes read, search cancellation and retained memory after close. Proposed local targets on the reference Mac are a first visible page and a distant jump within two seconds each on the 1 GB scan. Establish Windows and Linux baselines separately. Fail if opening eagerly copies the entire file into JavaScript or repeated navigation causes unbounded growth.

**Privacy and compatibility.** Use synthetic fixtures, offline runs and network monitoring. Never save passwords, form values or signature images by default. The list of recent files and bookmarks stays in one local file. People can clear the list or turn it off. Test keyboard-only use, screen readers, high contrast, real print dialogs and installed builds on Apple Silicon macOS, Windows x64 and Ubuntu x64. Keep document state and tools behind the client interface so a later browser implementation can supply its own file access, printing and credential capabilities.

**Suggested delivery order.** Start M6.1 and M6.2 together. Ship the reader before introducing saved edits. Prototype the form writer and password-preserving save path while finishing search and print. If interactive form writing needs more work, visible filling on ordinary scans can ship independently after the common save checks. Keep form authoring, editing existing paragraphs, EPUB conversion and online signature collection outside these milestones.
