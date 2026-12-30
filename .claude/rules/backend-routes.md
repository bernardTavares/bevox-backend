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
- Token de login que não confere (assinatura, prazo, claims, `kid` que o conjunto de chaves lido não tem): 401 `UNAUTHENTICATED`. Conjunto de chaves do Clerk fora do alcance (a busca falhou ou passou do tempo, a resposta não era um conjunto de chaves): 502 `UPSTREAM_UNAVAILABLE`, em todo guarda de login (`getJwks`, `src/plugins/clerk-auth.ts`). Não trocar um pelo outro: o cliente lê 401 como "saiu da conta". Nenhuma das duas respostas, nem o log, leva nada do token
- Token de login sem `azp`, com `CLERK_AUTHORIZED_PARTIES` configurada: 401, a menos que `CLERK_ACCEPT_TOKENS_WITHOUT_AZP` esteja ligado (desligado por padrão; `CLAUDE.md` §16). Ligado, passa só o token em que a chave `azp` não existe e que é de sessão (`exp` e `sid`); o resto da conferência não muda. Um `azp` que está no token (vazio e nulo também) é sempre conferido contra a lista, com o ajuste ligado ou não: não afrouxar, é o que prende o token de uma página à origem dela. O ajuste é lido da configuração validada (`env()`), que não carrega com ele ligado e sem o emissor, o endereço das chaves ou a lista
- Um `UPSTREAM_UNAVAILABLE` que sabe a espera (`details.retry_after_seconds`) sai também com o cabeçalho `Retry-After`, posto pelo handler de erro quando quem recusou não o pôs
- Callbacks harness: header `X-Execution-Token` validado via plugin `verifyExecutionToken` (rule `backend-harness-contract`)

## OpenAPI sync

- Schemas Zod ↔ OpenAPI gerados via `pnpm openapi:types`
- Após editar rota: rodar `pnpm openapi:types`, revisar diff em `openapi/`, stagear antes de commitar
- Hook `PostToolUse-routes.sh` avisa quando rota é editada sem `openapi/` no stage

## Error mapping

- `@fastify/sensible` para `httpErrors.notFound()`, `badRequest()`, etc.
- 4xx clientes; 5xx infra/lógica. Não vazar stack trace em response.
- Pino loga erro structured antes de responder
- **Nunca logar nem guardar um erro inteiro, nem a mensagem dele.** A mensagem do driver do banco numa consulta que falha é a consulta com todos os parâmetros; o erro do cliente Redis leva o comando com os argumentos. Linha de log: `{ err: errorForLog(err) }` (`src/shared/error-log.ts`: classe, códigos, SQLSTATE e nomes do banco, pilha sem a mensagem, as causas), nunca `{ err }`. Texto guardado ou respondido: `errorSummary(err)`, nunca `err.message` nem `String(err)`. `AppError` nunca é montado com a mensagem de outro erro: o outro vai em `cause`, e o handler o reduz. `test/unit/error-log.test.ts` lê `src/` e falha quando um lugar passa por fora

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

## Conjuntos iniciais da FAQ (`/api/v1/staff/faq-starter-sets`)

- As quatro rotas ficam em `src/modules/faq/starter-sets.staff.routes.ts`; o formato de saída, as funções `to*` e os corpos ficam em `src/modules/faq/starter-sets.schemas.ts` (`StaffFaqStarterSet*` no OpenAPI). O teste de contrato das leituras de staff cobre esse arquivo de rotas. O conjunto é da plataforma: estas rotas não passam pelos montadores da FAQ de uma organização (`CLAUDE.md` §15).
- Leituras (`GET /faq-starter-sets`, com os filtros `active` e `niche`, por nome, uma página de cada vez; `GET /faq-starter-sets/{set_id}`, com os itens por posição): os três papéis.
- Escritas (`POST /faq-starter-sets`, 201; `PATCH /faq-starter-sets/{set_id}`): só `bevox_admin`, com `reason` obrigatório num corpo estrito (campo desconhecido é 400). As duas aceitam corpo de até 4 MiB, o limite da importação da FAQ, para caber `FAQ_IMPORT_MAX_ITEMS` itens nos limites deles. Sem guarda de idempotência, como as outras rotas de staff.
- Recusas: 400 para item que não passa pelas regras de uma linha da importação (`details.rejected`, com a posição e o erro de cada um), para itens demais (`details.limit`) e para pergunta repetida no conjunto (`details.repeated_positions`); 400 para `set_id` fora do formato; 404 para conjunto desconhecido; 409 `FAQ_VERSION_CONFLICT` quando `base_revision` não é a revisão do conjunto (`details.current_revision`); 413 acima de 4 MiB. Nada é gravado em nenhuma delas, e nenhuma leva texto de item.
- Não há exclusão: `PATCH` com `active: false` desliga o conjunto. A mudança que não muda nada não grava nada; `items` troca a lista inteira.
- Criação e mudança são registradas em `faq_starter_set_changes` (quem, quando, motivo, o conjunto e os itens antes e depois), não em `audit_events`: a trilha de auditoria é por organização e o conjunto é da plataforma.

## Acesso embutido (`/api/v1/partner/*`, `/api/v1/embed/*`)

- Rotas em `src/modules/embed/partner.routes.ts` e `src/modules/embed/service.routes.ts`; corpos e respostas em `src/modules/embed/schemas.ts` (corpo estrito: chave desconhecida é 400), declarados no OpenAPI (`PartnerEmbedGrant*`, `EmbedGrantRedeemRequest`, `EmbedAccess`, `EmbedPartnerOrigins`).

| Rota | Quem chama | Credencial | Resposta |
|---|---|---|---|
| `POST /api/v1/partner/embed-grants` | servidor do parceiro | chave do parceiro (`requirePartner()`, esquema `partnerKey`) | 201 `{ code, expires_at }` |
| `POST /api/v1/embed/grants/redeem` | servidor de embutido da plataforma, nunca um parceiro nem o navegador | segredo de serviço (`requireEmbedService()`, esquema `embedService`) | 200 `{ access_token, expires_at, organization, person, partner, modules, hidden }` |
| `GET /api/v1/embed/partners/{public_id}/origins` | servidor de embutido da plataforma | segredo de serviço | 200 `{ origins }` |

- Ordem dos guardas da rota do parceiro, sem trocar: recurso ligado (`embedEnabled()`, senão 501); limite por endereço de rede (`PARTNER_IP_RATE_LIMIT_PER_MINUTE`, 300 por minuto), antes da chave, para frear quem tenta adivinhar; a chave; limite por credencial (`PARTNER_RATE_LIMIT_PER_MINUTE`). Depois o corpo (400) e a organização (404). Nas rotas de serviço: recurso ligado (501), depois o segredo (401).
- Recusas que não dizem o motivo, de propósito. Não acrescentar detalhe a elas, nem em `details`, nem em log:
  - chave ausente, malformada, desconhecida, revogada ou de parceiro desligado: o mesmo 401 com a mesma mensagem (`PARTNER_AUTH_REFUSAL`). Prefixo desconhecido ainda compara um hash, para custar o mesmo tempo;
  - segredo de serviço ausente, errado ou não configurado: o mesmo 401 (`EMBED_SERVICE_REFUSAL`);
  - organização que não existe, é de outro parceiro ou está desligada (`disabled`), e pessoa cujo vínculo ali está `disabled`: o mesmo 404, sem nada gravado. Suspensa (`suspended`) é aceita: as pessoas continuam trabalhando. Vínculo `invited` não é recusa: vira `active`, mudado pelo parceiro (o convite foi aceito, evento `team.invitation_accepted`). Pessoa sem vínculo na organização também não: o pedido cria o vínculo, `active`, com o evento `team.member_registered_by_partner` pelo parceiro, na mesma transação (só ids e códigos: a pessoa, o vínculo, o perfil, o papel e o estado; nunca nome, e-mail ou telefone); o pedido seguinte da mesma pessoa não grava outro. Módulo pedido que o catálogo não conhece é tirado, não recusado;
  - troca: código desconhecido, vencido ou já usado, origem que não cabe no modo de entrega, parceiro desligado, organização que deixou de ser do parceiro ou está desligada, vínculo da pessoa ausente ou não `active`: o mesmo 400 `EMBED_GRANT_INVALID`, sem `details`. Um código recusado depois de reivindicado fica gasto;
  - origens de um parceiro desconhecido, fora do formato ou desligado: lista vazia, nunca 404;
  - token de acesso vencido, adulterado ou malformado: o mesmo 401 (`EMBED_ACCESS_REFUSAL`).
- A troca assina o acesso efetivo da pessoa: o vínculo guardado (perfil e ajustes) cruzado com o papel pedido por último (`partner_people.role`) e os módulos do pedido de acesso (`effectiveAccess` com `partnerRequest`). O token e a resposta levam esse papel (`person.role`), esses módulos e `hidden`, a lista plana das partes escondidas desses módulos (`faq.import`, ...). `hidden` é obrigatório em `EmbedAccess`; um token assinado sem ele continua lido. Baixar o acesso vale no pedido seguinte (o guarda de papel cruza de novo); subir vale na próxima entrada embutida.
- A chave só aparece na linha de comando que a emite, o código só na resposta do pedido, o token só na resposta da troca. Nenhum log leva nenhum deles, nem o prefixo da chave.

## Ator de organização (`requireOrganizationActor()`)

- Aceita três tipos de autor e preenche `req.orgActor`: o login da Bevox (`bevox_user`), o token de acesso embutido (`partner_person`) e a chave do parceiro (`partner`). Vem antes de `requireOrganizationScope()`, que lê a organização de `req.orgActor` primeiro.
- **O login** passa pelo miolo de `requireClerkAuth()` (`authenticateClerkLogin`): a organização é a do caminho (`:organization_id`), nunca a `organization_id` do token, que é opcional e, quando difere do caminho, não é recusa. O login só passa com vínculo `active` nessa organização; sem vínculo, de outra organização, `invited` ou `disabled` é o mesmo 403 (`errors.noActiveAccess`), sem dizer qual, e a leitura que falha é erro de servidor. `req.user` é esse vínculo e `actor_id` é o id dele, nunca nulo. Nas cinco rotas de dados de uma organização que não a têm no caminho (`GET /api/v1/customers/:id/profile`, `GET` e `POST …/customers/:id/facts`, `GET …/customers/:id/export`, `GET /api/v1/realtime`) a organização é a `organization_id` do token, com o mesmo vínculo conferido; sem ela, 403. Antes de recusar, o login sem pessoa pode ser ligado pelo e-mail verificado no Clerk (ligar não muda vínculo nenhum), e o vínculo `invited` **desta organização** com convite aberto vira `active`: entrar é o único jeito de um login aceitar um convite, e aceita só o da organização do pedido (`CLAUDE.md` §16). Enquanto o Clerk pede pausa (429), nenhum login é consultado e o pedido é recusado como sempre. Vale igual em `requireClerkAuth()`: toda rota de organização confere o vínculo do login.
- **A pessoa de um parceiro:** o guarda lê, em toda rota, a linha de `partner_people` do sujeito do token e o vínculo dela; sem linha, sem vínculo ou vínculo não `active` é o mesmo 403 do guarda de papel, mesmo nas rotas sem ele (os dados da organização, o tempo real). O que leu fica no pedido (`req.partnerPersonAccess`) para o guarda de papel.
- **A chave do parceiro** é reconhecida pelo prefixo do valor (um JWT nunca começa assim), conferida pelo mesmo miolo de `requirePartner()` (`authenticatePartner`), e passa pelo limite por credencial. A organização do caminho tem de ser do parceiro: senão 404, a mesma resposta para alheia, sem parceiro, `deleted` e inexistente. Numa rota sem `:organization_id` a chave é recusada com 401. O autor `partner` não tem papel de organização.
- **Só o login:** com `{ loginOnly: true }` o guarda nem tenta a chave do parceiro e o token embutido, que recebem o 401 do login. É o da lista antiga `GET …/users`.
- **Toda rota de organização que um login alcança monta este guarda, depois o de escopo e o de papel**; nenhuma usa mais `requireClerkAuth()` sozinho. Com os três tipos de autor: os dados da organização (`GET` e `PATCH /api/v1/organizations/:organization_id`), os ajustes (`GET` e `PATCH …/settings`), o onboarding (`GET …/onboarding`, `POST …/onboarding/advance`) e `GET /api/v1/realtime`. Nas rotas de escrita e nas de ajustes e onboarding entram o login e a chave; a pessoa embutida fica só com a leitura dos dados e com o tempo real (403 no resto). Entram também com os três as da FAQ, as do time e as das cinco áreas do negócio (seção "Guarda de papel"). Só para o login (`{ loginOnly: true }`): as rotas antigas de calendário, a lista de espera (`…/waitlist-entries`), a ligação com o Google (`…/google/…`), os pagamentos, os canais (`…/channel-connections`) e as aprovações (`…/executions`), várias das quais leem o id de login de quem chama para registrar quem agiu.
- As escritas passam o autor ao serviço (`authorOf(req)`), que grava a trilha de auditoria. A resposta dos dados da organização não leva `partner_id`, `external_id` nem os campos de quem mudou o estado (`toOrganizationView`).
- Para trocar uma rota: o handler e o que ele chama deixam de ler `req.auth` e `req.user` (a pessoa de um parceiro não tem nenhum dos dois); usam `req.orgActor` (`actor_id` para a auditoria); a rota ganha a conferência de papel de que precisar, com o módulo dela quando é de um (`requireOrganizationRole()`, seção "Guarda de papel"); o OpenAPI ganha `embedAccess` no `security` da rota.
- A chave do parceiro abre só as rotas listadas acima, as da FAQ (seção "FAQ"), as do time (seção "Time") e as das tabelas das cinco áreas do negócio (seção "Guarda de papel"). Outra área abre à parte, com o seu módulo.

## Rotas do próprio login (`/api/v1/me`)

- Rotas em `src/modules/me/routes.ts` (`ME_ROUTES`); corpos e respostas em `src/modules/me/schemas.ts` (corpo estrito), componentes `Me*` no OpenAPI, só com `clerkBearer`. `test/unit/openapi-me-contract.test.ts` lê `ME_ROUTES`. O módulo não tem tabela própria: lê e grava pelo repositório do time e pelo serviço de organizações (`CLAUDE.md` §14 e §16).

| Rota | Resposta |
|---|---|
| `GET /api/v1/me` | 200 `{ person, memberships, can_create_organization }` |
| `PATCH /api/v1/me` (`{ language }`, uma etiqueta de idioma ou `null`) | 200 a pessoa |
| `POST /api/v1/me/organizations` (`name`, `timezone`, `currency`, `locale`, os quatro obrigatórios) | 201 `{ organization, membership_id }`, a organização no formato de `GET /api/v1/organizations/:organization_id` |
| `GET /api/v1/me/deletion` | 200 `{ state, organizations, pending_invitations }`: o que apagar a conta faria, ou em que pé a exclusão está |
| `POST /api/v1/me/deletion` (`{ confirm_organization_ids }`, até 50 UUIDs; vazio quando nenhuma organização será desligada) | 200 `{ state: "deleted" }`; 202 `{ state: "pending" }` quando a conta já foi apagada aqui e o login ainda não foi apagado no Clerk |

- Ordem dos guardas, sem trocar: `requireLogin({ limit, limitScope })`, que confere o token, consome o limite por login e só então busca a pessoa (o 429 vem antes de o Clerk ser chamado); depois, nas escritas, `requireIdempotency()`, cujo registro é da pessoa e por isso vem depois do login. Sem `requireOrganizationScope()` nem guarda de papel: não há organização.
- Limites por login, não por endereço de rede: 60 por minuto para os `GET` e o `PATCH` juntos (`ME_RATE_LIMIT`), 5 por minuto para a criação (`ME_CREATE_RATE_LIMIT`, escopo `login_create_organization`) e 3 por minuto para o pedido de apagar a conta (`ME_DELETE_RATE_LIMIT`, escopo `login_delete_account`), cada um contado à parte. Todo pedido com token válido conta, inclusive a repetição de uma chave, o 400, o 403 e o 409.
- Recusas do guarda: 401 para tudo o que não é login da Bevox (sem token, token que não confere, chave de parceiro, token de acesso embutido, token de staff); 502 `UPSTREAM_UNAVAILABLE` quando o conjunto de chaves do Clerk não pôde ser lido (seção "Authz"); 429 com `Retry-After`; 403 `FORBIDDEN` com `details.reason` `email_not_verified`; 409 `CONFLICT` com `login_conflict` (a pessoa do e-mail tem outro login); 502 `UPSTREAM_UNAVAILABLE` quando a pessoa ainda não existe e o Clerk não pode ser consultado (fora do ar, no limite ou sem `CLERK_SECRET_KEY`). Nada é gravado em nenhuma.
- **A recusa de um login sem pessoa fica lembrada** na memória do processo (`src/modules/team/clerk-lookup-memory.ts`) e é respondida dali, sem o Clerk: 10 segundos para `email_not_verified` e para a consulta que falhou, 30 para `login_conflict`. Quando o Clerk responde 429, nenhum login é consultado até passar o `Retry-After` dele (no máximo 60 segundos). O 502 leva então `details.retry_after_seconds` e o cabeçalho `Retry-After`, posto pelo guarda: a espera do Clerk, ou os segundos que faltam da consulta lembrada. Sem `CLERK_SECRET_KEY` não há espera a dizer. O 403 e o 409 não mudam de formato.
- `GET /api/v1/me` nunca aceita convite: mostra o convite aberto como `invited`, e a pessoa o aceita entrando na organização (um pedido a uma rota dela, por exemplo `GET …/team/me`).
- Recusas da criação: 400 `INVALID_INPUT`; 403 `FORBIDDEN` com `signup_not_released` (o portão do cadastro, hoje aberto a todos); 409 `CONFLICT` com `already_has_organization` (a pessoa é, ou já foi, membro ativo de uma organização; convite não aceito não conta). De dois envios ao mesmo tempo, mesmo com a mesma chave, um cria e o outro pode receber esse 409. No 409 nenhuma organização nem vínculo é gravado, mas o primeiro pedido de um login já o ligou à pessoa dele.
- `details` leva só códigos: nunca e-mail nem nome.
- O nicho da organização criada é o valor reservado `to_be_defined`, que as leituras da organização devolvem como está: a tela mostra palavras próprias para ele.
- **Conta apagada:** o login de uma pessoa de conta apagada recebe 401 `UNAUTHENTICATED` em toda rota deste guarda, sem nada da pessoa na resposta. Só as duas rotas de apagar a deixam passar (`requireLogin({ admitDeletedAccount: true })`), como `req.deletedLoginPerson` (`{ id, deletion }`), nunca como `req.loginPerson`. Rota nova do login não ganha essa opção sem motivo. `PATCH /api/v1/me` contra uma pessoa apagada entre o guarda e a escrita também responde 401.
- **Apagar a conta** (`CLAUDE.md` §16). `GET /api/v1/me/deletion` não pede prova e não grava nada: `state` (`none`, `pending`, `deleted`), um item por organização `active` ou `suspended` em que a pessoa é ativa (`organization` com `id` e `name`, `membership_id`, `effect` `organization_disabled` ou `membership_ends`, `other_active_members`) e `pending_invitations`. Nunca o nome de outra pessoa. Para a conta já apagada, só o estado.
- **Recusas de `POST /api/v1/me/deletion`, nesta ordem, nenhuma grava nada:** as do guarda (401, o 502 do conjunto de chaves, 429); 403 `FORBIDDEN` com `details.reason` `reverification_required` e `details.max_age_minutes` (10) quando o token não prova entrada ou confirmação recente; 400 `INVALID_INPUT` (sem `Idempotency-Key`, depois corpo fora do formato); 502 `UPSTREAM_UNAVAILABLE` quando o login não poderia ser apagado no Clerk (sem `CLERK_SECRET_KEY`, ou o Clerk em pausa por um 429, então com `Retry-After` e `details.retry_after_seconds`); 409 `CONFLICT` com `details.reason` `deletion_plan_changed` quando as organizações confirmadas não são exatamente as que seriam desligadas. A prova vem antes de `requireIdempotency()` de propósito: nem a falta da chave nem uma resposta guardada passam na frente dela.
- **A prova** é o claim `fva` do token do Clerk, lido só de um token já conferido (`firstFactorAgeMinutes`); a janela é uma constante (`REVERIFICATION_MAX_AGE_MINUTES`, `src/modules/me/service.ts`). Só esta rota a pede. No modo de teste, `x-test-clerk-fva` (`3,-1`) faz as vezes do claim, só junto de `x-test-clerk-user`.
- **Repetir é seguro:** a primeira exclusão vale e nada é gravado de novo. A mesma chave repete a resposta guardada (o registro é da pessoa, apagada ou não); outra chave, ou outro aparelho, recebe o estado, e o login é tentado de novo no Clerk quando ainda está pendente. A conta já apagada não recebe o 502 da falta do Clerk: não há nada a começar.
- A falha do Clerk depois do commit nunca vira erro: a resposta é 202 `pending`, e a varredura termina (regra `backend-workers`).

## Organizações do parceiro (`/api/v1/partner/organizations`)

- Rotas em `src/modules/partners/organizations.routes.ts`; corpos e respostas em `organizations.schemas.ts` (corpo estrito), declarados no OpenAPI (`PartnerOrganization*`, `OrganizationStatusChangeRequest`, `OrganizationOwner`). Não dependem do embutido estar ligado.
- A criação aceita o dono opcional, `owner` (`name`, `email`, estrito): a pessoa é convidada com o perfil da plataforma `owner` (vínculo `invited`, convite pelo Clerk depois do commit; `CLAUDE.md` §14 e §16). O pedido repetido (o mesmo `external_id`, `created: false`) não convida ninguém. A resposta não leva o dono nem o estado do convite.

| Rota | Resposta |
|---|---|
| `POST /api/v1/partner/organizations` | 201 `{ organization, created: true }`; 200 `{ organization, created: false }` quando o parceiro já tem uma com aquele `external_id`; 409 `PARTNER_ORGANIZATION_LIMIT` |
| `GET /api/v1/partner/organizations` | página (`data`, `pagination`), só as do parceiro, sem as `deleted`; filtros `status` e `external_id` |
| `GET /api/v1/partner/organizations/:organization_id` | a organização, inclusive desligada; 404 |
| `POST …/:organization_id/suspend`, `POST …/:organization_id/reactivate` | a organização; corpo `{ reason }`; 403 `ORGANIZATION_STATUS_FORBIDDEN`; 404 |

- Guardas, nesta ordem: limite por endereço de rede, a chave (`requirePartner()`), limite por credencial (`partnerRateLimits`, `src/modules/partners/rate-limits.ts`). O limite por credencial é um só para estas rotas, a de acesso embutido e as rotas da organização.
- Estas rotas não passam por `requireOrganizationScope()`: o parceiro lê uma organização desligada aqui, e é recusado nela pelas rotas da organização (403 `ORGANIZATION_DISABLED`).
- A organização devolvida nunca leva `partner_id`.

## Staff: organizações e parceiros (`/api/v1/staff/organizations`, `/api/v1/staff/partners`)

- Rotas em `src/modules/organizations/staff.routes.ts` e `src/modules/partners/staff.routes.ts`. Toda escrita leva `{ reason }` no corpo e monta o autor a partir do token (`req.staff`), nunca do corpo.
- `POST /api/v1/staff/organizations` aceita o dono opcional, `owner` (`name`, `email`, estrito, `OrganizationOwner` no OpenAPI): convidado com o perfil da plataforma `owner`, como na porta do parceiro e em `pnpm organizations create --owner-name --owner-email`. Só numa criação; a resposta não muda.
- Papéis: os três leem; `bevox_support` suspende e reativa organização (reativar só a partir de suspensa: quem decide é o serviço, 403 `ORGANIZATION_STATUS_FORBIDDEN`); todo o resto é de `bevox_admin`.
- `POST /api/v1/staff/partners/:partner_id/credentials` é a única resposta do backend que leva uma chave: uma vez, com `cache-control: no-store`. Nenhuma outra rota, linha de tabela, registro de histórico ou log a leva; só o prefixo.
- Credencial e endereço são indicados pelo id e conferidos contra o parceiro do caminho: de outro parceiro é 404.
- As leituras de staff funcionam para organização desligada: não passam pelo guarda de escopo.
- `status_changed_by` responde um de quatro valores, nas leituras de staff e nas do parceiro (`ORGANIZATION_STATUS_CHANGED_BY`): `staff` e `partner` para uma mudança de estado pedida; `user` e `system` para a organização desligada porque a conta do único dono foi apagada (`status_reason` `owner_account_deleted`). Quem lê esse campo fora do backend (o console de staff, um parceiro) precisa conhecer os quatro. Coluna que ganha valor novo ganha o valor no esquema e no contrato na mesma mudança: a leitura termina num parse e responde 500 para o que não conhece.
- Trazer de volta uma organização desligada por falta de dono: `bevox_admin` reativa e, em seguida, dá um dono pelo time de staff (`CLAUDE.md` §14).

## Estado da organização nas rotas

- `requireOrganizationScope()` lê o estado (sem cache) depois de conferir que quem chama alcança a organização, e recusa a desligada com 403 `ORGANIZATION_DISABLED`. Vale para toda rota por organização, para o login, a pessoa embutida e a chave.
- As ações de staff que fazem a IA rodar (`replay`, `deadLetterReplay`, `overrideAi`, `returnToAi`) respondem 409 `ORGANIZATION_NOT_ACTIVE` fora de `active`. Começar uma personificação é recusado só na desligada.

## Idempotência

- O registro de um `Idempotency-Key` fica sob um resumo da organização, do método e do caminho (`src/plugins/idempotency.ts`): a mesma chave em outro pedido, de outra organização ou de outra rota, não repete a resposta do primeiro. `requireIdempotency()` vem depois do guarda de escopo.
- Nas rotas do próprio login, sem organização, o resumo leva a pessoa: a mesma chave de outro login não repete a resposta alheia. Ali `requireIdempotency()` vem depois de `requireLogin()`. A pessoa de conta apagada (`req.deletedLoginPerson`) é a mesma pessoa para o resumo. Pedido sem organização e sem pessoa é erro de servidor.
- A falha ao gravar o registro não muda a resposta; o log leva só a classe do erro e a chave, nunca a resposta.

## Guarda de papel (`requireOrganizationRole()`)

- `app.requireOrganizationRole({ minimum, module })` (`src/plugins/organization-role.ts`) vem depois de `requireOrganizationActor()` e de `requireOrganizationScope()`, e antes de `requireIdempotency()`. Preenche `req.orgRole`.
- De onde vêm o papel e os módulos de cada autor:
  - chave do parceiro: passa em todo mínimo e em todo módulo (`req.orgRole = "partner"`);
  - pessoa de um parceiro: a linha de `partner_people` do sujeito do token (do parceiro e da organização do token) e o vínculo dela (`memberships`, com o perfil de acesso e os ajustes), lidos a cada pedido, numa leitura só (a do guarda do ator, `req.partnerPersonAccess`, reusada quando é da organização do ator). Sem linha, sem vínculo ou vínculo não `active`: 403, a mesma recusa do login. Senão, o acesso é o efetivo do vínculo cruzado com o que o token pede (`effectiveAccess` com `partnerRequest`, `src/modules/team/access.ts`): o papel é o menor dos dois e os módulos são os que os dois têm, então o parceiro só consegue pedir menos do que está guardado. O módulo da rota tem de estar nesse acesso (senão 403, com `details.module`, mesmo que o token o peça); depois o papel tem de alcançar o mínimo;
  - login da Bevox: o vínculo do login (a pessoa cujo `clerk_user_id` é o do login) na organização do caminho, lido a cada pedido pelo guarda do login (`req.loginAccess`, reusado aqui quando é da organização do ator): o estado, o papel efetivo guardado e, como estão guardados, o perfil e os ajustes. O papel do token de login não é o da organização e não é usado. Sem vínculo, de outra organização ou não `active`: 403 (o guarda do login já recusa antes). O papel guardado tem de alcançar o mínimo; depois o módulo da rota tem de estar no acesso efetivo do vínculo (`effectiveAccess` do perfil e dos ajustes, o que `GET …/team/me` mostra), senão 403 com `details.module`.
- **As duas ordens, de propósito:** o login, o papel e depois o módulo; a pessoa de um parceiro, o módulo e depois o papel. O login recusado pelo papel recebe sempre `details.required_role`, tenha ou não o módulo. Não igualar uma à outra.
- Abaixo do mínimo: 403 `FORBIDDEN`, com `details.required_role`. Sem o módulo: 403 `FORBIDDEN`, com `details.module`. Cada recusa leva só um dos dois. A falta de vínculo `active` não leva nenhum.
- Dos guardas, só este confere o acesso guardado do login (`readStoredAccess`, a mesma função da pessoa de um parceiro), na rota de um módulo e depois do papel: o que não se lê é ali erro de servidor, nunca passagem nem 403. O guarda do login só o lê: um acesso ilegível não derruba a rota que não o olha.
- Sem cache: mudar o papel, o perfil, os ajustes ou o estado de um vínculo vale no pedido seguinte. Leitura que falha não é recusa: o erro passa como está (erro de servidor, nunca permissão).
- A ordem é `professional_viewer < operator < admin < owner` (`roleAtLeast`, em `src/shared/organization-roles.ts`, que o guarda reexporta). Não escrever outra ordenação de papéis.
- Usam o guarda as rotas da FAQ, as do time, a lista antiga `GET …/users` e as das cinco áreas do negócio, cada área com o módulo do mesmo nome: `services` (`SERVICE_ROUTES`), `professionals` (`PROFESSIONALS_ROUTES`), `customers` (`CUSTOMER_ROUTES`), `agenda` (`AGENDA_ROUTES`) e `autonomy` (`AUTONOMY_ROUTES`), em `src/modules/<área>/route-table.ts`. Essas tabelas aceitam os três tipos de autor. Com o mesmo guarda, mas só para o login (`{ loginOnly: true }`): as rotas antigas de calendário (`CALENDAR_ROUTES`, módulo `agenda`) e as de cliente sem organização no caminho (`/api/v1/customers/:id/…`, módulo `customers`). **Toda rota nova de um módulo declara o módulo ao guarda**: a que entra numa dessas tabelas já o recebe do montador; fora das tabelas, é a rota que passa `module`. Uma rota de nenhum módulo declara `module: null` de propósito (hoje, só `GET …/team/me`): o guarda confere só o papel; módulo ausente ou vazio é erro de servidor ao montar a rota. Toda outra rota que um login alcança numa organização também monta o guarda, com o que declara ao lado dela: a lista de espera, `operator` e o módulo `agenda` (`WAITLIST_ACCESS`); a ligação com o Google, `admin` e `agenda` (`GOOGLE_ACCESS`); os pagamentos (`PAYMENTS_ACCESS`) e os canais (`CHANNELS_ACCESS`), `admin`, de nenhum módulo; as rotas antigas de aprovação, `operator` e o módulo `approvals` (tabela `EXECUTION_ROUTES`); os dados da organização e o tempo real, todo membro (`professional_viewer`, `module: null`); mudar os dados e ler e mudar ajustes e onboarding, `admin`, de nenhum módulo. **Rota nova que um login alcança sem o guarda de papel não passa:** `test/unit/server-route-table.test.ts` monta o servidor inteiro, lê os guardas de cada rota (cada guarda diz o que é, `src/shared/route-guards.ts`) e falha quando falta o papel, quando a ordem não é ator, escopo, papel e idempotência, ou quando uma rota fora das tabelas dos módulos não está na lista dele com o menor papel e o módulo; `test/integration/route-roles.test.ts` pergunta o mesmo ao servidor de verdade, rota por rota e papel por papel. Toda rota de organização confere ainda o vínculo `active` do login e da pessoa de um parceiro (seção "Ator de organização"): sem ele, o mesmo 403.

## FAQ (`/api/v1/organizations/:organization_id/faq`, `/api/v1/staff/organizations/:organization_id/faq`)

- As rotas são declaradas uma vez em `src/modules/faq/route-table.ts` (`FAQ_ROUTES`) e montadas duas vezes. Cada rota confere parâmetros, consulta e corpo com `schemas.ts`, chama o serviço e responde com a função `to*`. O mínimo de cada rota vem de `FAQ_MINIMUM` (`policy.ts`).

| Rota (depois de `/faq`) | Mínimo |
|---|---|
| `GET /items`, `GET /items/:item_id`, `GET /items/:item_id/versions`, `GET /categories`, `GET /summary` | `operator` |
| `POST /items`, `PATCH /items/:item_id`, `POST /items/:item_id/submit`, `…/return-to-draft`, `…/discard-change` | `operator` |
| `POST /items/:item_id/publish`, `…/archive`, `…/unarchive` | `admin` |
| `POST /items/import` (corpo de até 4 MiB) | `operator` |
| `POST /items/bulk` | `operator`; `publish` e `archive` em lote pedem `admin` |
| `POST /items/:item_id/resync` (sem `base_revision`, corpo sem campo) | `admin` |
| `POST /ai/suggest-answer`, `POST /items/:item_id/validate` (respondem 202 com o pedido de IA) | `operator` |
| `GET /ai/requests/:request_id` | `operator` |
| `GET /evaluation/questions`, `GET /evaluation/runs`, `GET /evaluation/runs/:run_id` | `operator` |
| `POST /evaluation/questions` (201), `PATCH /evaluation/questions/:question_id` | `admin` |
| `POST /evaluation/questions/generate` (202 com o pedido de IA), `POST /evaluation/runs` (202 com a rodada) | `admin` |
| `GET /audit/runs`, `GET /audit/findings` | `operator` |
| `POST /audit/runs` (202 com o relatório), `POST /audit/findings/:finding_id/ignore`, `…/apply`, `…/merge` | `admin` |
| `GET /audit/messages`, `POST /audit/messages` (202 com a mensagem) | `admin` |
| `GET /starter-sets`, `POST /starter-sets/:set_id/apply` | `admin` |
| `GET /readiness` | `operator` |

- **Montador da organização** (`routes.ts`), nesta ordem: `requireOrganizationActor()`, `requireOrganizationScope()`, `requireOrganizationRole({ minimum, module: "faq" })` e, nas escritas, `requireIdempotency()`. Entram o login, a pessoa de um parceiro e a chave do parceiro. O login e a pessoa de um parceiro precisam, em toda rota da tabela, do módulo `faq` no acesso efetivo, além do mínimo (403 com `details.module` sem ele).
- **Montador de staff** (`staff.routes.ts`): os três papéis leem; `bevox_admin` e `bevox_support` escrevem, com `reason` no corpo ao lado dos campos da rota. Uma leitura cujo mínimo é `admin` (hoje, só a conversa com o auditor) é aberta só a `bevox_admin` e `bevox_support` (`staffRolesOf`): o que o operador da organização não lê, o observador também não lê. A exceção é `GET /starter-sets`, que pede `admin` e não tem nada da organização: os três papéis leem (`staffObserverReads` na tabela). O motivo é tirado do corpo antes de a rota conferi-lo. Organização inexistente, `deleted` ou fora do formato: 404. Escrita em organização desligada: 403 `ORGANIZATION_DISABLED`; a leitura funciona. Sem guarda de idempotência, como as outras rotas de staff.
- Toda escrita num item existente leva `base_revision`. Revisão que não é a atual: 409 `FAQ_VERSION_CONFLICT`, com `current_revision`.
- Outras recusas: 409 `FAQ_INVALID_STATE` (o estado do item não permite a ação), 409 `FAQ_ANSWER_REQUIRED` (publicar sem resposta), 409 `FAQ_ITEM_LIMIT` (teto de itens). Item de outra organização ou inexistente: o mesmo 404.
- **Só de staff** (`FAQ_STAFF_ROUTES`, fora de `FAQ_ROUTES`): `POST /resync-all`, para `bevox_admin` e `bevox_support`, com `reason`. Responde `{ requested, reconciled }`; 409 `FAQ_INVALID_STATE` com a sincronização desligada; 502 `UPSTREAM_UNAVAILABLE` quando o pedido de reconciliação não entra na fila (nada é marcado).
- `resync` responde 409 `FAQ_INVALID_STATE` com `details.reason` `nothing_to_send` (item nunca publicado e nada na cópia) ou `index_disabled`.
- O item traz `index` (`state`, `indexed_version_id`, `indexed_at`, `error`); a linha da lista traz `index_state`; o resumo traz `index_pending`, `index_failed` e `unanswered_waiting`.
- **Pedidos de IA** (`CLAUDE.md` §15): as duas rotas `POST` são escritas no montador da organização (guarda de idempotência) e, no de staff, **não levam `reason`** (`staffReason: false` na tabela; um corpo com `reason` é recusado como campo desconhecido). Recusas próprias: 503 `FAQ_AI_DISABLED`, 429 com `Retry-After` e `details.retry_after_seconds`, 502 `UPSTREAM_UNAVAILABLE` quando o job não entra na fila. A leitura responde o mesmo 404 para pedido de outra organização, desconhecido ou de triagem.
- `GET /items` aceita `sort` (`updated`, o padrão, ou `asked`) e o filtro `source`; o item e a linha da lista trazem `asked_count` e `last_asked_at`; a versão traz `validation`; o resumo traz `usage_candidates` e `validated`.
- **Avaliação** (`CLAUDE.md` §15):
  - As quatro escritas levam a guarda de idempotência no montador da organização. No de staff, acrescentar e mudar pergunta e pedir a geração levam `reason`; pedir uma rodada **não leva** (`staffReason: false`), e o corpo é vazio (`{}` ou ausente).
  - `GET /evaluation/questions` filtra por `active`, `origin`, `item_id`, `result` (`passed`, `failed`, `unmeasured`) e `q`. `GET /evaluation/runs` filtra por `mode`. `GET /evaluation/runs/:run_id` com `changed=true` traz só as perguntas cujo resultado mudou.
  - Recusas de uma pergunta: 409 `FAQ_EVALUATION_QUESTION_EXISTS` (com `details.question_id`), 409 `FAQ_EVALUATION_QUESTION_LIMIT`.
  - Recusas da geração e da rodada, nesta ordem: 503 `FAQ_AI_DISABLED`; 429 (limite do dia, com `Retry-After`); 409 `FAQ_INVALID_STATE` com `details.reason` (`generation_running`, `nothing_to_generate`; `evaluation_running`, `no_questions`, `agent_config_invalid`); 502 `UPSTREAM_UNAVAILABLE` quando o job não entra na fila longa.
  - A geração é lida em `GET /ai/requests/:request_id`. A rodada não: ali ela responde o mesmo 404 de um pedido desconhecido, e é lida pelas rotas das rodadas.
  - **Publicar pede confirmação** quando a avaliação da alteração pede: `POST /items/:item_id/publish` tem corpo próprio (`base_revision` e o opcional `confirm_evaluation`); as outras transições recusam o campo como desconhecido. Sem a confirmação, 409 `FAQ_EVALUATION_CONFIRMATION_REQUIRED` com `details` `state` (`running`, `failed`, `worse`, `missing`), `run_id`, `worsened_count` e `question_ids`. A recusa vem depois de `FAQ_VERSION_CONFLICT`, `FAQ_INVALID_STATE` e `FAQ_ANSWER_REQUIRED`, e nunca leva texto de pergunta, de resposta ou do juiz.
  - `POST /items/bulk` aceita `confirm_evaluation` só com `publish` (com outra ação é 400). O resultado de cada item traz `evaluation`: nulo, ou o que confirmar quando o item foi recusado com aquele código.
  - A versão traz `evaluation` (a rodada da alteração: `running`, `done`, `failed` ou `skipped`, com os totais); o item e a linha da lista trazem `confidence`; `GET /items` aceita `confidence_below` (1 a 100); o resumo traz `evaluation`.
- **Auditor** (`CLAUDE.md` §15):
  - As cinco escritas levam a guarda de idempotência no montador da organização. No de staff, ignorar, aplicar e mesclar levam `reason` (o corpo não tem outro campo); pedir um relatório e mandar mensagem **não levam** (`staffReason: false`).
  - Nenhuma das três ações leva `base_revision`: um achado não tem revisão, e o achado estar aberto é a prova de que os textos não mudaram.
  - `GET /audit/findings` filtra por `state`, `type`, `severity`, `origin` e `item_id`, e ordena pelos mais graves primeiro. `GET /audit/runs` e `GET /audit/messages` são páginas, as mais novas primeiro.
  - Recusas de pedir um relatório, nesta ordem: 503 `FAQ_AI_DISABLED`; 409 `FAQ_INVALID_STATE` com `details.reason` `audit_running`; 429 (limite do dia, com `Retry-After`); 409 com `nothing_to_compare` ou `too_many_items` (com `details.limit`); 502 `UPSTREAM_UNAVAILABLE` quando o job não entra na fila longa.
  - Recusas das três ações: 404 para achado de outra organização ou inexistente (a mesma resposta); 400 para `finding_id` fora do formato; 409 `FAQ_INVALID_STATE` com `details.action` (`ignore`, `apply`, `merge`) e `details.reason`: `finding_not_open` (com `details.state`), `fix_unavailable`, `pending_change` (com `details.item_id`).
  - Aplicar e mesclar respondem o achado e o item (`FaqAuditFindingAction`); a versão criada já está em revisão. A versão traz `audit_finding_id` e `merge_archive` (os itens que a publicação arquivaria, com a pergunta e o estado de cada um).
  - Recusas de mandar mensagem, nesta ordem: 503 `FAQ_AI_DISABLED`; 429 (limite do dia); 404 quando um dos `item_ids` não é item da organização; 502 `UPSTREAM_UNAVAILABLE` quando o job não entra na fila.
  - O relatório e a mensagem não são lidos em `GET /ai/requests/:request_id` (o mesmo 404 de um pedido desconhecido): cada um tem as rotas dele. Os dois mostram `deadline_at`, o prazo do pedido, como a rodada; na resposta do auditor é nulo.
  - O resumo traz `audit`; o item e a linha da lista trazem `open_findings`; `validated` deixa de fora o item que está num achado aberto de contradição.
  - Nenhuma recusa leva texto de pergunta, de resposta, de explicação, de correção ou de mensagem.
- **Conjuntos iniciais e "FAQ pronta"** (`CLAUDE.md` §15):
  - `GET /starter-sets` responde `{ sets }`, os conjuntos ativos sem os itens, os sugeridos primeiro, sem página.
  - `POST /starter-sets/:set_id/apply` responde 200 com `created`, `skipped` e `lines` (`position`, `outcome` `created` ou `skipped_duplicate`, `item_id`). O corpo não tem campo (`{}` ou ausente); no montador de staff leva só `reason`. Leva a guarda de idempotência no montador da organização.
  - Recusas de aplicar: 400 para `set_id` fora do formato ou corpo com campo; 404 para conjunto desconhecido ou desligado (a mesma resposta); 409 `FAQ_ITEM_LIMIT` quando os itens não arquivados mais os novos passariam do teto (nada é criado). Pergunta que a organização já tem não é recusa: é pulada, e aplicar duas vezes não cria nada na segunda.
  - `GET /readiness` responde `ready` e os seis `criteria`, sempre na mesma ordem, cada um com `key`, `passed`, `value` e `required`. Não escreve nada.
- Corpos e respostas são componentes `Faq*` no OpenAPI, fechados. Os corpos de staff são componentes próprios (`FaqStaff*`), com `reason`. `test/unit/openapi-faq-contract.test.ts` lê `FAQ_ROUTES` e `FAQ_STAFF_ROUTES`: rota nova que não está nos dois prefixos do contrato, ou formato que diverge, falha o teste ou o `pnpm typecheck`.

## Time (`/api/v1/organizations/:organization_id/team`, `/api/v1/staff/organizations/:organization_id/team`)

- As rotas são declaradas uma vez em `src/modules/team/route-table.ts` (`TEAM_ROUTES`) e montadas duas vezes, como as da FAQ: `routes.ts` (organização) e `staff.routes.ts` (staff). Cada rota confere parâmetros, consulta e corpo com `schemas.ts` (corpo estrito), chama o serviço (`service.ts`, `profiles.ts`) e responde com a função `to*`. Rota nova entra na tabela, nunca num montador só. As regras do time (`CLAUDE.md` §16) são do serviço, nunca da rota.

| Rota (depois de `/team`) | Mínimo | Resposta |
|---|---|---|
| `GET /members` (filtros `status`, `profile_id`, `business_function`, `q`, o começo do nome; `page`, `per_page`) | `admin` | 200 página de vínculos |
| `GET /members/:membership_id` | `admin` | 200 o cartão (acesso efetivo, portas, profissional ligado, convites) |
| `POST /members` (`name`, `email`, `profile`, opcionais `business_function` e `adjustments`) | `admin` | 201 o cartão |
| `POST /members/:membership_id/resend`, `…/cancel` (corpo sem campo) | `admin` | 200 o cartão; `{ cancelled: true }` |
| `PATCH /members/:membership_id` (`base_revision` e ao menos um de `profile`, `adjustments`, `business_function`) | `admin` | 200 o cartão |
| `POST /members/:membership_id/disable`, `…/enable` (`base_revision`) | `admin` | 200 o cartão |
| `GET /me` (de nenhum módulo; só na organização) | `professional_viewer` | 200 `{ member, access }` |
| `GET /profiles`, `POST /profiles` (201), `PATCH /profiles/:profile_id` (`base_revision`), `DELETE /profiles/:profile_id` (`{ deleted: true }`) | `admin` | parte `team.profiles` |
| `GET /professionals` (filtro `unlinked`, `true` ou `false`; sem página) | `admin` | 200 `{ professionals }`, por nome, cada um com `id`, `name`, `role_type`, `is_active`, `is_bookable` e `linked_membership_id`; nunca e-mail nem telefone; parte `team.agenda` |
| `PUT /members/:membership_id/professional` (`professional_id`), `DELETE …/professional` | `admin` | 200 o cartão; parte `team.agenda` |

- **Montador da organização** (`routes.ts`), nesta ordem: `requireOrganizationActor()`, `requireOrganizationScope()`, `requireOrganizationRole({ minimum, module: "team" })` (`module: null` em `me`) e, nas escritas, `requireIdempotency()`. Entram o login, a pessoa de um parceiro e a chave do parceiro. Em toda rota menos `me`, o login e a pessoa de um parceiro precisam do módulo `team` no acesso efetivo (403 com `details.module` sem ele): o login é julgado antes pelo papel guardado; a pessoa de um parceiro, depois, pelo papel do acesso cruzado. A chave do parceiro passa no guarda e não tem `me` (403).
- **Montador de staff** (`staff.routes.ts`): todas as rotas menos `me`. As quatro leituras (a lista, o cartão, os perfis e os profissionais) são dos três papéis (`staffObserverReads`): são o time da organização, não o conteúdo dela. As escritas são de `bevox_admin` e `bevox_support` (`bevox_observer` recebe 403), com `reason` no corpo ao lado dos campos da rota, inclusive num `DELETE`; o motivo é tirado do corpo antes de a rota conferi-lo. As regras do time julgam o papel do staff: só `bevox_admin` mexe num dono, e `bevox_support` recebe `owner_only`. Organização inexistente, `deleted` ou fora do formato: 404. Escrita em organização desligada: 403 `ORGANIZATION_DISABLED`; a leitura funciona. Sem guarda de idempotência.
- **Recusas:** 409 `TEAM_INVALID_STATE` com `details.reason`: `last_owner` (tiraria o último dono ativo; a pessoa de conta apagada nunca conta como dono ativo, mesmo com o vínculo ligado de novo), `owner_only` (só um dono mexe num dono), `self` (ninguém se desliga), `already_member`, `not_invited`, `no_email`, `in_use`, `profile_in_use` (apagar perfil seguido), `name_taken`, `platform_profile` (mudar ou apagar perfil da plataforma), `professional_linked` (profissional ligado a outro vínculo), `owner_needs_team` (a escrita deixaria um vínculo com o papel `owner` e sem o módulo `team`: em `POST /members`, em `PATCH /members/:membership_id` quando muda o perfil ou os ajustes, e em `PATCH /profiles/:profile_id`, com o `membership_id` do primeiro vínculo que o segue; para todo autor); 403 `FORBIDDEN` para quem não gere o time (membro abaixo de `admin`, `bevox_observer`); 409 `TEAM_VERSION_CONFLICT` com `details.current_revision` (e `membership_id` ou `profile_id`) quando `base_revision` não é a atual; 400 `INVALID_INPUT` para corpo fora do formato e para perfil que não passa por `checkOrganizationProfile` (com os problemas); 404 para vínculo, perfil ou profissional que não é da organização (a mesma resposta para inexistente). `details` leva só ids.
- A mudança que não muda nada responde 200 com o vínculo como está, sem gravar revisão nem evento.
- A lista e o cartão respondem o nome reservado `account_deleted`, com e-mail e telefone nulos, para a pessoa de conta apagada. Ligar de novo o vínculo dela continua permitido (serve só à pessoa que um parceiro apresenta).
- Corpos e respostas são componentes `Team*` no OpenAPI, fechados; os corpos de staff são `TeamStaff*`, com `reason`. `test/unit/openapi-team-contract.test.ts` lê `TEAM_ROUTES`: rota que não está nos dois prefixos do contrato (fora `me`, só na organização), ou formato que diverge, falha o teste ou o `pnpm typecheck`.
- `GET /api/v1/organizations/:organization_id/users` está marcada como obsoleta (`deprecated: true`): responde os campos de sempre dos vínculos da organização (com nome e e-mail), só ao login da Bevox (`requireOrganizationActor({ loginOnly: true })`: a chave do parceiro e a pessoa dele recebem 401) e com o que pede `GET …/team/members`, que a substitui: o papel `admin` e o módulo `team`.

## Aprovações (`/api/v1/organizations/:organization_id/approvals`)

- As rotas são declaradas uma vez em `src/modules/approvals/route-table.ts` (`APPROVAL_ROUTES`, duas listas: as leituras e as decisões) e montadas por `routes.ts`. Uma resposta que espera é uma execução da IA: o id é o da execução.

| Rota (depois de `/approvals`) | Mínimo | Resposta |
|---|---|---|
| `GET` (nenhum; `page`, `per_page` de 1 a 100, 25 por padrão) | `operator` | 200 `ApprovalPage`: as que esperam, a mais antiga primeiro |
| `GET /summary` | `operator` | 200 `ApprovalCounts` |
| `GET /:id` | `operator` | 200 `ApprovalDetail`: a resposta, as últimas 50 mensagens da conversa e o que quem chama pode fazer |

- **Guardas, nesta ordem:** `requireOrganizationActor()`; o guarda de pessoa (`requirePerson`, `policy.ts`); `requireOrganizationScope()`; `requireOrganizationRole({ minimum, module: "approvals" })`; nas decisões, `requireIdempotency()`. Entram o login e a pessoa de um parceiro. **A chave do parceiro passa no guarda de papel de todo módulo, então é este módulo que a recusa:** 403 `FORBIDDEN` com `details.reason` `person_required`, antes do escopo, do papel e de qualquer leitura (a de outro parceiro continua 404, no guarda do ator). O papel do profissional não alcança nenhuma rota: o mínimo do módulo no catálogo o corta.
- **Dado pessoal.** Uma linha da fila e a contagem não leem texto nenhum: a consulta não seleciona o texto da IA nem os parâmetros de uma proposta, só os nomes das ações e se o envio ficou sem confirmação (`send_unconfirmed`), e de um telefone só os quatro últimos dígitos (`phoneTail`, a regra da lista de clientes). O texto só sai em `GET /:id`. Nenhuma resposta leva uma proposta como a IA a escreveu: a ação sai em palavras (`readAnswerActions`, `actions.ts`). Toda resposta é montada campo a campo num formato fechado (`schemas.ts`); nada de uma conversa vai para log, erro ou endereço (as rotas registram o pedido sem a consulta).
- **O relógio é um por resposta** (`queue.ts`): o instante em que a leitura começou decide o que venceu e se o canal ainda aceita resposta, e volta como `now`, com `today` e `timezone` do negócio. Uma resposta além do prazo (`AI_SUGGESTION_TTL_HOURS`) é `expired` pelo relógio, tenha ou não a varredura gravado o estado: sai da fila e da contagem.
- **404 igual** para id desconhecido, de outra organização (ou cuja conversa é de outra) e para a execução que nunca esperou uma pessoa (`waitedForPerson`): o estado diz que esperou enquanto espera e depois de rejeitada ou vencida; a cancelada esperou quando a rodada dela tinha terminado (`completed_at`); depois de qualquer outro, só o evento gravado quando começou a esperar (`execution.complete.waiting_approval`) ou a decisão de uma pessoa: a marca que a decisão deixa na própria execução (`result_payload.decision`, lida primeiro para dizer quem decidiu e quando) ou, para a que foi decidida antes de a marca existir, o evento dela na auditoria. 400 para id fora do formato. As leituras não gravam nada.
- **O leitor de conversa e a janela de resposta são das duas áreas** (`src/modules/conversations/`): `thread.ts` (as mensagens na ordem em que o servidor as gravou, quem falou, o tipo da mídia e nunca a mídia; a mensagem de uma pessoa é gravada com `personSender`), `reply-window.ts` (as 24 horas do WhatsApp, recusadas um minuto antes, e `sendProblem`, o que impede um envio) e `waiting.ts` (quem tem a conversa e quantas esperam uma pessoa).
- Corpos e respostas são componentes `Approval*` e `Conversation*` no OpenAPI, fechados. `test/unit/approvals-route-table.test.ts` lê `APPROVAL_ROUTES` e os guardas do servidor: rota que não está no contrato, guarda fora de ordem ou formato que diverge falha o teste ou o `pnpm typecheck`.

## Busca de uma pessoa pelo staff (`GET /api/v1/staff/people`)

- Rota da plataforma, em `src/modules/team/people.staff.routes.ts`, fora dos dois montadores do time; formato em `people.staff.schemas.ts` (`StaffPerson*` no OpenAPI), coberto pelo teste de contrato das leituras de staff. Os três papéis.
- Exatamente um de `email` (o endereço exato, sem diferença de maiúsculas) e `person_id` (UUID): outro parâmetro, os dois ou nenhum é 400. Sem pessoa, 404. Responde a pessoa (id, nome, e-mail, telefone, `login_linked`) e os vínculos dela em todas as organizações, cada um com a organização, o papel, o estado, o perfil, a função e o acesso efetivo.
- O que ela nunca faz: buscar por parte do e-mail ou pelo nome; gravar qualquer coisa, evento de auditoria inclusive; levar o e-mail buscado a uma linha de log (a rota serializa o pedido sem a consulta, `requestWithoutQuery`) ou ao 404.

## Pedido recusado antes do handler

- Corpo acima do limite da rota (413), JSON inválido ou vazio (400) e tipo de mídia sem leitor (415) respondem `INVALID_INPUT` com o status do framework e uma frase fixa (`src/bootstrap/error-handler.ts`). O log leva só o tipo da recusa: o texto do erro do framework pode citar o corpo.

## Aprovações: decidir (`…/approvals/:id/approve|edit|reject` e as rotas antigas `…/executions/:id/…`)

- As três decisões são linhas da tabela das aprovações (`DECISION_ROUTES`, `src/modules/approvals/decide.route-lines.ts`), mínimo `operator`, módulo `approvals`, com a guarda de idempotência. As rotas antigas por execução (`EXECUTION_ROUTES`) pedem o mesmo papel e o mesmo módulo, só para o login, e passam pelas mesmas regras (`src/modules/approvals/decide.ts`, `CLAUDE.md` §17), com os corpos e as respostas de sempre e sem a conferência da última mensagem vista.
- Corpos estritos (`decide.schemas.ts`): toda decisão leva `last_seen_message_id`; `actions` é `run` (padrão) ou `skip`; as duas que enviam aceitam `send_unconfirmed_seen` (a pessoa foi avisada de que o cliente pode já ter a mensagem); o `text` de uma edição tem de 1 a 4.096 caracteres e não pode ser só espaço; `reason_code` é da lista fechada e `reason_text` (aparado, 1 a 500) vai só para o motivo do registro.
- Recusas, todas com `details` só de ids e códigos, e nenhuma com nada enviado: 404 para resposta de outra organização, inexistente ou execução que nunca esperou uma pessoa (nas rotas antigas esta última é 409 `APPROVAL_NOT_WAITING` com `state` nulo); 403 com `details.required_role` `admin` numa resposta que cobra ou reembolsa; 409 `APPROVAL_BEING_DECIDED` (outra decisão agora, ou um envio ainda sem fim conhecido, então com `retry_after_seconds`), `APPROVAL_NOT_WAITING` (`state`), `APPROVAL_CONVERSATION_NOT_WITH_AI` (`owner`), `APPROVAL_CONVERSATION_MOVED` (`newer_messages`), `MESSAGE_CANNOT_BE_SENT` (`reason`), `APPROVAL_SEND_UNCONFIRMED` (uma tentativa anterior pode ter chegado e o pedido não diz que a pessoa foi avisada; nas rotas antigas, sempre), `APPROVAL_ACTION_FAILED` (`action` em palavras, `reason`, e `partial` quando outra ação da mesma resposta já tinha sido feita); 429 quando o processo já segura os envios que pode; 502 `UPSTREAM_UNAVAILABLE` quando o gateway não confirmou (a resposta continua esperando). O canal recusar não é erro: a resposta é 200 com `state` `not_delivered` (nas rotas antigas, `status` `error`).
- Rejeitar só é recusado por `APPROVAL_BEING_DECIDED`, `APPROVAL_NOT_WAITING` e `APPROVAL_CONVERSATION_MOVED`. `then: "take"` pede também o módulo `conversations` (403 com `details.module`, sem rejeitar nada) e põe a conversa no nome de quem rejeitou, na mesma transação: `next` é `with_me`, ou `none` quando ela já estava no nome de outra pessoa.
- A resposta de uma decisão não leva texto: fica guardada um dia para repetir a mesma `Idempotency-Key`.

## Conversas: escrever (`…/conversations/:id/messages` e `…/conversations/:id/return-to-ai`)

- As duas escritas são linhas da tabela das conversas (`WRITES`, `src/modules/conversations/route-table.ts`), mínimo `operator`, módulo `conversations`, com a guarda de idempotência, pela mesma porta das leituras: o profissional, quem não tem o módulo e a chave de um parceiro são recusados antes de qualquer leitura.

| Rota (depois de `/conversations`) | Corpo | Resposta |
|---|---|---|
| `POST /:id/messages` | `text` (1 a 4.096, não só espaço), `client_message_id`, `last_seen_message_id` | 201 `{ message: { id, at, day, time }, owner }` |
| `POST /:id/return-to-ai` | `last_seen_message_id` | 200 `{ id, owner: "ai" }` |

- Corpos estritos (`schemas.ts`); nenhuma resposta leva o texto, porque fica guardada um dia para repetir a mesma `Idempotency-Key`. As regras estão em `CLAUDE.md` §18.
- **Uma leitura só para mostrar e para julgar** (`readConversationStanding`, `standing.ts`): o que `can` permite é o que a escrita aceita, a não ser pelo que mudou entre as duas.
- Recusas, todas com `details` só de ids e códigos: 404 igual para conversa desconhecida e de outra organização; 400 para `last_seen_message_id` que não é mensagem da conversa e para `client_message_id` que o gateway já entregou com outro texto (`details.field`); 409 `CONVERSATION_NOT_WITH_PEOPLE` (`owner`), `CONVERSATION_MOVED` (`newer_messages`, de quem for), `MESSAGE_CANNOT_BE_SENT` (`reason`), `MESSAGE_REFUSED_BY_CHANNEL` (com `send_unconfirmed` quando uma tentativa anterior da mesma mensagem pode ter chegado), `ORGANIZATION_NOT_ACTIVE` (só ao devolver); 429 com `Retry-After` quando outra mensagem da conversa está saindo; 502 `UPSTREAM_UNAVAILABLE` quando o gateway não confirmou, com `send_unconfirmed` quando ninguém sabe se a mensagem chegou (toda vez, menos no limite de pedidos do próprio gateway) e `retry_after_seconds` enquanto a tentativa ainda pode estar rodando lá.
- Uma falha do gateway sobre a conta do negócio (`CONFLICT`, `NOT_FOUND`, `FORBIDDEN`, `UNAUTHENTICATED`) é `MESSAGE_CANNOT_BE_SENT` com `channel_not_connected`: não é a mensagem que foi recusada.
- **De quem lê ou não:** toda mensagem de uma conversa, nas leituras das duas áreas, diz `by_me`: verdadeiro só na que o próprio leitor escreveu ou editou, pelo vínculo guardado com a mensagem (`membershipOf` acha o de um login e o da pessoa de um parceiro). O id do vínculo nunca sai.
