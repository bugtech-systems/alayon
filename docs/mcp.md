# MCP tool server

The API serves the tool registry over MCP (Streamable HTTP, stateless,
2026-07-28 spec, TS SDK v2) at `POST /mcp` on the same port as the API.

- **Login:** the same Bearer token as the studio (`POST /api/auth/login`).
  The token decides the store (tenant). No tool takes `tenant_id`.
- **Who sees what:** cashier and trainer get read tools only. Owner and
  manager also get write tools. The GSM service token gets nothing.
- **Writes are two calls.** Call the tool with its args and you get a
  preview: normalized args, warnings (amounts over the store's
  `write_amount_threshold`, default 5000; quantities of 0 or less) and a
  `confirm_token` valid for 5 minutes. Call again with the same args plus
  `confirm_token` and a fresh `idempotency_key` to commit. Voids, refunds,
  cancels and deletes also need `confirm_text`: the record code the preview
  names. Retrying a commit with the same key returns the first result and does
  not run the tool again.
- **Audit:** every read, preview, commit, replay and refusal is written to
  `ai_tool_audit`, append-only for the app role. Changes the chat agent makes
  are logged there too, with channel `agent`.

The REST route `POST /api/tools/:name/run` uses the same guard
(`/api/tools/:name/preview` first for writes), and the studio's tool runner
asks for confirmation before it commits.

## Try it with MCP Inspector

```
npx @modelcontextprotocol/inspector
```
Transport: Streamable HTTP, URL `http://localhost:3200/mcp`, header
`Authorization: Bearer <token from /api/auth/login>`.
