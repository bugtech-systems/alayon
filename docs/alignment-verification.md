# Alignment verification notes

## Out-of-scope findings

- The API image's dependency install reported six npm audit findings (one moderate and five high). Dependency remediation is outside the alignment scope. Review the advisory details and affected dependency paths separately before deciding what to upgrade.

## Custom tool verification

The isolated API test suite creates store-scoped tool bindings, invokes a local HTTP fixture and a local MCP server, and executes a parameterized SQL read against the test database. It checks that a trainer cannot save bindings and that a different store cannot bind or list the configured tools. This is integration evidence with fixtures. Store-specific production connectors and real business cases still need verification.
