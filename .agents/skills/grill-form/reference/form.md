# The round form

The pattern used for every grilling round in this repo (Studio v2 review, Turn record).
It uses the `elicitation` module's classes, so read that module's guide first; the
widget host wires the pills, Other boxes and Submit for you.

## Skeleton

```html
<h2 class="sr-only">Round 2 form with five design questions about the Turn record, each with a recommended option and a free-text alternative.</h2>
<form class="elicit">
  <div class="elicit-header" data-icon><span>Turn record details, round 2</span></div>
  <div class="elicit-body">

    <!-- one .elicit-group per question -->
    <div class="elicit-group">
      <label class="elicit-question">Q8. How are records written before a field existed read?</label>
      <div class="elicit-pills" data-name="q8_old_records" data-multi="false">
        <button type="button" class="elicit-pill" data-value="Upgrade on read: the module reads every past shape and projects it to the current one; no backfill">Upgrade on read (recommended)</button>
        <button type="button" class="elicit-pill" data-value="Backfill every stored record once with a migration">Backfill once</button>
        <button type="button" class="elicit-pill" data-value="Other" data-other>Other</button>
      </div>
      <input type="text" class="elicit-other" data-for="q8_old_records" placeholder="Your answer" hidden>
    </div>

    <div class="elicit-group">
      <label class="elicit-question">Anything else I should know before round 3?</label>
      <textarea class="elicit-textarea" data-name="notes" placeholder="Optional notes"></textarea>
    </div>
  </div>
  <div class="elicit-footer">
    <button type="button" class="elicit-skip">Accept all recommendations</button>
    <button type="button" class="elicit-submit">Submit answers</button>
  </div>
</form>
```

## Rules for the parts

- **`data-name`**: `q<n>_<short_key>`, lowercase with underscores. The key shows in the
  submission ("Q8 old records: …"), so make it say what the question is about.
- **`data-value`**: the whole decision as a sentence a later reader understands without
  the form. Quote-safe: no double quotes inside; use the HTML entity if unavoidable.
- **Button text**: a short label; the recommended one ends "(recommended)" and is first.
- **Other**: last on every single-choice question, with its matching `.elicit-other`
  input (`data-for` = the question's `data-name`). Even a yes/no naming question gets
  one: the user may have a better name.
- **Multi-select** (`data-multi="true"`) only when the answers really combine, such as
  "which CI gates" or "which Channels count". Mark each recommended option
  "(recommended)"; no Other. The user may tick a non-recommended one too (they added
  `chat` to the customer Channels that way), so read every ticked value.

## Card options (when a trade-off line helps)

For questions where each option needs a one-line consequence, use the card pill style
from round 1 of the Studio v2 review:

```html
<button type="button" class="elicit-pill" data-value="Owner grants Trainer per person per Store in Studio Settings"
  style="border-radius:12px; padding:14px 16px; display:flex; gap:12px; align-items:flex-start; text-align:left; min-width:180px; box-shadow:0 1px 2px rgba(0,0,0,0.04)">
  <i class="ti ti-user-check" style="font-size:20px" aria-hidden="true"></i>
  <span><span style="font-size:13px; font-weight:500">Owner grants in Studio (recommended)</span><br>
  <span style="font-size:11px; color:var(--text-muted)">POS stays untouched</span></span>
</button>
```

Use cards or plain pills within one question, not both.

## The closing form

```html
<div class="elicit-header" data-icon><span>Turn record details, wrap-up</span></div>
<!-- one sentence summary in a .elicit-question label, then: -->
<div class="elicit-pills" data-name="q16_shared" data-multi="false">
  <button type="button" class="elicit-pill" data-value="Yes, start building">Yes, start building (recommended)</button>
  <button type="button" class="elicit-pill" data-value="Not yet, one more round">One more round</button>
  <button type="button" class="elicit-pill" data-value="Other" data-other>Other</button>
</div>
```
