# Tabs, recent files and bookmarks

These features are in the development build, like the [reader](M6.md) they belong to.

- **Tabs.** Every file opens in its own tab, up to 20. The row of tabs appears with the second file. The kite leads home and leaves files open. Closing a file with changes asks to save a copy, discard or cancel. Opening a file that is already open brings its tab to the front. Files opened from the system each get a tab, one after the other, and wait while a password is needed. Choosing several files in the picker still opens the organizer, in one tab. Close a tab with Command+W on a Mac or Ctrl+W elsewhere, and move between them with Ctrl+Tab.
- **Continue reading.** The home screen lists the last 24 files with the page where people stopped. Remove one file, clear the list, or turn it off. Reopening a file returns to that page.
- **Bookmarks.** Mark a page with Command or Ctrl and D, or in the Bookmarks panel. The name comes from the PDF's own contents and can be changed. In a password-protected PDF it is just the page number, so that no headings are stored outside the file.
- **Page color.** Original, Sepia or Night, in the View menu. Night keeps photos in their own colors and darkens scans, which fill the page. Commenting, filling, rotating and results show the original colors.
- **Search** lists matches with the words around them, comments, bookmarks, headings and tools.

## What is stored

`library.json` in the app data folder holds file paths, names, last pages, times and bookmarks. It has no page images, passwords, form values, comments or search terms. The app replaces the file in one step and only the current user can read it on macOS and Linux. A file it can't read is renamed to `library.unreadable.json` instead of being overwritten. The window gets a key and a name for each recent file, never its path.

Clearing or turning off the list keeps the bookmarks. Bookmarks belong to a fingerprint: the file length with checksums of its first and last 64 KiB. They follow a file that is moved or renamed, and go along to copies saved by FolioKite with the same pages. If another app changes the file in place and the page count stays the same, they follow through the recent files list, so not while that list is off. They are not written into the PDF, so other readers don't show them.

## How tabs stay apart

`desk.rs` keeps each document with its own prepared result, added files, print copy and unsaved flag. One job runs at a time across all tabs. Text recognition keeps running when people look at another tab, and other jobs wait for it. Hidden tabs keep their drafts, undo and position, draw no pages and ignore the keyboard. After a minute they also release the loaded PDF and load it again when shown.

## Not yet checked

The interface tests run in Chrome with a simulated bridge. The Mac app's self-check builds the menu, but nobody has clicked through tabs, the new shortcuts, night colors and the recent list in installed builds on macOS, Windows and Linux. Memory with many large files open has not been measured.
