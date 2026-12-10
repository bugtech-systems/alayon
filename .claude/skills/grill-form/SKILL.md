---
name: grill-form
description: >
  Runs a grilling or design review as a pick-or-type answer form instead of a wall of
  markdown questions: each round is a form with a recommended answer per question, an
  Other box, notes and Submit; settled decisions then go into CONTEXT.md, ADRs and the
  topic's design doc. Use whenever the user says grill me, grill this plan, grilling as a
  form, ask me in a form, design review, decision round, or invokes grilling,
  grill-with-docs or the grilling step of improve-codebase-architecture in this repo.
---

# Grill Form

Walk a plan's design tree with the user one round at a time, where every round is a
form they can answer in a minute: tap the recommended answer, pick another, or type their
own. It replaces the numbered markdown rounds, which the user asked not to use here.

## Step 1 — Work out the frontier

Read `CONTEXT.md`, `docs/adr/` and the topic's design doc first, so no question re-asks a
settled decision or uses a word the glossary has replaced (say Store, not tenant).

List the decisions whose prerequisites are settled: that is this round. A question that
depends on an answer still open this round waits for the next one.

Facts are your job, never the user's. If a question needs a fact from the code, database
or docs, look it up (a sub-agent for a broad sweep) before asking. Questions that do not
depend on the lookup go out now.

## Step 2 — Build the round's form

Call `mcp__visualize__read_me` with modules `elicitation` and `interactive` once per
session (silently), then `mcp__visualize__show_widget` with the form. Follow
`reference/form.md` exactly. The essentials:

- Header names the topic and round: "Turn record details, round 2".
- Questions are numbered on from the last round (Q7, Q8…), never restarting at Q1.
- A single-choice question has 2–4 options, the recommended one **first** and labelled
  "(recommended)", plus Other with a text box. A multi-select question ("which gates",
  "which Channels") marks every recommended option and needs no Other. Each option's `data-value` is the full answer sentence, so
  the submitted text reads as a decision on its own.
- One short line under an option says its trade-off, in the project's words.
- An optional notes box at the end, and footer buttons "Accept all recommendations" and
  "Submit answers".

Keep a round to about 4–7 new questions; re-asked ones from Step 3 come on top. Say one line in chat about what the round covers.

## Step 3 — Read the answers

The submission arrives as one message: the header, then "Q<n> <key>: <answer>" pairs.

- A question missing from the submission is **unanswered**, not accepted. Re-ask it at
  the top of the next round. (This happened twice: Q2 and the final check were skipped.)
- "Accept all recommendations" means every recommended option, nothing else.
- An Other answer that conflicts with the glossary or the code: say so plainly in the
  next round's intro line and ask which is right, as a question in the form.

## Step 4 — Record what got settled

After each round, update the docs right away, in the project's words:

- `CONTEXT.md`: new or sharpened terms only. A glossary, no implementation detail.
- `docs/adr/NNNN-*.md`: only for a decision that is hard to reverse, surprising later,
  and a real trade-off. Number on from the highest existing ADR.
- The topic's design doc: its dated "Decisions" section gets one row per decision.

Do not write code or change anything outside these docs during the grilling.

## Step 5 — Close the tree

When the frontier is empty, show a final short form: a one-line summary of what was
decided and one question, "Is this a shared understanding?", with "Yes, start building"
recommended. Act on the plan only after that yes. Building, committing and pushing each
still follow the user's usual rules (commit only when asked; never push `dev`
unasked, because it deploys).

## What not to do

- **Don't fall back to markdown rounds.** The user asked for the form; use it every round.
- **Don't treat a skipped question as accepted.** Re-ask it.
- **Don't ask the user for facts** you can read in the repo.
- **Don't ask a question whose options depend on an open answer** in the same round.
- **Don't start building** before the shared-understanding yes.

## Reference files

- `reference/form.md` — the form's HTML pattern, option styles and a worked example
