# Delete the sandbox Studio now

The in-browser sandbox on :3100 called itself "Agent Studio", used vocabulary that had drifted from the product, and was the only thing CI tested. We are deleting it now rather than retiring it once Review › Simulate can dry-run confirmations. We accept that there is no way to test confirmation and write paths end to end until Phase 5 adds dry-run confirmation to Simulate. Its three useful inspector ideas (multi-intent iteration chips, per-stage timings, retrieved memory with weights) move into the Playground Context tab in Phase 2.

## Consequences

- CI must gate deploys on the API test suite plus Studio typecheck, lint and production build. Otherwise nothing is tested.
- The `web` compose service, the :3100 smoke check in `deploy-dev.yml`, `STUDIO_SANDBOX_URL` and the docs that point to :3100 go with it.
