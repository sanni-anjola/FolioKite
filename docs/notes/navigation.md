# Navigation and keys

## One place for each thing

The left side shows where people are, the middle is the document, and the right side holds what they are doing. `beside` in `Editor.tsx` decides what stands on the right. It is one thing at a time, in this order: an open tool, the list of tools, the comments on their own, page rotation, Comment, Fill & Sign, the fields of a form.

- The document stays in use while the list of tools is open.
- Every panel starts with `PanelHead`: an arrow back to all tools and a button to close. Going back keeps the result of a tool for the next copy, and asks first only when black boxes would be lost.
- In a window narrower than 1,100 pixels the left panel closes when something opens on the right, and comes back afterwards. A left panel that people open themselves stays.
- **Show comments** lists the comments without Comment mode, so that selecting text to copy it does not mark it.

## Keys

- **← →** turn pages wherever the focus is, except in text fields and dialogs. On a page that is zoomed in they move across it first. Holding the key stops at the edge; the next press turns the page.
- The other travel keys scroll a panel when the keyboard is in it, and the document otherwise.
- **⌘K** opens the list of tools with the cursor in its search field. Tools with the words in their name come first, and Enter opens the first one.
- Single letters: **T** tools, **H U N D** comment tools, **S** Fill & Sign, **M** reader mode, **G** page number, **R** turns the view. They do nothing while a tool is open, except G and R, and they never lead to a question about losing work. People who use speech input can turn them off in the list of shortcuts (**?**).
- A hint about the arrow keys shows once, until people use them or close it.

Work out whether a page is wider than the window from the layout, not from the element. While a panel opens the element still has its old width, and a key pressed then would move the page sideways instead of turning it.
