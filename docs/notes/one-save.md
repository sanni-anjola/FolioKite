# Several changes in one copy

People highlight, sign, rotate, crop and redact in any order, and save once. The button in the header counts what the next copy will contain, and its list has an **Undo** for each change. The original file never changes.

## Versions

- Comments, marks and turned pages are drafts. They stay editable on top of the file until something needs them in it.
- A tool writes a new version of the whole file into a private temporary folder. Closing the tool keeps that version, and the next tool starts from it. `Desk` holds the original and up to 20 versions of each open document.
- Every version has a number of its own, and the bytes behind a number never change. `Session::get` gives the latest version for work and saving. `Session::file` gives the one file that a page, a range or an outline was asked from, so a page on screen never reads from another version.
- Before a tool runs, drafts go into a version of their own (`apply_changes`). Leaving the tool without a result takes that version away and makes them drafts again. Redact does this as it opens, so that it also finds words people typed.
- A tool turns pages itself. Keeping its result resets the turns, or pages would turn twice.

## Undo

Tools build on each other, so undoing an earlier one also undoes the later ones. The app names them and asks first. It never repeats a tool on its own: black boxes drawn on one version could miss their place on another. Undoing a tool makes the comments and marks from before it editable again.

Comments, marks and turned pages each keep up to 50 earlier states. One clock (`past.ts`) stamps all of them, so ⌘Z takes back whatever people did last, whichever tool it was in and whichever is open now. The **Undo** buttons beside the page do the same. Only a text field, the form and an open tool keep their own. The stamps stay with the drafts that a tool puts away.

## Writing

`Document::changed_copy` writes marks first and comments second, each in its own checked pass. Both give new objects the next free numbers and replace the same pages, so one pass can't include the other. Only the last pass turns pages.

A version remembers that something was redacted, whatever happens to it later. Its suggested name says so, and bookmarks, which can contain words from the file, don't follow into that copy.

## Limits

- **Pages** saves its own files. It starts from every change made so far, and going back brings the drafts back.
- A digital signature covers a finished file, so signing asks people to save and open the copy first.
- Forms keep their own way of saving.
- Printing drafts needs a saved copy. It stays open for printing until the next save with drafts, or until **Pages** opens. The results of tools print directly.
