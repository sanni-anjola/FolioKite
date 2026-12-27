FolioKite works with PDFs offline. Your files stay on your computer.

**This is a beta.** Keep your original files and check important results. If something goes wrong, [open an issue](https://github.com/sanni-anjola/FolioKite/issues) and say which system you use. Please don't attach private documents, because issues are public.

| Your computer | Download |
| --- | --- |
| Mac with Apple silicon (M1 or newer), macOS 15.8.2 or newer | [Download for Mac](https://github.com/sanni-anjola/FolioKite/releases/download/v{version}/FolioKite-{version}-macos-arm64.dmg) (17 MB) |
| Windows 10 or 11, 64-bit | [Download for Windows](https://github.com/sanni-anjola/FolioKite/releases/download/v{version}/FolioKite-{version}-windows-x64-setup.exe) (25 MB) |
| Ubuntu 24.04 or a compatible system, 64-bit | [Download for Linux](https://github.com/sanni-anjola/FolioKite/releases/download/v{version}/FolioKite-{version}-linux-x64.deb) (7 MB) |

Intel Macs aren't supported yet.

**Mac**

1. Open the download and drag FolioKite to Applications.
2. Open FolioKite. This build isn't notarized by Apple, so macOS blocks it the first time. Choose **Done**.
3. If you trust this download, open **System Settings → Privacy & Security**, scroll down and choose **Open Anyway**.

**Windows**

1. Run the setup file. It doesn't need an administrator.
2. This build isn't code signed, so Windows may show a warning. If you trust this download, choose **More info → Run anyway**.
3. Open FolioKite from the Start menu. Setup needs the internet only if Microsoft WebView2 is missing.

**Linux**

Run `sudo apt install ./FolioKite-*-linux-x64.deb` in your downloads folder, then open FolioKite from your app menu.

After installing, choose **Check installation** on the home screen to confirm that the PDF and OCR tools work.

Under **Assets** below, each installer also has a `.sha256` file to verify the download and a `NOTICES.txt` file with third-party licenses and where to get the source code.
