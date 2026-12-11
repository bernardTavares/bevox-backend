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

## Alertas (`/api/v1/staff/alerts`, `/api/v1/staff/alert-rules`)

- As quatro rotas ficam em `src/modules/alerts/routes.ts`; o formato de saída, as funções `to*` e o corpo do `PATCH` ficam em `src/modules/alerts/schemas.ts`. O teste de contrato cobre esse arquivo de rotas como cobre os de `staff-ops`.
- Leituras (`GET /alerts`, `GET /alert-rules`): os três papéis. Alerta pendente nunca sai em `GET /alerts`.
- Escritas (`PATCH /alert-rules/{id}`, `POST /alert-rules/{id}/test`): só `bevox_admin`, com `reason` obrigatório.
- Edição de regra e aviso de teste são registrados em `alert_rule_changes` (quem, quando, motivo, antes e depois), não em `audit_events`: a trilha de auditoria é por organização e regra de alerta é da plataforma.
- O limite de cada campo depende do tipo da regra (`checkAlertRuleUpdate`): campo que o tipo não usa é recusado com 400.
- Nenhuma resposta e nenhuma linha gravada leva token, segredo ou URL de envio. Erro de envio é um código curto (`HTTP 500`, `timeout`, `network`).

## Acesso embutido (`/api/v1/partner/*`, `/api/v1/embed/*`)

- Rotas em `src/modules/embed/partner.routes.ts` e `src/modules/embed/service.routes.ts`; corpos e respostas em `src/modules/embed/schemas.ts` (corpo estrito: chave desconhecida é 400), declarados no OpenAPI (`PartnerEmbedGrant*`, `EmbedGrantRedeemRequest`, `EmbedAccess`, `EmbedPartnerOrigins`).

| Rota | Quem chama | Credencial | Resposta |
|---|---|---|---|
| `POST /api/v1/partner/embed-grants` | servidor do parceiro | chave do parceiro (`requirePartner()`, esquema `partnerKey`) | 201 `{ code, expires_at }` |
| `POST /api/v1/embed/grants/redeem` | servidor de embutido da plataforma, nunca um parceiro nem o navegador | segredo de serviço (`requireEmbedService()`, esquema `embedService`) | 200 `{ access_token, expires_at, organization, person, partner, modules }` |
| `GET /api/v1/embed/partners/{public_id}/origins` | servidor de embutido da plataforma | segredo de serviço | 200 `{ origins }` |

- Ordem dos guardas da rota do parceiro, sem trocar: recurso ligado (`embedEnabled()`, senão 501); limite por endereço de rede (`PARTNER_IP_RATE_LIMIT_PER_MINUTE`, 300 por minuto), antes da chave, para frear quem tenta adivinhar; a chave; limite por credencial (`PARTNER_RATE_LIMIT_PER_MINUTE`). Depois o corpo (400) e a organização (404). Nas rotas de serviço: recurso ligado (501), depois o segredo (401).
- Recusas que não dizem o motivo, de propósito. Não acrescentar detalhe a elas, nem em `details`, nem em log:
  - chave ausente, malformada, desconhecida, revogada ou de parceiro desligado: o mesmo 401 com a mesma mensagem (`PARTNER_AUTH_REFUSAL`). Prefixo desconhecido ainda compara um hash, para custar o mesmo tempo;
  - segredo de serviço ausente, errado ou não configurado: o mesmo 401 (`EMBED_SERVICE_REFUSAL`);
  - organização que não existe, é de outro parceiro ou não está ativa: o mesmo 404;
  - troca: código desconhecido, vencido ou já usado, origem que não cabe no modo de entrega, parceiro desligado, organização que deixou de ser do parceiro ou não está ativa: o mesmo 400 `EMBED_GRANT_INVALID`, sem `details`. Um código recusado depois de reivindicado fica gasto;
  - origens de um parceiro desconhecido, fora do formato ou desligado: lista vazia, nunca 404;
  - token de acesso vencido, adulterado ou malformado: o mesmo 401 (`EMBED_ACCESS_REFUSAL`).
- A chave só aparece na linha de comando que a emite, o código só na resposta do pedido, o token só na resposta da troca. Nenhum log leva nenhum deles, nem o prefixo da chave.

## Ator de organização (`requireOrganizationActor()`)

- Aceita o login da Bevox ou o token de acesso embutido e preenche `req.orgActor`. Vem antes de `requireOrganizationScope()`, que lê a organização de `req.orgActor` primeiro.
- **Entra rota por rota.** Hoje: `GET /api/v1/organizations/:organization_id` e `GET /api/v1/realtime`. Toda outra rota de organização continua com `requireClerkAuth()`, porque várias leem o id de login de quem chama para registrar quem agiu.
- Para trocar uma rota: o handler e o que ele chama deixam de ler `req.auth` e `req.user` (a pessoa de um parceiro não tem nenhum dos dois); usam `req.orgActor` (`actor_id` para a auditoria); a rota ganha a conferência de papel de que precisar (nenhuma rota de organização confere papel hoje); o OpenAPI ganha `embedAccess` no `security` da rota.
- A chave do parceiro não abre rota de organização.
