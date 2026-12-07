# Alayon seed catalogs

These JSON arrays are the production seed source for the workflow pipeline.

Import the files through the existing APIs:

- `POST /intents/bulk` with `{ "items": <contents of intents.json>, "mode": "upsert" }`.
- `POST /models/bulk` with `{ "items": <contents of models.json>, "on_conflict": "update" }`.
- `POST /training/bulk` with `{ "items": <contents of rag-training.json> }`.

After importing RAG rows, run the training reindex operation so every row receives an embedding. The canonical embedding format is `rag.v6`:

`v=rag.v6 | scope:<scope> | prev:<prev_intent> | curr:<current_intent> | next:<next_intent> | kind:<kind> | slots:<slots> :: u:<user_text> :: ctx:<context_text> :: resp:<response_text>`

Retrieval roles are intentionally separated:

- `promoted`: classifier transition hints and next-intent candidates; `prev_intent` is the current source intent.
- `rag`: verified knowledge and workflow policy for classifier and composer context.
- `example`: response behavior and template examples for the composer.

Examples are not current business facts. Prices, products, promotions, delivery schedules, balances, and order results must come from live tools or verified knowledge rows.
