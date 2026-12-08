# Performance report (December 2026)

Measured on the development machine: RTX 3050 with 4 GB VRAM, Ollama on the host,
all agent roles on `qwen2.5:7b-instruct` (Q4_K_M, 5.1 GB loaded, so about 2.3 GB on the GPU
and the rest on the CPU).

## Where a turn spends its time

From `meta.loop.timings` on the last 7 days of replies (85 turns, all stores):

| Stage | p50 | p90 |
| --- | ---: | ---: |
| Whole turn | 39.7 s | 80.7 s |
| Classify | 30.5 s | 51.1 s |
| Compose | 7.2 s | 27.8 s |
| Retrieve (pgvector + embed) | 0.3 s | 4.7 s |
| Persist, agent, customer lookup | < 0.02 s | < 0.4 s |

Classification is three quarters of the turn. Its prompt (intent catalog, phrasings,
transition hints) is long, and prompt processing on a model that does not fit in VRAM is slow.

## 3B against 7B for classify

The same short classification prompt, warm model, three runs each:

| Model | Size | Warm call | Generation speed | Cold load | Answer |
| --- | ---: | ---: | ---: | ---: | --- |
| `qwen2.5:3b-instruct` | 1.9 GB | 0.2 s | 84 tokens/s | 11.9 s | order_cancel, 0.95 |
| `qwen2.5:7b-instruct` | 4.7 GB | 1.0 s | 16 tokens/s | 10.6 s | order_cancel, 0.95 |

The 3B model fits entirely on the GPU and generates about five times faster. On the real,
much longer classify prompt the gap should be larger, because prompt processing is where
the CPU-offloaded 7B model loses most.

## Recommendation

1. **Classify with `qwen2.5:3b-instruct`.** Try it first in the Playground (owners and
   managers can set the classify model per turn), run the store's scenarios and the
   Reports → Simulation set, and compare accuracy before switching the store's classify row
   in Models and tools.
2. **Keep one compose model** (`qwen2.5:7b-instruct`) for every role that writes to the
   customer, so Ollama never swaps between two 7B-class models in one turn. Each swap
   costs about 11 s on this card.
3. Keep the models resident: set `OLLAMA_KEEP_ALIVE` (for example `30m`) on the host and,
   if VRAM allows, `OLLAMA_MAX_LOADED_MODELS=2` so the 3B classifier and the 7B composer
   both stay loaded.
4. A store that has a faster machine can point its agent at it in Settings → AI server.

## Mistral references

- No `ai_models` row, intent or store setting in the database references Mistral; every
  registered model (`alayon-classify-default`, `alayon-classify-subscription`,
  `alayon-compose-default`, `alayon-compose-subscription`, `alayon-v1`) runs
  `qwen2.5:7b-instruct`.
- `api/data/models.json` keeps `previous_model_name: "mistral:latest"` on three rows as
  history only.
- `api/src/routes/models.js` lists `mistral:7b-instruct` among suggested downloads.
- The host still has `mistral:latest` and `mistral:7b-instruct` installed (4.4 GB each);
  they can be removed with `ollama rm` if nothing else uses them.
