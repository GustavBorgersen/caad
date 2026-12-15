# CAAD — Notes for the agent

**Date:** 2026-12-14
**Status:** Agreed (the decisions below, 2026-12-14); being built step by step. Tracked in the *Agent interaction* milestone ([#80](https://github.com/GustavBorgersen/caad/issues/80))
**Part of:** [04 — Roadmap](04-roadmap.md), the *Agent interaction* theme; builds on [09 — Design goals](09-design-and-workflow.md) (one loop, context menus, one visual language) and [10 — Visual system](10-visual-system.md) (the agent's violet)

## Problem

Telling the agent *which* part of the model you mean is the hard part of working with it. Today there are two ways: select faces and edges and say "see my selection" (`get_selection`), or describe the geometry in words. A selection holds one set of things and no words; it is gone with the next click; it can't point at a spot on a face, a region, a feature or a line of code; and it can't say three different things about three different places.

The agent has the opposite problem: `highlight` shows one set of geometry with one short note, and it goes away with the next highlight.

What's wanted is closer to commenting on a document: point at places in the model, say something about each, and have the agent read all of it at once, answer and mark what it has done. It must feel smooth: a right-click or a key away, no dialog first.

## The constraint: the agent can't be called

MCP works one way: the agent calls the page's tools, the page can't start a conversation or wake the agent. So the loop is:

1. You put notes on the model (any number, any time, also with no agent connected).
2. You tell the agent in Claude Code: "see my notes" or "fix 2".
3. The agent calls `get_notes` and gets every open note at once: text, the geometry under it as verified selectors, and a picture with the notes on it.
4. It works, answers on the notes and resolves them.

Step 2 can go later: a Claude Code hook that adds new notes to your next prompt ([*Notes with the prompt*](#notes-with-the-prompt)).

## Notes

**A note is an anchor, optional text and optional strokes.** Comments and drawings are one thing, so there is one tool, one list and one agent tool (goal 7, *one way to do each thing*).

| Anchor | Made by | Holds |
| :-- | :-- | :-- |
| **A point on a face** | A click on the part with the Note tool; *Note here…* on a face | The face (selector), the point on it |
| **A point on an edge** | The same on an edge | The edge (selector), the point. The view picks faces and edges, not vertices: a point near an edge's end says the corner well enough |
| **The selection** | *Note on selection…* with faces or edges selected | Every selected item (selectors) |
| **Strokes** | A drag with the Note tool (*The pen*) | The strokes, and the faces and edges under them |
| **A timeline row** | *Note…* in the row's menu | The feature or mate, by name (follows renames) |
| **Code lines** | *Note…* in the code's menu, on the cursor's line or the selected lines | The lines, and their text to find them again after edits |

- **Numbered.** Each note of a design gets the next number, shown on its pin: 1, 2, 3. You and the agent both say "2"; numbers are never reused within a design, so "2" never changes meaning.
- **Text is optional.** A pin or a circle alone says "here"; the agent gets its geometry either way.
- **In the part's own coordinates.** A point or stroke on the lid is stored relative to the lid, so it moves with the lid when a mate or a drag moves it (doc 08).
- **Who made it.** Your notes and the agent's look different (*The view*): the agent can put notes on the model too, to ask ("is this the face you mean?").
- **A short thread.** The agent answers on a note (and you can answer back); a note is *open* or *resolved*. Resolving is the agent's or yours.

### The Note tool

One tool for pins and strokes, so drawing and commenting never need a mode switch between them:

- <kbd>C</kbd> (for *comment*; free in every mode) or the toolbar's *Note* button starts it; <kbd>Esc</kbd> or a second <kbd>C</kbd> ends it.
- **A click** on the part places a pin there and opens a small text field beside it. <kbd>Enter</kbd> saves (also empty), <kbd>Shift</kbd>+<kbd>Enter</kbd> a new line, <kbd>Esc</kbd> keeps the pin without text.
- **A drag** draws a stroke. Strokes made one after another, without another click between them, become one note (an arrow is two or three strokes); the text field opens at the last stroke's end.
- **Orbiting** works as always (a drag on the empty background turns the view; the right button pans), so a stroke starts only on the part. A drag that starts off the part while the tool is on draws too, from the second stroke of a note on, so an arrow can point *at* the part from outside.

**The context menu** (goal 11: what makes sense under the mouse) opens the same commands, always, also with no agent connected:

- on a face or edge: *Note here…*, which places a pin at the very point right-clicked (the view's right-click already picks there) and opens the text field; and *Draw…*, which starts the Note tool;
- with a selection: *Note on selection…*;
- on the empty view: *Draw…*;
- on a timeline row and in the code: *Note…*.

### The pen

- **Strokes lie on the model.** Each point of a stroke is placed where the ray under the pointer hits the part, so a circle drawn round a hole stays round the hole when you orbit. Points that miss the part lie on a plane facing the camera through the stroke's last hit (an arrow's tail in the air).
- **The geometry under it.** The faces a stroke passes over and the edges it crosses or follows (within a few pixels on screen) are kept as selectors. A stroke that closes on itself (a circle, a lasso) also takes what's inside it that you could see when drawing: "these three edges", not just pixels.
- **The view it was drawn in** is kept with the note, so the agent's picture shows it as you saw it.
- Smoothing as you draw, no shape recognition: what you drew is what you meant.
- **At once**: the note and its card show as the stroke ends; the geometry under it (verified selectors take the kernel a moment) is added when it comes.
- **Drawing on a note again**: with a note's card open and the Note tool on (a click on its pin, or the card's pen button, which starts the tool), strokes join that note; its pin stays where it is. The card's eraser takes the last stroke away (with *Undo*), and what the note points at is worked out again from the strokes left.

## The view and the list

- **Pins**: a numbered badge at the point with a short leader, drawn over the model like the sketch editor's labels. Hover shows the text and marks the anchored geometry (goal 8's hover); a click opens the note. Strokes are drawn on the model in the 3D view, in the same colour with a halo: the part hides them where they go behind it (pins always show).
- **Colours**: your notes in *ink*: the theme's text colour with a halo, so they read on every part colour and aren't a state colour; the agent's in its violet (`--agent`, doc 10), like everything else the agent does. A resolved note's pin is hollow and faded; a note whose geometry changed is dashed (*After edits*). New tokens (`--note`, `--note-halo`) go into doc 10, checked for contrast.
- **The notes list**: once the design has notes, a *Notes* tab at the view's right edge, under the code's tab, shows the open notes' count in a badge on its corner, violet once a connected agent has read them; the tab is as wide as the view cube and the code's tab above it. It works as the code pane does (no toolbar button: the toolbar stays uncluttered): a click opens the list, docked on the right (goal 4: nothing stays over the model), and the tab hides; the chevron in the list's head or <kbd>Esc</kbd> folds it away again. A dialog that opens takes the dock from it. It says whether an agent is connected and has read the notes. Each row: the number, the text, the anchor (`lid · face · 2 strokes`), *changed* if so, the thread, *Resolve* / *Reopen*, *Delete*; open notes first. Hovering a row marks its geometry; a click turns the view to the note (the stored view for strokes, else its point to the middle) and opens its card. *Clear resolved* at the bottom (at once, with *Undo*).
- **Hidden notes**: a show/hide toggle in the list hides pins and strokes in the view; they still reach the agent. Hidden stays hidden: the Note tool doesn't show them again. While they are hidden, the note being worked on shows (one being drawn, or opened from the list, while its card is open), and the *Notes* tab looks dimmed.
- **Deleting** happens at once with *Undo* in the message (goal 10). Notes aren't code, so they aren't in the file's undo history.

## After edits

A note keeps both what it points at (selectors, a feature name, lines with their text) and where it was (the point in the part's coordinates, and a fingerprint of the geometry: type, area or length, centre).

- After each rebuild of the whole model without errors (not a rollback, a dialog's preview or while sketching), a note's selectors are evaluated again and compared with the fingerprint. Same geometry: nothing changes.
- The same kinds and number of items, each moved or resized only a little (its plane or centre within 5 % of the model's size): the note **follows** it, without a mark. A pin moves onto it; strokes stay as drawn. A face that moved when a thickness changed is still the face you meant; selectors exist to follow geometry through such edits.
- Different (gone, or something else far away) or none: the note keeps its point, takes the face or edge nearest to it on the same part, keeps what it pointed at before (for the agent), and is marked **changed** (a dashed pin and dashed strokes; "the face this pointed at changed" in the list and the card), and unread for the agent. The mark goes when the note is resolved or reopened, its text edited, or the agent answers. It is never deleted or moved to another part by itself.
- Its part deleted or renamed away: the note stays in the list, marked, with its last picture.
- Code-line notes find their lines again by their text; failing that they stay at the line numbers, marked.

## Storage

**In the page, not in the repo** (decided 2026-12-14). Notes are a conversation about the design, not the design: the code stays the only source of truth for the model, and notes don't show up in diffs and commits.

- Kept per design in the browser's storage (IndexedDB, as the workspace's folder handle is), keyed by the workspace and the design's path; they survive reloads and are there when the agent connects later.
- They follow a design's rename and go with its delete (the delete's *Undo* brings them back).
- On one machine and in one browser only. Sharing notes with other people is a separate question (GitHub mode, #89).

## The agent

| Tool | Does |
| :-- | :-- |
| `get_status` | Also says how many open notes the open design has, and how many the agent hasn't read |
| `get_notes` | The open design's notes (open ones by default; `all` for resolved too): per note its number, author, text, thread, status, the anchor (part, kind, selectors verified as in `get_selection`, the point, the feature or the lines), *changed* if so with what it pointed at before; and **one picture** of the user's view with the notes drawn on it, numbered, strokes included. A drawn note whose view differs from the user's now (or that isn't in the picture) adds a picture of the view it was drawn in, at most three. Marks them read |
| `reply_note` | Adds the agent's answer to a note's thread; `resolve: true` resolves it ("Done: fillet 2 mm") |
| `add_note` | The agent's own note, on a selector or a point, with text: to ask or to show. Violet, numbered like yours |

- `highlight` stays as it is: a passing mark, not a note.
- **The guide** gets a section *Notes from the user*: read them when asked or when `get_status` says there are unread ones, use their selectors, answer and resolve each as you go, ask with `add_note` when unsure. `bridge/tools.json` describes the tools; `bridge/instructions.md` stays as it is.
- The agent never deletes your notes; resolving is how it says done.

### Notes with the prompt

Later in the theme: a Claude Code `UserPromptSubmit` hook that asks the page, through the running bridge, for notes the agent hasn't read and adds them to your prompt as context. Then "fix 2" works with no tool call and nothing to forget. How the hook reaches the page (the bridge already holds the connection) is decided in its issue; it changes the bridge, so it waits until the rest has settled. The wider idea, the page's state with each prompt, is #87.

## Later

- **Notes in sketch mode**, on sketch lines and points (decided 2026-12-14: part mode first).
- Notes in the agent's renders when asked (`render` with notes), and notes on another design's parts.

## Decided

| Question | Decision |
| :-- | :-- |
| **One concept** | Comments and drawings are one thing, a note: an anchor, optional text, optional strokes |
| **Where they live** | In the page's storage per design, not in the repo (2026-12-14) |
| **When the entries show** | Always, also with no agent connected; the list shows the connection (2026-12-14) |
| **Sketch mode** | Later; part mode, the timeline and the code first (2026-12-14) |
| **Getting them to the agent** | The agent pulls them (`get_notes`, the count in `get_status`); a prompt hook later |
| **One tool** | The Note tool (<kbd>C</kbd>): a click pins, a drag draws |
| **Numbers** | Per design, never reused |
| **Anchors in part coordinates** | Notes move with their part |
| **After edits** | Re-evaluated; follow geometry that only moved a little; nearest geometry and *changed* when it is gone; never deleted by themselves |
| **Short-lived** | Notes are a way to talk with the agent, not documentation of the design: strokes stay as drawn when the model changes (only pins follow), and resolved notes are cleared (2026-12-15) |

## Build order

Each step a complete pull request into `main` with the agent's side, as in doc 08; the issues are sub-issues of [#80](https://github.com/GustavBorgersen/caad/issues/80).

| Step | What | Done when |
| :-- | :-- | :-- |
| **1** ([#101](https://github.com/GustavBorgersen/caad/issues/101)) | **Pins**: notes on points on faces and edges, and on the selection; the Note tool's click, <kbd>C</kbd>, *Note here…* and *Note on selection…*; numbers, text, storage, the view's pins | You can pin and comment, and notes survive a reload |
| **2** ([#102](https://github.com/GustavBorgersen/caad/issues/102)) | **The agent's tools**: `get_notes` with the picture, `reply_note`, `add_note`, the count in `get_status`, the guide | The agent reads, answers and resolves notes |
| **3** ([#103](https://github.com/GustavBorgersen/caad/issues/103)) | **The notes list** and *after edits*: the chip, the list, resolve, delete, clear, hide, changed notes | Notes can be managed and survive edits to the model |
| **4** ([#104](https://github.com/GustavBorgersen/caad/issues/104)) | **The pen**: strokes in the Note tool, on the model, the geometry under them, the stored view | You can circle and point, and the agent gets what's under it |
| **5** ([#105](https://github.com/GustavBorgersen/caad/issues/105)) | **Timeline rows and code lines** as anchors | Notes on features and code |
| **6** ([#87](https://github.com/GustavBorgersen/caad/issues/87)) | **Notes with the prompt**: the hook | New notes reach the agent without a tool call |
| **7** ([#106](https://github.com/GustavBorgersen/caad/issues/106)) | **Notes in sketch mode** | Notes on sketch lines and points |

Steps 1 and 2 make the loop work end to end; the pen is step 4 rather than first because pins carry most of what people point at, and the pen builds on their storage, view and tools.
