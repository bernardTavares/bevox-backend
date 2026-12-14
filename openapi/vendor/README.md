# Vendored contracts

`agent-harness-v1.yaml` is a byte-for-byte copy of
`openapi/agent-harness-v1.yaml` from the bevox-agent-harness repository. It is
the contract of the backend ↔ harness boundary: the dispatch payload the
backend enqueues, the four callbacks the harness sends back and, since
contract 1.3.0, the two knowledge queues that keep the harness's search copy
of the published FAQ in step.

Do not edit it here. A change to the boundary starts in the harness
repository; then refresh the copy and the generated types:

    cp ../bevox-harness/openapi/agent-harness-v1.yaml openapi/vendor/agent-harness-v1.yaml
    pnpm openapi:harness-types

`src/types/harness-contract.ts` is generated from this file.
`test/unit/harness-contract-types.test.ts` fails the typecheck when the Zod
schemas in `src/integration/harness-callbacks.schema.ts` drift from it. It
covers the `/complete` body, the agent profiles (contract 1.1.0), the trace
entry, the `/traces` answer and the `/status` body (contract 1.2.0), and
`knowledge_gaps` plus the queue messages mirrored in
`src/integration/knowledge-messages.schema.ts` (contract 1.3.0).
