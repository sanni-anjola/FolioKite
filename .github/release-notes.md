FolioKite reads, marks up and edits PDFs offline. Your files stay on your computer.

**This is a beta.** Keep your original files and check important results. If something goes wrong, [open an issue](https://github.com/sanni-anjola/FolioKite/issues) and say which system you use. Please don't attach private documents, because issues are public.

## What's new

This version is faster and smaller. It has the same tools as 0.2.0-beta.1.

- **Compressing** scans and **splitting** a PDF into many files are up to four times as fast.
- **Text recognition (OCR)** works on several pages at once, and is up to three times as fast on long scans. It uses more memory while it runs.
- **Smaller downloads:** the Mac download is 30 MB instead of 47 MB. The ones for Windows and Linux are slightly smaller.

If you come from the first beta, FolioKite is now also a full PDF reader, with all its tools in one list beside the page:

- **Read** with continuous scrolling, one, two or four pages side by side, contents, search, tabs, bookmarks and night colors. Reader mode shows just the text, and Read aloud speaks it.
- **Comment** with highlights, notes and drawings.
- **Fill in** forms. On scans and other PDFs without form fields, place text, ticks, dates, stamps and your handwritten signature.
- **Redact** names, numbers or pictures.
- **Compare** two versions of a file.
- **Crop** pages and add **page numbers**.
- **Protect** a copy with a password, and open PDFs that need one.
- **Digital signatures** (experimental): check the ones in a PDF, or sign with your own certificate.

Press **?** in an open PDF to see every keyboard shortcut.

## Please check

- **Redacted files:** look through every page of the saved copy before you share it. Your original still contains everything.
- **Digital signatures:** signing has been tested with test certificates only, not with a certificate from a real provider. Check the signed copy in another app before you rely on it.
- Forms, signed PDFs and password-protected PDFs open for reading, and you can fill in most forms. The other editing tools are turned off for them.

## Download

| Your computer | Download |
| --- | --- |
| Mac with Apple silicon (M1 or newer), macOS 15.8.2 or newer | [Download for Mac](https://github.com/sanni-anjola/FolioKite/releases/download/v{version}/FolioKite-{version}-macos-arm64.dmg) (30 MB) |
| Windows 10 or 11, 64-bit | [Download for Windows](https://github.com/sanni-anjola/FolioKite/releases/download/v{version}/FolioKite-{version}-windows-x64-setup.exe) (40 MB) |
| Ubuntu 24.04 or a compatible system, 64-bit | [Download for Linux](https://github.com/sanni-anjola/FolioKite/releases/download/v{version}/FolioKite-{version}-linux-x64.deb) (47 MB) |

Intel Macs aren't supported yet.

If you have an earlier beta, install this version over it.

**Mac**

1. Open the download and drag FolioKite to Applications. If you have an older version, choose **Replace**.
2. Open FolioKite. This build isn't notarized by Apple, so macOS blocks it the first time. Choose **Done**.
3. If you trust this download, open **System Settings → Privacy & Security**, scroll down and choose **Open Anyway**.

**Windows**

1. Run the setup file. It doesn't need an administrator.
2. This build isn't code signed, so Windows may show a warning. If you trust this download, choose **More info → Run anyway**.
3. Open FolioKite from the Start menu. Setup needs the internet only if Microsoft WebView2 is missing.

**Linux**

Run `sudo apt install ./FolioKite-*-linux-x64.deb` in your downloads folder, then open FolioKite from your app menu.

After installing, choose **Check installation** on the home screen to confirm that everything works.

Under **Assets** below, each installer also has a `.sha256` file to verify the download and a `NOTICES.txt` file with third-party licenses and where to get the source code.
