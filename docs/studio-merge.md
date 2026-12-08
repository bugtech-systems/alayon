# Old sandbox → Agent Studio: what was merged

The old sandbox (`web/public`, http://localhost:3100) ran an in-browser copy of the agent
(`engine/*`) on sample data, with an optional "Live API" source. Agent Studio
(`web/studio`, http://localhost:3101) runs every turn on the real agent for the signed-in
POS store. This table is the review of each sandbox feature: where it lives now, what was
merged in this round, and what was dropped and why.

| Sandbox feature (file) | Decision | Where it is in the Studio / why |
| --- | --- | --- |
| Chat thread with sessions list (`views/chat.js`) | Already in | **Chat** (customers and staff, rating only) and **Playground** (staff: modes, sessions, customer). |
| Mode switch Strict / Open / Training (`chat.js`, `engine/agent.js` `MODES`) | Already in | Playground run setup; modes map to API overrides (`lib/api/turns.ts` `AI_MODES`). |
| Customer persona picker (`chat.js`, `engine/sim.js` `PERSONAS`) | Already in | Playground "POS customer" uses real POS customers, not sample personas. |
| Loop pipeline per reply, stage by stage (`ui/flow.js` `pipe`) | Already in | Playground inspector **Pipeline** and **Flow** tabs, from the live `meta.loop`. |
| Missing-slot form (`chat.js` `slotCard`) | Already in | Playground shows a form for `requested_slots` above the composer (other writer's work, kept). |
| Confirmation card with Confirm / Change / Cancel (`chat.js` `confirmCard`) | **Merged now** | Playground "Check before the agent goes ahead" card: the write tool, the arguments, Yes / No buttons (send "Oo, tuloy po" / "Hindi na po"); "change" is typing a new detail. Works after a reload (the session row is attached to the last turn). |
| Disambiguation choices (`chat.js` `ui.choices`) | Drop | The live agent asks a clarifying question in words; it does not return a list of options. |
| Follow-up suggestion chips (`chat.js` `ui.followups`) | Already in | Playground "Conversation checklist" shows the suggested next intent. |
| Training variants, "pick the best reply" (`chat.js` `variantsBlock`) | Drop | The live agent writes one reply per turn; "Save as example" and the corrected reply in Annotate teach style instead. |
| Good / Bad rating with correct intent and note (`chat.js` `feedbackBar`) | Already in | Playground FeedbackBar: Good, Bad, Annotate (right intent, better reply, note), Save as example. Chat view keeps thumbs only. |
| "What the agent learned" after a rating (`chat.js`, `engine/memory.js` `applyFeedback`) | **Merged now** | After a rating the FeedbackBar lists the memory the reply used (procedure, facts, examples, phrasings) and how the rating moved each example's retrieval weight; a Bad with no correction says it went to Review. API: `POST /messages/:id/feedback` returns `learned`. |
| Turn inspector: intent candidate bars against the threshold (`chat.js`) | Drop | The live classifier returns one intent with a confidence, not a ranked list; Pipeline shows the confidence, the router and the threshold outcome. |
| Turn inspector: memory retrieved, procedure, slots, tool calls, review checks, raw trace | Already in | Pipeline (memory used, guards, models, timings), Logs (raw request, response, trace), Session context (slots, pending action, editable). |
| Memory: three stores with tabs (`views/memory.js`) | Already in | **Memory**: Procedures, Knowledge, Examples, Phrasings, with typed editors and import / export. |
| Memory: retrieval probe "try a customer message" (`memory.js` `probe`) | Already in | Memory "Retrieval preview". |
| Memory: weight and usage on each item (`engine/memory.js` `touch`, weights) | **Merged now** | Each example, fact and procedure shows "Used N× · good · bad · weight" from real replies in the last 90 days (`GET /memory/usage`). Example weights are the ones retrieval applies (`langchain/retrieve.js`, shared `feedbackWeight`). |
| Memory: proposals tab, accept into memory (`memory.js` `proposals`) | Already in | **Review**: proposals, "Draft intent" opens a prefilled intent form, approve runs the eval gate. |
| Memory: "Reset to seed" (`memory.js`) | Drop | Only meaningful for sample data; live stores use versions and rollback instead. |
| Simulate: sample prompts through several modes, matrix (`views/simulate.js`, `engine/sim.js`) | Already in | Reports **Simulation** (persona sets, modes side by side, expected intents, CSV). Orders stop at the confirmation question. |
| Simulate: live scenario runs (`simulate.js` `liveBox`) | Already in | **Reports → Scenarios** (read-only selection by default, confirmed POS runs). |
| Reports: headline figures, stage time, intents, tools, guards (`views/reports.js`) | Already in | Reports **Live agent**. |
| Reports: transitions matrix and turn flowchart (`ui/charts.js` `transitionMatrix`, `ui/flow.js` `turnFlow`) | Already in | Reports intent patterns heatmap, conversation lanes, selected turn flowchart. |
| Reports: mode comparison (`reports.js` `groupedRates`) | Already in | Reports "Modes compared". |
| Notes and annotation pins (`views/notes.js`, `ui/annotate.js`) | Drop | A design-review tool for the sandbox itself (pins saved to `data/annotations.json`), not part of training a store agent. Reviewer notes on replies live in Annotate and Review. |
| In-browser sandbox engine (`engine/agent.js`, `memory.js`, `sim.js`, `tools.js`, `text.js`, `seed.js`) | Drop (Studio is live-only) | A second agent that drifts from the real one would train staff on behaviour customers never see. Safe experiments use the Playground (no POS write without a yes), Simulation (stops before writes) and read-only Scenarios. The sandbox on :3100 stays for offline demos. |

## What changed in this round

- API: `src/memory/usage.js` (usage, labels, before/after diff), `GET /memory/usage`,
  `learned` on `POST /messages/:id/feedback`; `retrieve.js` uses the shared weight function.
- Studio: `UsageLine` on Memory rows, "What the agent learned" in the FeedbackBar, the
  confirmation card in the Playground.
- Tests: `api/test/memory-usage-db.test.js` (weights up and down, per-store counts).
