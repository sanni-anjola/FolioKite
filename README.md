<h1 align="center">FolioKite</h1>

<p align="center">
  Compress, organize, convert and search your PDFs.<br>
  Free, offline, and your files never leave your computer.
</p>

<p align="center">
  <a href="https://github.com/sanni-anjola/FolioKite/releases"><strong>Download for Mac, Windows or Linux</strong></a>
</p>

![FolioKite home screen](docs/images/home.png)

## What you can do

- **Compress** a PDF, with a size estimate before you start. You can also set a limit, such as 5 MB, and compare the result with the original on any page.
- **Organize** pages by dragging them. Merge, split, extract, rotate, duplicate or remove pages.
- **Make scans searchable** with English text recognition (OCR). Your scanned pages keep their original quality.
- **Convert** images to a PDF, or PDF pages to PNG or JPEG.
- **Resize** pages to A4, A5, Letter or your own size.

FolioKite always saves a new file and never changes your original. It has no account, no ads and no uploads. It's built for large files too, and has been tested with a 1 GB, 320-page scan.

![Editing a PDF in FolioKite](docs/images/editor.png)

## Install

Choose the download for your computer. Older versions are on the [Releases page](https://github.com/sanni-anjola/FolioKite/releases). FolioKite is in beta, so please [report anything that goes wrong](https://github.com/sanni-anjola/FolioKite/issues).

| Your computer | Download |
| --- | --- |
| Mac with Apple silicon (M1 or newer), macOS 15.8.2 or newer | [Download for Mac](https://github.com/sanni-anjola/FolioKite/releases/download/v0.1.0-beta.1/FolioKite-0.1.0-beta.1-macos-arm64.dmg) (17 MB) |
| Windows 10 or 11, 64-bit | [Download for Windows](https://github.com/sanni-anjola/FolioKite/releases/download/v0.1.0-beta.1/FolioKite-0.1.0-beta.1-windows-x64-setup.exe) (25 MB) |
| Ubuntu 24.04 or a compatible system, 64-bit | [Download for Linux](https://github.com/sanni-anjola/FolioKite/releases/download/v0.1.0-beta.1/FolioKite-0.1.0-beta.1-linux-x64.deb) (7 MB) |

Intel Macs aren't supported yet.

### Mac

1. Open the `.dmg` file and drag **FolioKite** to **Applications**.
2. Open FolioKite. The app isn't notarized by Apple yet, so macOS blocks it the first time. Choose **Done**.
3. If you trust this download, open **System Settings → Privacy & Security**, scroll down to the message about FolioKite and choose **Open Anyway**.

You only need to do this once for each version you install.

### Windows

1. Run the `setup.exe` file. It installs FolioKite for your account and doesn't need an administrator.
2. The installer isn't code signed yet, so Windows may show **Windows protected your PC**. If you trust this download, choose **More info → Run anyway**.
3. Open FolioKite from the Start menu.

Setup needs the internet only if Microsoft WebView2 is missing. Windows 11 already includes it.

### Linux

Open a terminal in your downloads folder and install the package with `apt`, which also installs the PDF and OCR tools FolioKite uses:

```sh
sudo apt install ./FolioKite-*-linux-x64.deb
```

Open FolioKite from your app menu, or run `foliokite`.

### Check that it works

Choose **Check installation** at the bottom of the home screen. It tests the PDF and OCR tools with a built-in sample.

## Good to know

- Password-protected PDFs, and PDFs with fillable forms or signatures, aren't supported yet.
- OCR reads printed English. Handwriting, tilted pages and poor scans give weaker results. FolioKite takes you to the least certain pages first and marks less certain words in gold. It can still miss mistakes, so check important names and numbers yourself.
- Merging or reordering pages can drop bookmarks and links that point to other pages.

## Help and feedback

Found a problem or have an idea? [Open an issue](https://github.com/sanni-anjola/FolioKite/issues). Please don't attach private documents, because issues are public.

To build FolioKite yourself, see the [development guide](docs/development.md).

## Credits

FolioKite uses [qpdf](https://github.com/qpdf/qpdf), [Tesseract](https://github.com/tesseract-ocr/tesseract), [PDF.js](https://github.com/mozilla/pdf.js) and [Tauri](https://tauri.app). Each download comes with a notices file that lists every component and its license.
