---
name: design-plan
description: Decide a visual or UI change by looking, not by reading prose. Builds a single-file HTML preview with switchable axes before implementation, compares the shipped result against it afterwards, and puts the resulting proposals on an approval page. Use before any look, surface or layout change, after one ships, or when the user wants to approve or reject a batch of proposed changes.
---

# Design Plan

A visual decision is made by looking at it. This skill runs the loop: **preview, build, compare,
decide**. For choosing a CSS library, use `design-preview`; this skill is for designs you will
build yourself.

## 1. Preview (before building)

Write one self-contained HTML file per design question, in the project's plans directory.

- Show **real surfaces**, filled with this project's realistic content, never lorem ipsum.
- Make every axis switchable from the URL hash (`#look=hud&mode=dark&layout=island`), so a view
  is a link and a headless browser can open any state.
- Add a clean-capture mode (`shot=1`: no chrome, no animation) and a way to freeze live parts
  (`live=0`), so screenshots are repeatable.
- Tag each option **PLANNED**, **LIVE** or **REJECTED**. A reader must always know whether they
  are looking at a promise or at shipped code.
- Tell the user the path to open. Let them pick by reacting; record the pick (and why) in the
  project's memory or decision log.

## 2. Build

Implement against the preview. Treat it as the spec: when code and preview disagree, one of them
is wrong, and step 3 finds out which.

## 3. Compare (after building)

Render the real implementation and the preview for the same state and put them side by side
(preview left, real right, labelled with look and surface). If the project has a compare tool,
use it; otherwise build the smallest one that renders both headlessly. Then list the gaps. For
each, decide which side is wrong:

- **code behind the preview**: fix the code;
- **preview ahead of the code**: either build it or correct the preview, so it stays a source of
  truth.

Flag anything that looks like a bug (broken, blank, unreadable) separately from missing design,
and have it verified on the real target before fixing, since a render harness can fake artefacts.

## 4. Decide (approval page)

Turn proposed changes into one approval page instead of a wall of text. One card per proposal:
ID, title, tag (`shared fix`, `verify first`, `decide`, `look`), a one-paragraph proposal, blockers
or scope, and the side-by-side evidence images. Merge gaps that share a fix across looks into one
card, and mark cards that gate others.

1. Write the cards to a `decisions.json` (shape in `assets/approval-page.mjs`).
2. Generate the page: `node <skill dir>/assets/approval-page.mjs decisions.json out.html`.
   Put it next to the images, since paths are relative to the output file.
3. Give the user the path. They choose Approve, Change or Skip per card, with an optional note,
   and paste back the copied text.
4. Act on the verdicts: approved cards become tickets (with blocking edges), Change cards are
   revised and regenerated under a **new `batch` id**, Skip cards are recorded in the review file
   so they are not proposed again.

The `batch` id keys the page's saved choices, so a regenerated page never inherits stale verdicts.
Do not file tickets, or start fixes, for cards the user has not approved.

## Rules

- Never describe a visual option in prose when a preview is cheap to build.
- Keep the page and the preview single-file and offline: no server, no build step.
- Do not open a browser for the user; give the plain file path.
