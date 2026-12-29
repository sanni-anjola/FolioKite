# Redact, compare, reader mode and page tools

These features are in the development build, like the [reader](M6.md) they belong to. Every one of them leaves the original file as it is and saves a separate copy.

## Redact

Select text, draw a box, cover a whole page, or mark a word on every page. Then choose **Redact**, look through the result and save it.

- Every page with a box becomes a picture. Rust paints the boxes into that picture before it goes into the PDF, so the words, vectors and images under them are never copied. Pages without a box keep their text.
- Bookmarks, links inside the document, attachments, form fields, comments, layers, tags and file details are left out of the copy. A file with layers turns into pictures completely, and so does any page with an attachment, a form field or something else that can hide text. **Make every page a picture** does this on request.
- Comments are left out on every page, also on pages without a box: a note, or the name of whoever wrote it, can hold what people want gone. This includes highlights, text boxes and stamps from other apps. **Keep comments on other pages** leaves them in, and warns when one of them has a word that was marked. Comments that no screen shows go in any case. A comment that goes is taken off its page before the page becomes a picture, because nothing can take its words out of the pixels afterwards. Every kind of annotation counts as a comment unless it is known to be part of the page, like the answers in a form. Links to websites stay, with their address.
- **Redact** waits until the search has read every page. From then on the boxes are fixed, so **Before** shows exactly those that the copy was made with.
- After **Redact**, **Before** only shows the boxes. **Change settings** goes back to them and drops the result.
- Nothing can be printed while there are boxes that aren't applied yet. After that, only the result is printed.
- The finished copy is read again before it is offered. If anything is in doubt, FolioKite refuses to save it and says why.
- Redacted pages have no searchable text. OCR on the saved copy adds it again, without the hidden parts.
- **Mark a word everywhere** finds what Search finds, including a word that a hyphen splits at the end of a line. Words in pictures, other spellings, words split without a hyphen and words that run on to the next page need a box by hand. It says how many pages have no text.
- Boxes come from the letters as the screen shows them, a little enlarged. They can touch the letter next to them.

`crates/engines/tests/redact.rs` puts a secret into text, form fields, comments, attachments, layers, file details, unused resources and a page's hidden parts. It then looks for it in the saved file, the unpacked file, every object and the extracted text. Words that became pixels are in none of those, so another test looks at the colors of the finished pages.

## Crop and page numbers

**Crop pages** changes the visible frame of one page, a range or all pages. Drag the frame, type margins, or trim empty edges. Trimming several pages removes only the edges that are empty on all of them. The hidden edges stay in the file, and other apps can bring them back. The panel says so and points to Redact.

**Page numbers** go to one of six places, in three styles, with any first number. The page shows them before they are added. 2,000 pages took under a second and about 220 bytes a page. The preview is hidden while a page is turned on screen.

## Stamps

**Stamp** is a tool in Fill & Sign with eight ready stamps, your own words, four colors and today's date. A stamp is text and lines in the page, so it stays sharp. It proves nothing about who placed it.

## Reader mode and read aloud

**Reader** shows the text of the document in one column with its headings, lists and pictures. Text size, letters, width and paper color are kept for next time. Lines and split words are joined, and titles and numbers that repeat on every page are left out. Tables and pages without text appear as pictures. Pages with sideways text are read as if they were turned upright. The order comes from the PDF, so unusual layouts can read in the wrong order. The page numbers at the side lead back to the original.

**Read aloud** goes through the same text sentence by sentence and marks it. It uses only voices that the system says run on this computer, because others send the text to a server. It stops when people leave the text or look at another tab. Linux may have no such voice, and the button says so. After 20 pages in a row without text it stops and offers OCR.

Both are off when a protected PDF does not allow copying.

## Compare files

**Compare files** puts another open file, or one chosen from disk, beside the current one. It lists added, removed and changed words, and pictures that look different, and marks them on both pages.

- All words are compared as one long text, so a new paragraph does not mark every page after it.
- Pictures are compared only on pages where the words stand in the same place. The list says how many pages that leaves out.
- Page numbers are ignored. Moved text counts as removed and added. Changes in font or color without a change in the words show up as a picture that looks different.
- At most 300 pages of each file and 4,000 words a page are compared. Unsaved changes are not.
- Pages without text are matched by how they look. To compare the words of a scan, recognize its text first.

## Checked in the Mac app

On 29 December 2026 a separate test build ran on macOS with two five-page letters, with one page turned, one cropped and one without text. Redact, page numbers and a dated stamp were saved and checked with qpdf and Poppler. The page text and file details of the redacted copies had none of the covered words. Boxes and the crop frame were drawn with the pointer. Crop, reader mode, read aloud with a system voice, and Compare were tried on screen; a cropped copy was not saved there.

This showed faults that the tests in Chrome had missed, because WebKit and macOS behave differently:

- **A covered window gets no screen frames.** PDF.js waits for one between the steps of a drawing, and all page work shares one queue. Redaction, OCR and image export would stop until the window was visible. `steady()` in `render.ts` goes on without frames.
- **`scrollIntoView()` can push the whole window up.** Use `reveal()` from `reveal.ts`, which moves only the list around an element.
- **Enter in a text field also presses a button that gets the focus meanwhile.** Prevent the default before opening a dialog.

## Not yet checked

The Windows and Linux apps, Find, comments and forms in the Mac app since `reveal()` replaced `scrollIntoView()`, very large scans, memory use, and OCR and image export with a covered window. Those two share the drawing code with Redact.
