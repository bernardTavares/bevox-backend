---
name: backend-tenancy
glob: "{src/**,db/**}"
description: Tenant identity = organizationId/organization_id. ADR-021 + UUIDv7 (ADR-016).
priority: 1
---

# Regra: tenant identity

Fonte canon: `_shared/ADR-021` (organization como tenant), `_shared/ADR-016` (UUIDv7).

## Termo canônico

- TypeScript: `organizationId` (camelCase)
- SQL/schema Drizzle: `organization_id` (snake_case)
- Tabela: `organizations`

## Termo proibido em código novo

- `workspace_id` / `workspaces` — retirado pós ADR-021
- `account_id` / `account` — retirado pós ADR-019 (harness); permanece reservado a semântica financeira (Stripe)
- `tenant` como nome de identificador — use `organizationId`

## Bridge legado legítimo (auditoria 2026-06-02)

Apenas estes 2 arquivos podem referenciar `workspace_id`:

- `src/integration/resolve-organization-id.ts` — resolução workspace→organization durante migração
- `src/integration/harness-dispatch.schema.ts` — schema BullMQ legado, removível quando harness sweep do tenancy fechar (SP-3)

Hook `PostToolUse-tenancy.sh` avisa fora desses dois paths.

## UUID

- Novos UUIDs via `src/shared/uuid.ts` (UUIDv7)
- Nunca `crypto.randomUUID()` (UUIDv4) ou `gen_random_uuid()` em código TS novo
- Em migration SQL: extension `pg_uuidv7` está disponível na imagem custom (`ghcr.io/bernardtavares/bevox-postgres`)

## Parceiro acima da organização

- Uma organização pode pertencer a um parceiro (`organizations.partner_id`, nulo; sem parceiro, a organização é da própria plataforma). O tenant continua sendo a organização: `partner_people` e `embed_grants` levam `organization_id` além de `partner_id`, e o vínculo a que uma linha de `partner_people` aponta (`membership_id`) tem de ser da mesma organização: o guarda de papel só lê o vínculo quando ele é da organização da linha.
- Time (`CLAUDE.md` §16): a pessoa (`people`) é da plataforma e não tem `organization_id`; o vínculo (`memberships`) é que leva a organização, e toda leitura de vínculo é escopada por ela (`src/modules/team/repository.ts`), menos duas, que são pela pessoa: a busca do staff e a leitura do próprio login (`listLoginMemberships`). Os perfis de acesso da plataforma têm `organization_id` nulo; os de uma organização, o dela.
- De onde vem a organização de um pedido (`claimOrganizationId`, `src/plugins/organization-scope.ts`), nesta ordem: `req.orgActor.organization_id` (rotas com `requireOrganizationActor()`; para o login, a organização do caminho); o login numa rota com `requireClerkAuth()` (`req.user.organization_id`: a organização em que o guarda do login achou o vínculo `active` dele, a do caminho, ou a `organization_id` do token só nas cinco rotas de dados de uma organização que não a têm no caminho; sem vínculo admitido, nenhuma, e o pedido é recusado); a impersonação do staff (`req.staff.impersonation_id`); o cabeçalho de teste `x-test-claim-organization`, só com `TEST_AUTH_BYPASS_ENABLED=true`. Nunca do corpo. A `organization_id` do token do login é opcional e deixou de ser portão: quando difere do caminho, o caminho ganha e o vínculo decide (`CLAUDE.md` §16).
- **As rotas do próprio login não têm organização** (`/api/v1/me`, `requireLogin()`): `req.organizationId`, `req.user` e `req.orgActor` ficam vazios, e a `organization_id` do token é ignorada. O escopo é a pessoa do login, `req.loginPerson`, que vem só do token (a pessoa cujo `clerk_user_id` é o do login; ligada pelo e-mail verificado no Clerk ou criada no primeiro uso), nunca do corpo nem do caminho. Ligar o login à pessoa não a põe em organização nenhuma: um convite só vira vínculo `active` quando a pessoa entra na organização que convidou. Toda leitura e escrita ali é por esse id: um login nunca alcança a pessoa nem os vínculos de outro. Organização `deleted` nunca aparece. O login de uma conta apagada não tem `req.loginPerson`: recebe 401, e só nas duas rotas de apagar a conta passa, como `req.deletedLoginPerson` (o id e o estado da exclusão, nada do que a pessoa era). A organização que o login cria nasce com o vínculo `active` dele na mesma transação, e dali em diante vale a regra de sempre: a organização do caminho e o vínculo.
- O registro de um `Idempotency-Key` leva a organização do pedido ou, sem organização, a pessoa do login (apagada ou não: o id é o mesmo); sem nenhuma das duas é erro de servidor (`src/plugins/idempotency.ts`).
- Apagar a conta de uma pessoa atravessa organizações de propósito: é pela pessoa, como a busca do staff e a leitura do próprio login. As leituras e escritas dela (`lockPersonMemberships`, `readAccountDeletionFacts`, `clearBusinessFunctions`, e as da varredura em `repository.ts`) são as únicas, além daquelas duas, que não levam `organization_id`. Uma organização só é desligada por isso quando é da própria plataforma (`partner_id` nulo): a de um parceiro nunca.
- Um parceiro nunca alcança organização que não seja sua. "Não é sua" responde exatamente como "não existe": o mesmo 404 no pedido de acesso, o mesmo `EMBED_GRANT_INVALID` na troca. O token de acesso vale para uma organização só; outra no caminho dá 403.

## ADRs

- `_shared/ADR-021` — organization como tenant canon (supersedes hub-ADR-003)
- `_shared/ADR-016` — UUIDv7
- ADR-019 (harness) — payload organization_id-native
