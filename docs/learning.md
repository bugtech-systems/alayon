# Learning loop and Train Mode

The agent never changes its own behaviour. It proposes; a person approves; an eval gate checks; a bad change rolls back.

## Train Mode (`PUT /api/learning/train-mode`, or the Training mode switch in Studio chat)

| Mode | What happens |
|---|---|
| off | Normal replies. Low-confidence messages still become proposals. |
| guided | SMS replies are held in `ai_reply_drafts`. A person sends or corrects each one through `POST /api/learning/drafts/:id/send`. A correction becomes a training row. |
| free | Like off, plus the agent may call `learn.intent_search`, `learn.intent_propose` and `learn.procedure_draft`. These write drafts only. |

The eval channel always runs in `off`.

## Flow

1. **Observe**: a turn below the confidence threshold writes an `ai_intent_proposals` row.
2. **Group**: `npm run learning:cluster` (or the button in the studio) groups similar proposals. A group with at least 3 messages from at least 2 customers becomes `ready`. Run it nightly.
3. **Approve**: a reviewer edits the name, description and examples and approves. This saves a snapshot in `ai_intent_versions`, creates or updates the intent, and adds training rows.
4. **Gate**: the new intent must score at least 60% on its own examples, and a 30-case sample of existing intents must stay at least 70% and drop no more than 5 points. On failure the change is rolled back automatically and the proposal shows `eval_failed`.
5. **Rollback**: `POST /api/learning/intents/:name/rollback`, restores the previous snapshot.

Procedures are stored and edited as numbered steps with optional tools. Edits save as a new draft; activating one retires the previous active version. The agent does not yet execute procedures step by step.

## Who can do what

Owner and manager: approve, roll back, activate procedures, change Train Mode. Trainer: everything else (review held replies, reject, edit drafts). Cashier (store staff): chat with the agent in Chat and the Playground and give feedback; no other changes.

## Setup

```
npm run migrate          # applies m005_learning.sql
npm run learning:cluster # schedule nightly
```
