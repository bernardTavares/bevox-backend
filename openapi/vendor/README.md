# Vendored contracts

`agent-harness-v1.yaml` is a byte-for-byte copy of
`openapi/agent-harness-v1.yaml` from the bevox-agent-harness repository. It is
the contract of the backend ↔ harness boundary: the dispatch payload the
backend enqueues and the four callbacks the harness sends back.

Do not edit it here. A change to the boundary starts in the harness
repository; then refresh the copy and the generated types:

    cp ../bevox-harness/openapi/agent-harness-v1.yaml openapi/vendor/agent-harness-v1.yaml
    pnpm openapi:harness-types

`src/types/harness-contract.ts` is generated from this file.
`test/unit/harness-contract-types.test.ts` fails the typecheck when the Zod
schemas in `src/integration/harness-callbacks.schema.ts` drift from it.
