# Alayon AI — domain glossary

## Store

One POS business location the agent serves. Every piece of agent knowledge, every conversation and every setting belongs to exactly one Store. This is the only word used for it in the product. "Tenant" is an implementation word and is not part of the domain language.

## Business type

The kind of business a Store is, for example water refilling or restaurant. It comes from the Store's record in the POS, and Studio shows it but never edits it. It decides which Template a Store starts from. When a Store's knowledge doesn't match its Business type, Studio warns about it.

## Template

The starting set of agent knowledge for one Business type. A new Store is seeded from the Template that matches its Business type. Only an Operator may save a Store's knowledge as a Template. Existing Stores receive Template changes as Proposals and are never changed directly.

## Re-seed

Replacing a Store's knowledge with its Template's. Only the Owner decides to re-seed, usually after Studio warns that the Store's Business type no longer matches its Template. Whatever the Store had learned on its own is archived and offered back as Proposals, so the Owner can keep any of it. Nothing is lost silently.

## Intent

One kind of customer request the agent knows how to handle, with the phrasings that teach it, the details it needs, the steps it follows and how it replies. Each Intent is either:

- **Live:** customers may reach it. Only live Intents are ever used on a customer Channel.
- **Draft:** not live yet. Only test Channels may use it, and only while the Store is learning (Learning mode Guided or Free) or when a Trainer picks it to rerun a Turn. Imported Intents and new Intents the agent drafts start as drafts.
- **Retired:** switched off everywhere, kept so it can be restored.

## Tool

Something the agent can look up or do for a Store, such as reading prices or placing an order. Every tool is written the same way, whether it ships with Alayon or the Store wrote it, so any tool can be saved to a file and brought into another Store. A tool either reads or writes. A write changes the Store's data, so the customer confirms first. A tool can be for staff only, which keeps it off customer Channels. A tool can keep parts of what it found as slots, and can reuse a recent result instead of looking again. A tool may be one of these:

- **Default tool:** ships with Alayon and works through the Alayon POS. A Store may switch one off, or change it into its own copy. **Reset** brings back the tool as shipped.
- **Store tool:** written by the Store, as a web call, a query of its POS data, or a tool on another server.

## Answer mode

How freely the agent may answer on a single turn:

- **Strict:** answers only within the intents and knowledge it has been given.
- **Open:** may answer more freely.

Each Store sets a default per Channel. Playground and Simulate may override it for a single turn. It is not the same thing as Learning mode.

## Channel

Where a conversation reaches the agent. The customer Channels are SMS and web chat; web chat includes the Studio Chat page and the older chat endpoint. Playground, Simulate and the approval check's replays are test Channels, and their Turns are never counted as customer conversations.

## Turn

One customer message and the agent's reply to it, on one Channel.

## Turn record

The stored account of one Turn: how the agent understood the message, what it retrieved, which tools it ran, which checks changed the reply, how long each step took, and what it expects next. Reports, Review and the Playground read Turns only through their Turn records. Only Turns on customer Channels count as customer conversations. When a reply is rerun, only the newest reply counts. The earlier one is *superseded* and stays on record.

## Rating

A person's thumbs up or thumbs down on the reply of one Turn. A Rating is part of the Turn's record and does not by itself change what the agent knows.

## Held reply

An agent reply on a customer Channel that waits for a person to release it before it is sent. This happens when the Store's Learning mode is Guided. A Held reply gates one message to one customer and changes nothing the agent knows, so it is not a Proposal. Anyone who can chat, Staff included, may release it. If nobody releases it within the Store's timeout (10 minutes unless the Store changes it), it expires unsent and the customer is told someone will get back to them.

## Learning mode

Whether, and how, a Store's conversations produce Proposals: **Off**, **Guided** or **Free**. Set per Store. It is not the same thing as Answer mode.

## Proposal

A suggested change to what the agent knows or does. It waits in Review and has no effect until an Owner or Manager approves it.

- **Origin:**
  - *person*, when a Trainer edits something or picks a better intent or reply;
  - *agent*, when the agent raises it from an uncertain turn;
  - *template*, when the Store's Template has changed.
- **Kind:** what it would change: a phrasing, an example, an intent, or a reply.

"Suggestion" is not a separate concept: it is a Proposal whose origin is *person*. When an Owner or Manager edits something directly, the change takes effect as a new version and is not a Proposal.

Approving a Proposal that changes an intent or a procedure replays the Regression set first, and the change goes live only if it passes; until then customers see nothing of it, and a new intent waits as a Draft. If a line that used to pass now fails, the approval is blocked unless the Owner (not a Manager) overrides it and gives a reason.

## Trainer

A person who may test the agent and raise Proposals for a Store but may not approve them. Only an Owner may grant the Trainer role, per person, per Store, in Studio. It does not come from the POS.

## Operator

The person who runs the Alayon servers. Only Operators add data connections (addresses of outside systems). Owners never do.

## Regression set

A fixed list of customer messages that is replayed through the agent to check that a change didn't break known behaviour. Each Template has a Regression set. Its Stores inherit it and may add lines of their own. The first Regression sets come from the customer lines of the retired Scenarios.
