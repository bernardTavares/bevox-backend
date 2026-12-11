---
name: bevox-backend-consumer
description: Use ao integrar um projeto da família Bevox (harness, painel staff, web, mobile) com a bevox-backend — API de domínio Bevox (organizations, professionals, services, customers, AISuggestions, callbacks de execução do harness). Cobre os 6 modelos de auth (JWT Clerk cliente-final, JWT staff Bevox, X-Execution-Token, chave de parceiro, segredo de serviço do embutido, token de acesso embutido), o scoping por organization, o acesso embutido de parceiros (chave → código → troca → token) e o contrato harness↔backend (dispatch BullMQ + 4 callbacks). NÃO use para a bevox-meta-api (WhatsApp/Instagram) — essa tem skill própria.
---

# bevox-backend — Consumer Integration Skill

Você está em um projeto da família Bevox que precisa falar com a
`bevox-backend` — o **monolito Fastify de domínio Bevox** (Marco 1). Ela é
dona de `organizations`, `professionals`, `services`, `customers`,
`AISuggestions` e do contrato de execução com o `bevox-harness`.

Fonte canônica: PRD bevox-backend (consume-by-reference, ADR-005:
`$BEVOX_KNOWLEDGE_PATH/10_prd/bevox-backend/2026-05-15-bevox-backend-prd-v1.md`)
e a spec formal `openapi/bevox-backend-v1.yaml` neste repo. **Em caso de
conflito entre esta skill e as fontes canônicas, as fontes ganham** — abra
issue.

## Quando usar esta skill

- O `bevox-harness` está despachando/concluindo execuções contra a backend.
- O painel staff (staff Bevox) precisa de sessões staff / impersonation.
- O `bevox-client` (web/mobile) faz CRUD de organization e sub-recursos.
- Um parceiro (integrador) abre telas de uma organização dentro do próprio
  produto, ou você mexe no servidor de embutido da plataforma.
- Você está debugando 401/403 ao falar com a backend.

## Quando NÃO usar

- Integração WhatsApp/Instagram → use a skill `bevox-meta-api-consumer`.
- Você está modificando a própria `bevox-backend` → leia o PRD canônico +
  `CLAUDE.md` deste repo + ADRs.

## Modelo mental em 30 segundos

```
bevox-client (web/mobile) ──Clerk JWT───────────┐
painel staff              ──staff JWT───────────┤
servidor do parceiro      ──chave do parceiro───┤
servidor de embutido      ──segredo de serviço──┤──► bevox-backend ──BullMQ──► bevox-harness
  (pela pessoa)           ──token de acesso─────┤        ▲                          │
bevox-harness (callbacks) ──X-Execution-Token───┘        └──── 4 callbacks ─────────┘
```

- **Tenant:** tudo é scoped por `organization` (UUIDv7). Path param =
  `:organization_id`. Identidade canônica `organizationId` — canon
  `_shared` / ADR-021 (aceita; supersedes hub-ADR-003).
- **Sem domínio externo aqui:** WhatsApp/Instagram são da meta-api;
  raciocínio de IA é do harness. A backend orquestra e persiste domínio.

## Os 6 modelos de autenticação

| Consumidor | Esquema | Header | Notas |
|---|---|---|---|
| `bevox-client` (cliente-final) | `clerkBearer` | `Authorization: Bearer <JWT Clerk>` | Usuário do produto. JWKS Clerk valida. |
| painel staff (staff Bevox) | `staffBearer` | `Authorization: Bearer <JWT staff HS256>` | Roles `bevox_admin` \| `bevox_support` \| `bevox_observer` (ADR-013). Sessão via `POST /api/v1/staff/sessions`; refresh rotativo. |
| `bevox-harness` (callbacks) | `executionToken` | `X-Execution-Token: <token efêmero>` | Token por execução; só os 4 callbacks `/api/v1/executions/:id/*`. |
| servidor do parceiro | `partnerKey` | `Authorization: Bearer <partner key>` | Servidor a servidor, nunca do navegador. Emitida pela operação (`pnpm partners issue-key`) e mostrada uma vez. Só `POST /api/v1/partner/embed-grants`. Toda recusa é o mesmo 401. |
| servidor de embutido da plataforma | `embedService` | `Authorization: Bearer <embed service secret>` | Só o servidor de embutido da própria plataforma; nunca um parceiro, nunca o navegador. Só `POST /api/v1/embed/grants/redeem` e `GET /api/v1/embed/partners/{public_id}/origins`. |
| pessoa de um parceiro (pelo embutido) | `embedAccess` | `Authorization: Bearer <access token>` | JWT de vida curta recebido na troca do código; uma organização só. Só nas rotas de organização que o aceitam: hoje `GET /api/v1/organizations/:organization_id` e `GET /api/v1/realtime`. As outras recusam. |

Rotas de mutação sensíveis (pagamentos, reembolsos, agendamentos) aceitam
`Idempotency-Key` (plugin opt-in por rota); envie-o sempre em mutações. Endpoints scoped exigem `:organization_id` no path; o
plugin `organization-scope` rejeita acesso fora do escopo do principal.

## Superfície (Marco 1)

- **Health:** `GET /healthz`, `GET /readyz`, `GET /metrics` (sem auth).
- **Staff:** `POST /api/v1/staff/sessions`, `.../sessions/refresh`,
  `.../impersonation/:organization_id/start|end`.
- **Webhook Clerk:** `POST /api/v1/webhooks/clerk` (verificação Svix).
- **CRUD scoped por organization** sob
  `/api/v1/organizations/:organization_id/*`: organization + `settings` +
  `users` + `onboarding` + `onboarding/advance`; `professionals`;
  `services` (+ `services/:id/professionals`); `customers`. Mais
  `customers/:id/profile` e `customers/:id/facts`.
- **Aprovações:** `GET /api/v1/organizations/:organization_id/executions`
  e `POST .../executions/:id/approve | /edit | /reject`. Uma execução em
  `waiting_approval` só age após decisão humana; propostas de cobrança ou
  reembolso sempre exigem aprovação.
- **Callbacks do harness:** `POST /api/v1/executions/:id/status` (PATCH
  aceito como alias), `POST .../traces`, `POST .../stream`, `POST .../complete`.
- **Acesso embutido:** `POST /api/v1/partner/embed-grants` (parceiro),
  `POST /api/v1/embed/grants/redeem` e
  `GET /api/v1/embed/partners/:public_id/origins` (servidor de embutido).
  Ligado só quando o servidor tem os dois segredos do embutido; sem eles,
  501.

Lista formal completa (request/response) em `openapi/bevox-backend-v1.yaml`.

## Acesso embutido: chave → código → troca → token

Um parceiro fica acima das organizações; uma organização pertence a no
máximo um parceiro. O parceiro só alcança as suas: organização que não é
dele responde como a que não existe.

1. **Pedido (servidor do parceiro, com a chave).** Para uma pessoa de uma
   organização do parceiro. A pessoa é identificada pelo `external_id` do
   próprio parceiro; `role` é um de `owner`, `admin`, `operator`,
   `professional_viewer`; `delivery` é `frame` (padrão) ou `direct`.

   ```http
   POST /api/v1/partner/embed-grants
   Authorization: Bearer <partner key>
   Content-Type: application/json

   {
     "organization_id": "<organization uuid>",
     "person": {
       "external_id": "person-42",
       "name": "Ana Exemplo",
       "email": "ana@example.com",
       "role": "operator"
     },
     "modules": ["calendar"],
     "delivery": "frame"
   }
   ```

   → `201 { "code": "<code>", "expires_at": "<ISO 8601>" }`. O código vale
   uma vez e vence em segundos (`EMBED_CODE_TTL_SECONDS`).
2. **Troca (servidor de embutido, com o segredo de serviço).** `frame`
   exige a origem da página que hospeda a tela, registrada pelo parceiro;
   `direct` exige que não venha origem. Um código pedido num modo não troca
   no outro.

   ```http
   POST /api/v1/embed/grants/redeem
   Authorization: Bearer <embed service secret>
   Content-Type: application/json

   { "code": "<code>", "origin": "https://app.example.com" }
   ```

   → `200 { "access_token": "<access token>", "expires_at", "organization":
   { "id", "name" }, "person": { "id", "external_id", "name", "role" },
   "partner": { "id", "public_id" }, "modules" }`. Toda recusa da troca é o
   mesmo `400 EMBED_GRANT_INVALID`, sem dizer o motivo.
3. **Uso (com o token).** `Authorization: Bearer <access token>` nas rotas
   de organização que o aceitam, até vencer (`EMBED_ACCESS_TTL_SECONDS`).
   Não há revogação imediata. O token leva o papel, mas nenhuma rota confere
   papel ainda; os `modules` não são conferidos pelo backend.

Do lado da operação: `pnpm partners create --name "Example Partner"`,
`issue-key`, `add-origin --origin https://app.example.com`, `link-org`
(lista completa: `pnpm partners` sem argumentos).

## Contrato harness ↔ backend

**Dispatch (backend → harness):** a backend cria a row `executions` e
enfileira em BullMQ na fila `bevox.execution.dispatch` (jobId =
`execution_id`, enqueue idempotente). O payload espelha PRD §10.4
`DispatchPayload`.

**Callbacks (harness → backend):** o harness autentica via
`X-Execution-Token` e chama os 4 endpoints acima. `status` aplica a
transição de estado, `traces` persiste os traces, `stream` publica chunks em
tempo real e `complete` entrega o resultado ou o retém em
`waiting_approval`, conforme o modo de autonomia. O token é amarrado à
própria execução: `:id` diferente do da execução do token → 403.

### Nota de fronteira — contrato harness `organization_id`-native

A backend é **`organizationId`-nativa** (ADR-021) e o contrato
backend↔`bevox-harness` é **`organization_id`-native** (ADR-019): o
dispatch e os callbacks emitem/leem `organization_id` (UUID)
**diretamente, sem tradução de tenant**. A ponte `resolveOrganizationId`
foi **colapsada** (SP-3 Phase 2) e não existe mais. O léxico de tenant
legado (`workspace_id`) **não aparece em lugar nenhum**. Consumidores
falam `organization_id` com a backend.

## Regras invioláveis (5)

1. **`organization_id` é o eixo de tenancy.** Endpoint scoped sem o path
   param correto = 403. Nunca tente acessar dados cross-organization.
2. **Envie `Idempotency-Key`** em toda mutação, derivado de evento de
   domínio (não aleatório).
3. **Use o auth certo para o seu papel.** Cliente-final = Clerk JWT; staff
   = staff JWT; harness callback = `X-Execution-Token`; servidor do
   parceiro = chave do parceiro; servidor de embutido = segredo de serviço
   (troca) e token de acesso (rotas da organização). Nunca cruze: a chave
   do parceiro não abre rota de organização.
4. **JWT staff tem vida curta** (access ~900s) + refresh rotativo. Não
   cache token expirado.
5. **Não fale o léxico de tenant legado com a backend.** A ponte é interna
   ao harness↔backend; o fio público é `organization_id`.

## Fonte canônica e versionamento

Esta skill é **derivada** de:

- PRD bevox-backend canônico (consume-by-reference, ADR-005).
- `openapi/bevox-backend-v1.yaml` (contratos formais V1, neste repo).
- ADRs: ADR-021 (tenant identity / rename), ADR-013 (Clerk cliente-final +
  staff JWT), ADR-007 (AISuggestion aprovação humana), ADR-011 (execução /
  callbacks), ADR-005 (consume-by-reference), ADR-008/002 (fronteira de
  módulo).

Quando a backend lança nova versão, atualizar esta skill é parte do mesmo
PR. **Em caso de conflito entre skill e fontes canônicas, as fontes
ganham** — abra issue.
