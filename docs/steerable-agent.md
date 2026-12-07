# Steerable LangChain chat agent

The LangChain implementation is available through `POST /api/agent/chat`. The
existing `POST /api/chat` route can use it by sending `"mode": "agent"` (or
`"options": {"mode": "agent"}`). Requests without that mode continue through
the existing chat pipeline.

## Turn flow

1. Load the session, customer record, active intent catalog, and runtime settings.
2. Retrieve intent scoped knowledge and transition examples from RAG.
3. Restrict the classifier to the intent flow's allowed intents and tools.
4. Extract only declared slots, validate them against each slot's type and
   constraints, and ask for missing required values.
5. Resolve the selected intent's classifier and compose models. If the selected
   intent defines its own classifier, run one refinement pass with that model
   and intent directive.
6. Require confirmation before executing an intent that can call a write tool.
7. Run the configured tool sequence in order, passing declared slots and prior
   tool results into later calls. Save configured result fields only when they
   pass the intent's slot schema.
8. Compose a customer facing reply from the user message, validated slots,
   retrieved knowledge, and tool results. A grounding check rejects unsupported
   numeric claims; the prompt also treats retrieved examples as style guidance
   rather than factual sources.
9. Predict the likely next intent from the allowed intent set, configured
   transitions, and RAG transition examples. Persist it with its scope as
   `ai_sessions.next_intent` and `ai_sessions.next_scope`; use that prediction
   as the active intent context on the next user turn. Pending slot or
   confirmation interactions keep the active intent in place.

Intent configuration and RAG examples steer runtime behavior. This path does
not fine tune model weights.
Retrieved labeled examples may steer classification only when their intent is
already allowed by the flow. The final composer uses response examples for
tone and phrasing only, never as a source of customer facts.

## Intent fields

Continue using `ai_intents` fields already exposed by `/api/intents`:

- `scope`, `priority`, `flow_mode`, `next_intents`: routing and conversation
  transitions.
- `ai_sessions.current_intent` and `current_scope` record the intent just
  handled; `next_intent` and `next_scope` record the predicted context for the
  following user turn. The agent API also returns `next_intent`, `next_scope`,
  and the prediction source.
- `slot_schema`: accepted slot names, types, required flags, allowed values,
  validation constraints, and question text.
- `tool_name`, `tool_payload_map`, `requires_tool`, `confirmation_required`:
  primary tool contract and write confirmation behavior.
- `system_prompt`, `response_template`, `temperature`: intent specific
  instructions and response settings.
- `metadata.classify_model_name`, `metadata.compose_model_name`, and
  `metadata.fallback_model_name`: model aliases from `ai_models` to use at
  runtime. A selected model row's `system_prompt` and default parameters are
  also applied.
- `metadata.tool_names`: additional tools the LangChain executor may select
  for this intent. The list is filtered against the registered tool catalog.
- `metadata.tool_sequence`: an ordered, bounded list of tools to run
  deterministically. Mutating tools in the list require confirmation.
- `metadata.confirmation_summary`: optional customer facing summary for a
  confirmation step. Placeholders such as `{{contact_number}}` are filled from
  the validated tool arguments.

## Ordered tool sequence

Store `tool_sequence` under the intent's JSON `metadata`. Each step has a
registered `tool` name, optional `as` alias, an `args` object, and optional
`save_slots` mapping. Argument values may reference the session slots,
customer/session context, or earlier results:

- `$slots.contact_number`
- `$customer.id`
- `$session.id`
- `$user_text`
- `$previous.data.customer_id`
- `$steps.account.data.customer_id`
- `$results.0.data.customer_id`

Example intent configuration:

```json
{
  "name": "account_orders_overview",
  "scope": "account",
  "flow_mode": "guided",
  "slot_schema": [
    {
      "name": "contact_number",
      "type": "string",
      "required": true,
      "prompt": "What contact number is on your account?"
    },
    { "name": "customer_id", "type": "string", "required": false }
  ],
  "tool_name": "account.summary",
  "metadata": {
    "classify_model_name": "intent-router",
    "compose_model_name": "friendly-responder",
    "tool_names": ["account.summary", "order.history"],
    "tool_sequence": [
      {
        "tool": "account.summary",
        "as": "account",
        "args": { "contact_number": "$slots.contact_number" },
        "save_slots": { "customer_id": "$previous.data.customer_id" }
      },
      {
        "tool": "order.history",
        "args": {
          "customer_id": "$steps.account.data.customer_id",
          "limit": 5
        }
      }
    ]
  },
  "system_prompt": "Answer account questions from retrieved knowledge and verified tool results.",
  "response_template": "Summarize the customer's recent order history briefly."
}
```

The sequence stops when a tool fails unless that step sets
`"continue_on_error": true`. It is capped at eight steps. `save_slots` values
are ignored if their target slot is not declared or fails validation. Tool
arguments from prior results are passed directly to the next step; the model is
not asked to infer or rewrite them.

## Chat request

```json
{
  "session_id": "optional-existing-session",
  "contact_number": "+639171234567",
  "message": "Can you show me my recent orders?",
  "mode": "agent",
  "options": { "return_trace": true }
}
```

For multi tool calls selected by the model rather than a fixed sequence, add
the allowed names to `metadata.tool_names`. The executor sees only those tools
and receives each previous tool result before it chooses the next call. The
runner executes one tool action per iteration, and rejects arguments that
cannot be grounded in the current message, known customer/session values, or a
successful earlier tool result.
