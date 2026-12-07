---
name: backend-routes
glob: "src/modules/**/routes.ts"
description: Fastify route pattern. Zod schema + authz + OpenAPI sync.
priority: 1
---

# Regra: rotas Fastify

Module pattern em `src/modules/<name>/`:

```
routes.ts       — Fastify route registration; thin (declarations only)
schemas.ts      — Zod schemas (request body, query, params, reply)
service.ts      — lógica de negócio
repository.ts   — persistência (Drizzle)
```

## Estrutura de rota

```ts
fastify.post('/customers', {
  schema: { body: CreateCustomerBody, response: { 201: CustomerCreated } },
  preHandler: [requireRole(['bevox_admin', 'support'])],
}, async (req, reply) => {
  const result = await customerService.create(req.body, req.organizationId);
  return reply.code(201).send(result);
});
```

## Authz

- Roles staff Bevox: `bevox_admin` | `support` | `observer` (canon: ADR-022 staff RBAC)
- Cliente-final: JWT Clerk RS256; preHandler resolve `req.organizationId` via `src/integration/resolve-organization-id.ts`
- Callbacks harness: header `X-Execution-Token` validado via plugin `verifyExecutionToken` (rule `backend-harness-contract`)

## OpenAPI sync

- Schemas Zod ↔ OpenAPI gerados via `pnpm openapi:types`
- Após editar rota: rodar `pnpm openapi:types`, revisar diff em `openapi/`, stagear antes de commitar
- Hook `PostToolUse-routes.sh` avisa quando rota é editada sem `openapi/` no stage

## Error mapping

- `@fastify/sensible` para `httpErrors.notFound()`, `badRequest()`, etc.
- 4xx clientes; 5xx infra/lógica. Não vazar stack trace em response.
- Pino loga erro structured antes de responder

## Leituras de staff (`/api/v1/staff/*`)

- Toda leitura de staff tem formato declarado em `src/modules/staff-ops/read.schemas.ts` e é montada por uma função `to*` desse arquivo. A consulta lista as colunas que devolve: nada de `SELECT *` nem `e.*`.
- O mesmo formato é declarado em `openapi/bevox-backend-v1.yaml` (`components.schemas.Staff*`). Depois de editar: `pnpm openapi:types`.
- `test/unit/openapi-staff-read-contract.test.ts` falha quando uma rota de staff não está no contrato ou quando uma leitura responde objeto livre. O `pnpm typecheck` falha quando um formato diverge do contrato (campo, tipo ou nulidade).
- Filtros passam por `src/modules/staff-ops/schemas.ts`: identificador é uuid, data é ISO 8601 com fuso.
- Hash de token, endpoint interno e snapshot de remetente não saem em leitura de staff.
