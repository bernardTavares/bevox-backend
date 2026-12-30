# bevox-backend — Instruções de projeto

## 1. Identidade

`bevox-backend` é a **API de domínio Bevox** — monolito Fastify que possui
e orquestra o domínio de negócio (organizations, professionals, services,
customers, AISuggestions) e o contrato de execução com o `bevox-harness`.
Escopo desta fase: **Marco 1** do PRD bevox-backend.

Status e versão estão no [`README.md`](./README.md) — não duplicar aqui.
Este arquivo cobre **regras de comportamento** que sobrevivem entre versões.

**Não é** UI. **Não faz** raciocínio de IA (isso é do `bevox-harness`).
**Não é** gateway Meta (isso é da `bevox-meta-api`). **Não é** Company OS /
OpenClaw (infraestrutura interna da empresa, não produto).

## 2. Leitura obrigatória antes de mexer

1. PRD bevox-backend canônico — consume-by-reference (ADR-005):
   `$BEVOX_KNOWLEDGE_PATH/10_prd/bevox-backend/2026-05-15-bevox-backend-prd-v1.md`.
   Fonte canônica de escopo, modelo de dados, contratos, tenancy.
2. ADRs canônicas relevantes: ADR-021 (tenant identity), ADR-013 (auth),
   ADR-012 (stack travada), ADR-008/002 (fronteira de módulo), ADR-005
   (consume-by-reference), ADR-007 (AISuggestion), ADR-011 (execução).
3. `openapi/bevox-backend-v1.yaml` — contratos HTTP formais V1.

Quando a documentação canônica contradiz o código, **a documentação
ganha** — corrija o código. Decisão mudou de fato → ADR superseding no
canon (NÃO fork local da spec).

## 3. Stack — travada por ADR-012

Não trocar sem ADR superseding no canon.

| Camada | Tecnologia |
|---|---|
| Runtime | Node.js 20+ LTS |
| Linguagem | TypeScript 5.x `strict: true` |
| HTTP | Fastify 5 |
| ORM | Drizzle ORM + drizzle-kit |
| Banco | PostgreSQL 16+ (dedicado) |
| Cache/fila | Redis 7+ (dedicado) |
| Workers | BullMQ 5 |
| Validação | Zod 4 |
| Logging | Pino 9 + AsyncLocalStorage |
| Observabilidade | OpenTelemetry + Sentry |
| Testes | Vitest 4 + testcontainers |
| Pacotes | pnpm 9 |
| Container | Docker (multi-stage) |

Lista completa em `package.json`. `@fastify/swagger` carrega o YAML em
`mode: 'static'` (sem js-yaml).

## 4. Invariantes não-negociáveis

Valem em **todo** request path. Violação exige confirmação humana + ADR.

1. **Tenant = `organizationId` / `organizations`.** TS `organizationId`,
   DB `organization_id`, tabela `organizations`, plugin
   `organization-scope`, path param `:organization_id`. Identidade
   canônica: canon `_shared` / **ADR-021** (aceita; **supersedes
   hub-ADR-003**). O harness é **`organization_id`-native** (ADR-019);
   a ponte `resolveOrganizationId` foi **colapsada** (SP-3 Phase 2). O
   léxico de tenant legado (`workspace_id` / `workspaces`) **NÃO existe
   em lugar nenhum** — nem em schema de dispatch, nem em callbacks, nem
   no DB. **Nunca** introduzir o léxico legado em nenhum arquivo (inclui
   OpenAPI, este CLAUDE.md, README).

2. **Roles de staff = `bevox_admin` | `bevox_support` | `bevox_observer`**
   (ADR-013). Exatamente esses três. Nada de outros nomes.

3. **Schema em `db/schema/` (top-level).** Migrations via
   `drizzle-kit generate`. SQL à mão só com comentário justificando.

4. **Disciplina ADR aceita-vs-proposta.** ADRs **PROPOSED** NÃO são
   settled e NÃO se implementam: ADR-016 (token-billing) ainda é
   PROPOSED — não implementar como se aceita. **ADR-017 (separação
   organizations/staff_accounts) está ACEITA** (canon `aceita_em
   2026-05-18`) e já materializada no schema (`staff_accounts`). Só
   ADR **Aceita** é vinculante; verificar status no canon antes de
   tratar como bloqueio.

5. **Fronteira de módulo (ADR-008/002).** A backend NÃO tem UI, NÃO faz
   raciocínio de IA, NÃO é gateway Meta, NÃO é Company OS / OpenClaw. A
   fronteira backend↔harness **É** o contrato de dispatch/callback
   `organization_id`-native (ADR-019): **sem tradução de tenant** — o
   mesmo UUID de organização trafega ponta-a-ponta, não há ponto de
   tradução.

6. **Consumir o canon por referência (ADR-005).** PRDs/ADRs vivem no
   `bevox-knowledge` (SoT). Nunca forkar specs para dentro deste repo;
   referenciar via `$BEVOX_KNOWLEDGE_PATH`.

7. **UUIDv7 — fonte única `src/shared/uuid.ts`.** Nada de `serial`,
   `uuidv4`, nem o pacote npm `uuid`. IDs primários sempre UUIDv7 via o
   helper interno.

8. **Runtime flat-`dist`.** Produção roda `node dist/index.js` (sem tsx).
   `tsc-alias` reescreve todo specifier `@/...` / `@db/...` para
   relativo; o build-gate `scripts/check-dist-aliases.mjs` falha o build
   se algum alias cru vazar. Não burlar o gate.

## 5. Estrutura de módulo

Padrão por módulo em `src/modules/<nome>/`:

```
routes.ts      # registra rotas Fastify (valida Zod + chama service)
service.ts     # lógica de negócio
repository.ts  # acesso DB via Drizzle (nunca pg cru)
schemas.ts     # Zod (input + output)
```

- Named exports, sem default exports.
- Imports absolutos: `@/modules/...`, `@/plugins/...`, `@/shared/...`.
- Toda input validada com Zod antes da lógica de negócio.
- Toda query/mutação scoped por `organization_id` (plugin
  `organization-scope` — não bypassar).
- Throw `AppError` (via `@/shared/errors.ts`), nunca `throw new Error(str)`.

## 6. Quando agir vs. quando perguntar

| Situação | Ação |
|---|---|
| Endpoint descrito no PRD canônico com task correspondente | Implementar |
| Teste para código existente | Implementar |
| Refatorar dentro de um módulo, sem mudar contrato externo | Implementar |
| Bug com reprodução clara, sem mudar invariante | Corrigir |
| Decisão estrutural não coberta por ADR aceita | **Parar** — propor ADR draft |
| Mudança em invariante (§4) | **Parar** — confirmação humana |
| Implementar ADR PROPOSED (ex.: ADR-016/017) | **Parar** — não é settled |
| Introduzir léxico de tenant legado fora dos 2 arquivos-ponte | **Parar** — quase nunca legítimo |
| Bypass de plugin (auth, idempotency, organization-scope) | **Parar** |
| Adicionar dependência | **Parar** — listar alternativas + justificar |
| Mudar PRDs/ADRs/runbooks (ou forkar spec do canon) | **Parar** — vai pro canon, não pra cá |
| Burlar o alias build-gate | **Parar** — gap no gate é bug, não atalho |

## 7. Comandos rápidos

```bash
pnpm install
docker compose up -d                 # postgres:16 + redis:7
pnpm migrate:up

pnpm dev                             # Fastify watch (tsx)
pnpm start                           # produção: node dist/index.js

pnpm test                            # unit (vitest)
pnpm test:integration                # integração (testcontainers)

pnpm openapi:types                   # gera src/types/api.ts do YAML
pnpm openapi:check                   # valida o YAML

pnpm typecheck
pnpm lint
pnpm format:check
pnpm build                           # tsc + tsc-alias + alias build-gate
```

## 8. Infraestrutura (orientação)

A backend foi desenhada para rodar como **2 réplicas** num cluster na Hetzner Cloud gerenciado por um repositório de infraestrutura separado (privado). O relevante para mexer no código aqui:

- **Imagem em prod:** `ghcr.io/bernardtavares/bevox-backend:vX.Y.Z` (digest pinado no manifest do hub). Build via GHA `release.yml` em tag SemVer.
- **Dois targets no Dockerfile multistage:**
  - `runtime` — compacto, só `dist/` + prod deps. É o que roda em prod.
  - `migrator` — inclui `scripts/`, `db/`, tsx, dev deps. Usado one-shot para migrations e seed-pilot (`mcp.run_migrations`).
- **Postgres em prod requer extensão `pg_uuidv7`** (M0001 faz `CREATE EXTENSION`). Imagem `postgres:16-alpine` pura **não serve** — manifest do hub aponta para `ghcr.io/bernardtavares/bevox-postgres` (pg16 + pg_uuidv7 + pgvector).
- **Seed do piloto:** `scripts/seed-pilot.ts` (idempotente por UPSERT em chave natural). Em prod (`NODE_ENV=production`), `BEVOX_PILOT_STAFF_PASSWORD` é obrigatório; `BEVOX_PILOT_ORG_ID` permite restart-safe / DR drill.
- **Seed-pilot em prod:** roda no target `migrator`, que copia `src/` (necessário para o `tsx` resolver os aliases `@/`).
- **MFA do staff:** MFA TOTP é Marco-3 (PRD §16.3, ADR-013); o login de staff em Marco-1 é password-only por design. O seed não grava mais o sentinel de MFA; o `seed-pilot` o rejeita via `src/shared/mfa.ts`.

Manifest, smoke scripts e runbook: repositório de infraestrutura (privado). Topologia cross-repo: `$BEVOX_KNOWLEDGE_PATH/20_architecture/_shared/runtime-topology.md`.

## 9. Reciprocidade — nunca código de produto no hub

Assim como o hub de governança (`bevox-PRD-consolidation`) não recebe
código de produto, este repo **não** recebe PRD/ADR/auditoria de
governança. Spec é consumida do canon por referência (ADR-005); mudança
de decisão vira ADR no canon, não edição local.

---

**Primeira tarefa ao começar a codificar:** ler o PRD bevox-backend
canônico inteiro + ADR-021 + ADR-013 + ADR-012. Sem isso, o que você
escreve vai conflitar com decisões já tomadas.

## 10. `.claude/` — config Claude Code

Config rastreada do harness do Claude Code neste repo. Bootstrapped em
2026-06-04 (spec:
`bevox-PRD-consolidation/docs/superpowers/specs/2026-06-04-bevox-backend-claude-config-design.md`).

- **`.claude/agents/`** — 8 agents: 4 engineering-* reaproveitados do
  bevox-harness (backend-architect, database-optimizer, security-engineer,
  code-reviewer; cada um com bloco `## Backend context` ao final) + 4
  backend-specific (`backend-route-reviewer`,
  `backend-schema-migration-engineer`, `harness-callback-auditor`,
  `backend-staff-rbac-reviewer`).
- **`.claude/rules/`** — 8 rules path-bound: `backend-tenancy`,
  `backend-routes`, `backend-db`, `backend-workers`, `backend-tests`,
  `backend-harness-contract`, `backend-stack`, `public-repo-secrets`.
  Cada uma cita ADRs canon aplicáveis.
- **`.claude/skills/`** — 2 skills locais: `bevox-knowledge-contribute`
  (clone do harness; propõe PRD/ADR em canon via worktree
  `bevox-knowledge`) e `backend-module-status` (lê
  `40_roadmap/_shared/delivery-tracker.yml` e reporta status do slot
  bevox-backend).
- **`.claude/hooks/`** — 5 hooks **warn-only** (nunca bloqueiam):
  `SessionStart` (banner: branch, prettier, migration, vizinhos, canon),
  `PreCompact` (snapshot leve em `.claude/state/last-session.md`),
  `PostToolUse-routes/schema/tenancy` (avisos contextuais).
- **`.claude/settings.json`** — permissions allow/deny tunadas
  (`pnpm`, `node`, `tsx`, `git read-only`, `gh pr view/list/checks`,
  `docker compose`); deny em `git push --force*`, `git reset --hard`,
  `Edit/Write(db/migrations/**)`.

Operador local pode copiar `.claude/settings.local.json.example` →
`.claude/settings.local.json` (gitignored) para ajustar model/env.

## 11. Perfis de agente por organização

O comportamento do agente é dado da organização (contrato do harness
1.1.0). Cada organização pode ter perfis em `agent_profiles` e o
roteamento entre eles em `agent_configs.routing_json` (migration
`0021_agent_profiles.sql`). Todo despacho monta `agent_config` por
`getAgentDispatchConfig` (`src/modules/orchestration/agent-profiles.ts`):
prompt e modelo, mais `agents` e `routing` quando a organização tem
perfis. Sem perfis, o despacho é o de sempre e o harness usa o agente
embutido.

- Esquema e validação: `src/integration/agent-profiles.schema.ts`
  (`checkAgentProfiles`), espelho do contrato vendorizado.
- Modelo do perfil: a backend confere só o comprimento de `model` (1 a
  64 caracteres). A política de id de modelo (caracteres permitidos e
  prefixo de provedor) é do harness; um modelo que o harness recusa torna
  o despacho não processável do lado do harness.
- Gravar: `pnpm agent-profiles:apply --org <uuid> --file <arquivo.json>`
  (`--dry-run` valida e mostra o que mudaria, sem gravar; `--clear`
  apaga). O conjunto é validado antes de gravar e substitui o conjunto
  inteiro da organização numa transação: perfil que não está no arquivo é
  removido. O script mostra o que está guardado mesmo quando o conjunto
  guardado não é válido (`inspectAgentProfiles`), e `--clear` ou um
  arquivo válido o conserta.
- Saída do script: 0 sucesso; 1 arquivo inválido ou falha; 2 erro de uso
  (`--org` ausente ou fora do formato UUID, nem `--file` nem `--clear` ou
  os dois, arquivo que não abre ou não é JSON). Com `pnpm -s`
  (silencioso), o pnpm devolve 1 nos dois casos de erro; quem precisa
  distinguir 1 de 2 roda sem `-s`.
- Um conjunto guardado inválido não é despachado. No despacho automático
  (`src/modules/orchestration/cutoff.ts`), a conversa vai para a fila
  humana com a ação de auditoria `conversation.handoff_dispatch_failed`.
  O re-despacho do staff (`redispatchExecution`, em
  `src/modules/staff-ops/actions.repository.ts`) lê o mesmo conjunto; se
  ele for inválido, a ação do staff falha com o erro
  (`AgentProfilesError`) em vez de despachar.
- Ordem de implantação: o harness com o contrato 1.1.0 sobe antes de
  qualquer organização ganhar perfis. Um harness antigo ignora os campos.

## 12. Alertas

Quatro regras, uma linha por tipo em `alert_rules`, criadas pelo próprio
código quando faltam (`ensureDefaultAlertRules`, a partir de
`ALERT_RULE_CATALOG` em `src/modules/alerts/rules.ts`). O escopo e a
unidade do limiar são do tipo, no código; a tabela guarda o que o staff
pode mudar.

| Tipo | Escopo | Condição |
|---|---|---|
| `dead_letter_spike` | plataforma | dead-letters na janela acima do limiar (pela data da transição, `executions.updated_at`) |
| `error_rate` | por organização | com o mínimo de execuções na janela, a parcela de erros acima do limiar |
| `harness_down` | plataforma | harness `down` em avaliações seguidas (o limiar é esse número) |
| `stuck_window` | plataforma | a janela aberta mais antiga acima do limiar, em minutos |

- **Estados** (`alert_events`): `pending` (condição verdadeira, ainda sem
  as avaliações seguidas que a regra pede; não avisa e não aparece),
  `open` e `resolved`. Um índice único parcial garante um só alerta
  pendente ou aberto por regra e escopo.
- **Avaliação:** job repetido no processo de workers (regra
  `backend-workers`).
- **Envios** (`src/modules/alerts/notifiers/`): Telegram e webhook
  assinado (`X-Bevox-Timestamp` e `X-Bevox-Signature`, HMAC-SHA256 de
  `"<timestamp>.<corpo>"`), os dois opcionais. Variáveis `ALERT_*` em
  `.env.example`. Canal sem configuração fica registrado como
  `not_configured`.
- **Intervalo mínimo entre avisos:** dentro dele o alerta abre do mesmo
  jeito, e o envio externo fica registrado como `suppressed`.
- **Segredos:** o token do bot e o segredo do webhook nunca vão para log,
  erro, resposta de rota, linha de banco ou evento. A URL do Telegram leva
  o token no caminho: nenhum texto de erro pode conter a URL.
- **Conteúdo do aviso:** regra, estado, escopo (nome e id da organização,
  quando houver), valor, limiar, janela, horário e link. Nunca texto de
  cliente.
- **Tempo real:** `alert.opened` e `alert.resolved` saem no canal
  `realtime:staff`, que só o SSE de staff assina.
- **Rotas de staff e registro das mudanças:** regra `backend-routes`.

## 13. Parceiros e acesso embutido

Um parceiro (`partners`) fica acima das organizações: um integrador que
embute telas da Bevox no próprio produto, ou quem opera a plataforma para
si. Uma organização pertence a no máximo um parceiro
(`organizations.partner_id`); organização sem parceiro é da própria
plataforma. O escopo continua sendo a organização (regra
`backend-tenancy`). Tabelas: `partners`, `partner_credentials`,
`partner_origins` e `partner_changes` (`db/schema/partners.ts`);
`partner_people` e `embed_grants` (`db/schema/embed.ts`).

- **Linha de comando** (`pnpm partners`, `scripts/partners.ts`; uso em
  `PARTNERS_USAGE`, `src/modules/partners/cli.ts`): `create`, `rename`,
  `set-limit`, `issue-key`, `revoke-key`, `add-origin`, `remove-origin`,
  `link-org` (com `--external-id`), `unlink-org`, `disable`, `enable`,
  `show`. Todo comando que muda algo aceita `--reason` e grava no
  histórico do parceiro, com a linha de comando como autora. O parceiro é
  indicado pelo id (UUID) ou pelo id público (`ptn_...`). `issue-key` mostra a chave uma vez; com
  `--out <arquivo>` grava a chave num arquivo novo, só do dono (arquivo
  que já existe é recusado), e não a mostra. Nada além disso mostra uma
  chave: `show` lista só o prefixo. Saída: 0 sucesso, 1 falha, 2 erro de
  uso.
- **Caminho de um acesso embutido** (`src/modules/embed/`):
  1. o servidor do parceiro chama `POST /api/v1/partner/embed-grants` com
     a chave, para uma pessoa de uma organização sua; a pessoa ganha um
     vínculo na organização quando ainda não tem, e o vínculo que já tem é
     conferido: desligado é recusado, convidado vira ativo (seção 16); a
     pessoa é criada ou atualizada em `partner_people` e volta um código
     de uso único, de vida curta (`EMBED_CODE_TTL_SECONDS`);
  2. o servidor de embutido da própria plataforma troca o código, uma vez,
     em `POST /api/v1/embed/grants/redeem`, com o segredo de serviço; o
     vínculo da pessoa tem de estar `active` nesse momento;
  3. recebe um token de acesso de vida curta (JWT HS256, audiência
     `bevox-embed`, `EMBED_ACCESS_TTL_SECONDS`) com a pessoa, o parceiro,
     a organização e o acesso efetivo dela: o papel, os módulos e as
     partes escondidas (`hidden`);
  4. o token abre as rotas da organização que usam
     `requireOrganizationActor()`.
- **Modos de entrega** (`delivery` no pedido): `frame` (padrão), tela
  dentro de uma página do parceiro, em que a troca exige a origem dessa
  página, e ela tem de ser uma das que o parceiro registrou
  (`add-origin`); `direct`, sem página hospedeira, em que a troca exige
  que não venha origem. Um código pedido num modo não troca no outro.
- **Ator de organização** (`src/plugins/organization-actor.ts`):
  `requireOrganizationActor()` aceita o login da Bevox (o mesmo miolo de
  `requireClerkAuth()`, `authenticateClerkLogin`) ou o token de acesso
  embutido, e preenche `req.orgActor`. O login só passa com vínculo
  `active` na organização do caminho (seção 16), e a organização do ator é
  essa. `req.user` é esse vínculo (o `id` é o do vínculo, o autor do login
  ali; o papel é o efetivo do vínculo; nome e e-mail são da pessoa), e
  `actor_id` é o mesmo id, nunca nulo. Para a pessoa de um parceiro, o
  guarda confere em toda rota que o vínculo dela está `active` (senão o
  mesmo 403 do guarda de papel), `req.auth` e `req.user` não são
  preenchidos, e `actor_id` é o `partner_people.id`.
- **Toda rota de organização que um login alcança usa este guarda**, e
  depois dele o de escopo e o de papel: nenhuma usa mais
  `requireClerkAuth()` sozinho. Com os três tipos de autor: os dados,
  ajustes e onboarding da organização (seção 14), `GET /api/v1/realtime`
  e as tabelas da FAQ, do time e das cinco áreas. Só para o login
  (`{ loginOnly: true }`, que passa pelo mesmo miolo e preenche
  `req.auth`): as rotas antigas de calendário, a lista de espera, a
  ligação com o Google, os pagamentos, os canais e as aprovações, várias
  das quais leem o id de login de quem chama (`req.auth.clerk_user_id`)
  para registrar quem agiu. Para abrir uma dessas aos outros autores, o
  módulo deixa de ler `req.auth` no handler e no que ele chama e passa a
  usar `req.orgActor` (`actor_id` é o que a auditoria grava).
- **Papel e módulos:** o que a pessoa pode ter está guardado no vínculo
  dela (`partner_people.membership_id`, seção 16): o perfil de acesso e
  os ajustes. O parceiro **pede** um papel (guardado em
  `partner_people.role`, o último pedido) e módulos (guardados no pedido
  de acesso, só os que o catálogo conhece). A troca cruza os dois
  (`effectiveAccess` com o pedido do parceiro): o papel é o menor dos
  dois, os módulos são os que os dois têm, e `hidden` lista as partes
  escondidas desses módulos, por nome (`faq.import`; o nome da parte diz
  o módulo). O token e a resposta da troca (`EmbedAccess`, com
  `person.role` efetivo, `modules` e `hidden`) levam esse acesso efetivo,
  de modo que o parceiro só consegue pedir menos do que está guardado.
  As rotas com `requireOrganizationRole()` (hoje, as da FAQ, as do time,
  seções 15 e 16, e as das cinco áreas do negócio, cada uma com o módulo
  dela: `services`, `professionals`, `customers`, `agenda` e `autonomy`)
  cruzam de novo a cada pedido, numa leitura do banco: módulo que a
  pessoa não tem mais é 403 com `details.module`, mesmo que o token o
  traga. Por isso **baixar** o acesso de alguém vale no pedido seguinte,
  e **subir** vale na próxima entrada embutida (um token novo). Token
  assinado antes de `hidden` existir continua lido, sem ele. O login da
  Bevox passa pelo mesmo guarda nessas rotas, julgado pelo acesso do
  vínculo dele, sem pedido nenhum a cruzar (seção 16), e na lista antiga
  `GET …/users`, que só ele alcança. **Nenhuma rota que um login alcança
  numa organização fica sem papel**: as que não são de nenhum módulo do
  catálogo declaram `module: null` e o menor papel (os dados da
  organização e o tempo real, todo membro; ajustes, onboarding,
  pagamentos e canais, `admin`), a lista de espera
  pede `operator` e a ligação com o Google `admin`, as duas no módulo
  `agenda`, e as rotas antigas de aprovação (`…/executions`) pedem
  `operator` no módulo `approvals` (seção 17).
  `test/unit/server-route-table.test.ts` percorre a tabela
  inteira do servidor e falha quando uma rota nova esquece o papel
  (regra `backend-routes`, "Guarda de papel"). O backend não
  esconde parte nenhuma: só a entrega em `hidden`.
- **Segredos:** a chave do parceiro, o código, o token de acesso e os dois
  segredos do embutido nunca vão para log, mensagem de erro, linha de
  banco (só o SHA-256 da chave e do código) nem resposta, fora a única que
  entrega cada um. Toda recusa da chave é o mesmo 401, e toda recusa de
  uma troca é o mesmo `EMBED_GRANT_INVALID`, de propósito: não acrescentar
  detalhe a elas.
- **Ligado só com os dois segredos** (`EMBED_JWT_SECRET` e
  `EMBED_SERVICE_SECRET`, os dois ou nenhum; `embedEnabled()` em
  `src/config/env.ts`). Sem eles, as três rotas respondem 501 e o guarda
  aceita só o login. Não são obrigatórios em produção. Variáveis em
  `.env.example`.
- **Limites conhecidos:** token emitido não tem revogação imediata (vale
  até vencer), e o tempo real aberto com ele não é cortado quando vence;
  `embed_grants` cresce sem limpeza; `partner_people` guarda nome e e-mail
  sem política de retenção.
- **Rotas, ordem dos guardas e recusas:** regra `backend-routes`.

## 14. Organizações: criação, estado e a chave do parceiro

Uma organização nasce por quatro portas, todas sobre o mesmo serviço
(`src/modules/organizations/lifecycle.ts`): as rotas de staff, as rotas do
parceiro, a linha de comando (`pnpm organizations`) e o próprio login, em
`POST /api/v1/me/organizations` (ver "A criação pelo login" abaixo).
Nenhuma regra mora na porta.

- **Criar** exige nome, nicho, fuso, moeda e idioma, conferidos contra o
  `Intl` do Node (`src/shared/locale-data.ts`). Não há padrão escondido. A
  porta do login é a única que não pede o nicho: grava o valor reservado.
  Com parceiro e `external_id` (o identificador da organização no sistema
  do parceiro, único por parceiro), o pedido repetido devolve a mesma
  organização, sem mudar nada. A criação com a chave respeita o teto do
  parceiro (`partners.max_organizations`, 409
  `PARTNER_ORGANIZATION_LIMIT`); staff e linha de comando não.
- **O dono convidado na criação** (opcional, nas portas de staff, do
  parceiro e da linha de comando): `owner` (`name`,
  `email`, corpo estrito) nas rotas de staff e do parceiro,
  `--owner-name` e `--owner-email` (os dois ou nenhum) em
  `pnpm organizations create`. A pessoa é convidada com o perfil da
  plataforma `owner` (seção 16): a pessoa, o vínculo `invited` e a linha
  do convite na mesma transação da criação, o Clerk chamado depois do
  commit. O pedido repetido (o mesmo `external_id`) não convida ninguém.
  A resposta não muda e não leva o dono; o estado do convite se vê em
  `pnpm team show`.
- **A criação pelo login** (`createOrganizationForLogin`), numa transação,
  sem parceiro, sem convite e sem chamada ao Clerk:
  - a linha da pessoa é travada primeiro (`lockLoginPerson`): dois envios
    da mesma pessoa correm um depois do outro;
  - **o portão do cadastro** (`SignupGate`, `signup-gate.ts`) é perguntado
    antes de qualquer escrita. Hoje é `openSignupGate`, que deixa todos
    passarem; um portão que recusa responde 403 `FORBIDDEN` com
    `details.reason` `signup_not_released`. É uma dependência da função, para
    o teste trocar: nenhuma rota o escolhe nem o pula;
  - **uma organização por cadastro** (`mayLoginCreateOrganization`,
    `policy.ts`): só cria quem não é, nem nunca foi, membro ativo de uma
    organização não apagada; senão, 409 `CONFLICT` com `details.reason`
    `already_has_organization`. Conta o vínculo `active` e o `disabled` que
    já foi ativo. **O convite que a pessoa não aceitou nunca conta**, aberto
    ou não: qualquer um que saiba um e-mail pode convidá-lo, e isso não
    decide o que a pessoa pode fazer; o convite continua aberto depois da
    criação. Se um `disabled` já foi ativo se lê do que o convite deixou
    (`ever_active`, em `listLoginMemberships`): nenhuma linha de convite
    (nunca foi convite), uma linha `accepted`, ou o evento
    `team.invitation_accepted` do vínculo. `can_create_organization` de
    `GET /api/v1/me` usa a mesma função (e não pergunta ao portão);
  - **o nicho reservado** (`NICHE_TO_BE_DEFINED`, `to_be_defined`): o nicho
    é texto livre e obrigatório, e o login não é perguntado. Quem lê o nicho
    para decidir algo o trata como nenhum (os conjuntos iniciais da FAQ não
    sugerem nada), e ele nunca vai para um pedido a um modelo. As leituras
    da organização (a dela, a de staff, a do parceiro e
    `pnpm organizations show`) o devolvem como está: a tela mostra palavras
    próprias para ele. Editar a organização o troca;
  - **o dono já nasce ativo:** o vínculo da pessoa é `active`, com o perfil
    da plataforma `owner`, na mesma transação. O id do vínculo é gerado antes
    e é o autor (`user`) dos dois eventos: `organization.created` e
    `team.member_registered_by_signup` (seção 16).
- **Estado** (`active`, `suspended`, `disabled`; `deleted` não é alvo nem
  origem). A leitura que decide é `getOrganizationStatus`, sem cache; a
  leitura da organização (`getOrganization`) fica 60 segundos no Redis e
  não serve para isso.

  | Ponto | `suspended` | `disabled` |
  |---|---|---|
  | chegada (`channels/metaapi/routes.ts`) | segue | 200 ao gateway, nada gravado nem enfileirado |
  | corte (`orchestration/cutoff.ts`) | não despacha; conversa para a fila; janela `skipped_organization` | idem |
  | volta do harness (`executions/complete-service.ts`) | resposta autônoma não sai; conversa para a fila | idem |
  | envio (`deliverToChannel`) | como sempre | não envia (`skipped_organization_disabled`) |
  | rotas por organização (`requireOrganizationScope()`) | abertas | 403 `ORGANIZATION_DISABLED` |
  | acesso embutido (pedido e troca) | aceito | recusado, com as respostas de sempre |
  | ações de staff que fazem a IA rodar | 409 `ORGANIZATION_NOT_ACTIVE` | idem |

- **Quem muda o estado** (`mayChangeStatus`, em `policy.ts`): admin e
  linha de comando, tudo; suporte suspende e reativa a partir de
  suspensa; o parceiro suspende e reativa as dele, só o que ele mesmo
  suspendeu (`status_changed_by`). Toda mudança pede motivo. O que o autor
  não pode é 403 `ORGANIZATION_STATUS_FORBIDDEN`.
- **A organização que fica sem dono** (`disableOrganizationLeftWithoutOwner`,
  `lifecycle.ts`): quando a conta do único dono ativo é apagada (seção 16,
  "Apagar a conta"), a organização passa a `disabled` na mesma transação,
  com o evento `organization.disabled`, o motivo fixo
  `owner_account_deleted` e o id do vínculo que saiu. Não é uma mudança de
  estado pedida por um autor: tem função própria, `mayChangeStatus` não é
  perguntado e continua sem dar nada ao autor `user`. Só vale para
  organização da própria plataforma (`partner_id` nulo) que está `active`
  ou `suspended` (`disabledWhenLastOwnerLeaves`, repetido no próprio
  `UPDATE`): a de um parceiro pode existir sem dono e nunca é desligada por
  isso. `status_changed_by` guarda `user` (a própria pessoa pediu) ou
  `system` (o evento do provedor de identidade ou a linha de comando); com
  `staff` e `partner`, são os quatro valores que a coluna aceita
  (`ORGANIZATION_STATUS_CHANGED_BY`), e as leituras de staff e do parceiro
  respondem os quatro.
- **Trazer essa organização de volta** é de `bevox_admin` (ou da linha de
  comando), em dois passos, sem rota própria: reativar
  (`POST /api/v1/staff/organizations/:organization_id/reactivate`, com
  motivo; `bevox_support` recebe 403 `ORGANIZATION_STATUS_FORBIDDEN`) e,
  em seguida, dar um dono pelo time de staff: tornar dona uma pessoa ativa
  da organização (`PATCH …/staff/organizations/:organization_id/team/members/:membership_id`
  com `profile: "owner"`) ou convidar uma pessoa nova como dona
  (`POST …/team/members`). As outras pessoas continuam com o vínculo ativo
  enquanto a organização está desligada, então há quem promover. Entre um
  passo e o outro a organização fica ativa sem dono. A conta apagada nunca
  volta: quem volta é a organização.
- **O parceiro como autor:** `requireOrganizationActor()` tem três tipos:
  o login, a pessoa embutida e a chave do parceiro (`kind: "partner"`,
  sem papel de organização). A chave é reconhecida pelo prefixo do valor;
  a organização do caminho tem de ser do parceiro, senão 404, a mesma
  resposta para alheia e inexistente. Com a chave: ler e editar dados e
  ajustes, ler e avançar o onboarding; e as rotas da FAQ, do time e das
  cinco áreas do negócio (regra `backend-routes`, "Guarda de papel"). Das
  rotas desta seção, a pessoa embutida continua só com a leitura dos
  dados. A resposta dessas rotas não leva `partner_id`,
  `external_id` nem os campos de quem mudou o estado.
- **Registro:** toda escrita numa organização vai para `audit_events`
  (`src/modules/organizations/audit.ts`): parceiro como `actor_type`
  `partner`, com o prefixo da chave; staff no formato `staff.<ação>`, com
  o id do staff no registro; linha de comando como `system`. Toda mudança
  num parceiro vai para `partner_changes` (`src/modules/partners/changes.ts`),
  na mesma transação. Nunca uma chave: só o prefixo.
- **Idempotência:** o registro de um `Idempotency-Key` é guardado sob um
  resumo da organização, do método e do caminho; nas rotas do login, que não
  têm organização, sob a pessoa, o método e o caminho. A pessoa de conta
  apagada é a mesma pessoa aqui: a repetição do pedido que a apagou ainda
  acha o registro. A mesma chave em
  outro pedido, ou de outra pessoa, não repete a resposta do primeiro.
  Pedido sem organização e sem pessoa é erro de servidor, nunca um registro
  comum a todos. O registro só é gravado quando a resposta fica pronta:
  dois envios ao mesmo tempo com a mesma chave rodam os dois. A falha ao
  gravá-lo é uma linha de log só com a classe do erro e a chave: o erro do
  cliente Redis leva a resposta inteira.
- **Rotas e recusas:** regra `backend-routes`.

## 15. FAQ

A FAQ é o conteúdo de perguntas e respostas de uma organização
(`src/modules/faq/`). O backend é o dono do conteúdo; o harness guarda só
uma cópia de busca dos itens publicados, mantida em dia por duas filas
(ver "Cópia de busca" abaixo). Tabelas: `faq_items`, `faq_item_versions`,
`faq_unanswered`, `faq_ai_requests`, as quatro da avaliação
(`faq_evaluation_questions`, `faq_evaluation_runs`,
`faq_evaluation_results`, `faq_evaluation_state`), as três do auditor
(`faq_audit_runs`, `faq_audit_findings`, `faq_audit_messages`) e as três
dos conjuntos iniciais, que são da plataforma e não de uma organização
(`faq_starter_sets`, `faq_starter_set_items`,
`faq_starter_set_changes`), todas em `db/schema/faq.ts` (migrations
`0029_faq_core.sql`, `0030_faq_item_revision.sql`,
`0031_faq_index_and_unanswered.sql`, `0032_faq_ai_requests.sql`,
`0033_faq_evaluation.sql`, `0034_faq_auditor.sql` e
`0035_faq_starter_sets.sql`).

- **Item e versões:** o item guarda a origem (`form`, `import`, `usage`,
  `preset`), a autoria, o arquivamento e a revisão. O texto fica nas
  versões: pergunta, resposta, categoria, palavras-gatilho e a marca de
  assunto sensível. Estados de uma versão: `draft`, `in_review`,
  `published`, `superseded`, `discarded`. Um item tem no máximo uma versão
  `published` e uma pendente (`draft` ou `in_review`); dois índices únicos
  parciais garantem isso no banco.
- **Estado do item** (`status` nas respostas): `draft`, `in_review`,
  `published` (com `has_pending_change` quando há alteração pendente) e
  `archived`. As regras são funções puras em `policy.ts` (`itemStatus`,
  `planAction`); o serviço as aplica numa transação que trava o item.
- **Editar um item publicado** cria a versão pendente. A publicada vale
  até a pendente ser publicada. Arquivar encerra a publicada
  (`superseded`) e descarta a pendente; desarquivar devolve um rascunho
  com o último texto publicado.
- **Revisão:** `faq_items.revision` sobe um a cada escrita. Toda escrita
  num item existente leva `base_revision`; se não for a atual, 409
  `FAQ_VERSION_CONFLICT` com `current_revision`. É o que impede uma pessoa
  de sobrescrever a outra, inclusive no rascunho, que é salvo no lugar.
- **Papéis** (`FAQ_MINIMUM`, em `policy.ts`): ler, criar, salvar, mandar
  para revisão, devolver para rascunho, descartar a alteração e importar
  pedem `operator`; publicar, arquivar e desarquivar pedem `admin`, e
  também gerir a avaliação (`manage_evaluation`: acrescentar e mudar
  pergunta de teste, pedir a geração e pedir uma rodada), o auditor
  (`manage_audit`: pedir um relatório, ignorar, aplicar e mesclar um
  achado, e a conversa, inclusive lê-la) e os conjuntos iniciais
  (`manage_starter`: ver os conjuntos ativos e aplicar um). A leitura
  "FAQ pronta" pede `operator`, como toda leitura. O serviço confere de
  novo o que a rota já conferiu. O papel de quem chama vem do guarda de
  papel, que lê o vínculo a cada pedido: para o login, o estado `active`,
  o papel efetivo guardado e o módulo `faq` no acesso efetivo do vínculo;
  para a pessoa de um parceiro, o acesso guardado no vínculo dela cruzado
  com o que o token pede, com o módulo `faq` entre os módulos (seções 13
  e 16).
- **Rotas:** declaradas uma vez em `route-table.ts` (`FAQ_ROUTES`) e
  montadas duas vezes, por `routes.ts` (organização) e `staff.routes.ts`
  (staff). Rota nova entra na tabela, nunca num montador só. Detalhe na
  regra `backend-routes`.
- **Importação** (`import.ts`, `csv.ts`): CSV ou JSON, até
  `FAQ_IMPORT_MAX_ITEMS` linhas, com corpo de até 4 MiB só nessa rota.
  Cada linha é julgada sozinha com as regras da criação. Pergunta
  repetida (a mesma `question_key` de um item não arquivado ou de uma
  linha anterior) é pulada. O leitor de CSV é do próprio módulo.
- **Lote** (`bulk.ts`): `submit`, `publish` ou `archive` em até 500
  itens, cada um na própria transação. A resposta traz o resultado de
  cada item. O `publish` em lote aceita `confirm_evaluation`, que vale
  para todos os itens do pedido (ver "Avaliação" abaixo).
- **Teto:** `FAQ_MAX_ITEMS_PER_ORGANIZATION` itens não arquivados (409
  `FAQ_ITEM_LIMIT`), conferido sob uma trava por organização.
- **Auditoria:** toda escrita grava um evento por `writeAuditEvent`
  (`src/shared/audit-trail.ts`), com `entity_type` `faq_item`. A
  importação grava um evento só, `faq.items_imported`, com `entity_type`
  `faq_import`. Autores: usuário; parceiro, com o prefixo da chave; pessoa
  de parceiro, gravada como `partner` com `partner_person_id`; staff, com
  `staff.` na frente da ação, o id do staff e o motivo; sistema.
- **Contrato:** componentes `Faq*` no OpenAPI. O teste
  `test/unit/openapi-faq-contract.test.ts` lê `FAQ_ROUTES` e falha quando
  uma rota não está declarada nos dois prefixos ou quando um formato
  diverge do contrato.

### Cópia de busca (filas de conhecimento, contrato do harness 1.3.0)

O que é publicado precisa chegar à busca que a IA usa, e sair dela quando
é arquivado. Código em `src/modules/faq/index-sync.ts` e
`index-worker.ts`; mensagens em
`src/integration/knowledge-messages.schema.ts`.

- **Duas filas BullMQ**, no Redis da fila de execução. O backend põe
  `KnowledgeRequest` (`index.upsert`, `index.delete`, `index.reconcile`)
  em `bevox.knowledge.requests`; o harness responde com `KnowledgeResult`
  em `bevox.knowledge.results`. Os nomes vêm de
  `KNOWLEDGE_REQUESTS_QUEUE_NAME` e `KNOWLEDGE_RESULTS_QUEUE_NAME`.
- **O item é a própria caixa de saída.** Na transação de publicar,
  arquivar, desarquivar ou descartar a alteração que arquiva,
  `markIndexPending` grava `index_state = 'pending'`, um id de pedido novo
  e a hora. Depois do commit, `enqueueIndexRequest` põe o pedido na fila,
  esperando no máximo 2 s: a rota responde mesmo com o Redis fora. O que
  não entrou na fila é reenviado pela varredura.
- **O que mandar se deduz do item** (`desiredIndexOp`): com versão
  publicada e não arquivado, gravar; arquivado ou sem publicada, apagar
  (quando a cópia pode ter algo); senão, nada.
- **Cada pedido leva a `revision` do item.** O harness nunca anda para
  trás: pedido com revisão menor que a da cópia não muda nada e responde
  `done` com `applied: false`.
- **A marcação de sincronização nunca mexe em `revision` nem em
  `updated_at`:** não é escrita de conteúdo, e subir a revisão viraria
  409 para quem está editando.
- **Só vale a resposta do pedido atual** (`applyIndexResult`): a resposta
  cujo `request_id` não é o `index_request_id` do item é ignorada.
  Estados: `not_indexed`, `pending`, `indexed`, `failed`. Códigos de
  `index_error`: `invalid_payload`, `embedding_failed`, `store_failed`,
  `internal` (do harness), `timeout` (sem resposta no prazo) e
  `superseded` (a cópia tinha revisão mais nova). `failed` com `timeout`
  quer dizer "sem resposta", não "fora da cópia".
- **Varredura** (`runFaqSweep`, a cada minuto, no processo de workers):
  pedido pendente há mais de `FAQ_INDEX_RETRY_SECONDS` (120) é reenviado
  com id novo, até `FAQ_INDEX_MAX_ATTEMPTS` (5); depois disso o item vira
  `failed` com `timeout`. A mesma varredura apaga o texto das buscas sem
  resposta vencidas.
- **`resync`** (item, mínimo `admin`): manda de novo o que o item deveria
  ter na cópia, sem mexer em conteúdo nem em revisão. **`resync-all`**
  (só staff): manda um `index.reconcile` com a lista do que deve ficar e
  o pedido de cada item; quando o harness confirma o `reconcile`, os
  itens são mandados de novo (o contrato só garante o que é enviado
  depois da confirmação).
- **`FAQ_INDEX_ENABLED=false`** desliga tudo isso: publicar não marca nem
  enfileira, e `resync` responde 409. Arquivar com a chave desligada
  deixa o documento na cópia; ao religar, rodar `resync-all` por
  organização.
- **Auditoria pelo autor sistema:** `faq.item_indexed`,
  `faq.item_unindexed`, `faq.item_index_failed` (`entity_type`
  `faq_item`); `faq.index_reconciled`, `faq.index_reconcile_failed`
  (`entity_type` `faq_index`, id da organização). Pedidos de pessoa:
  `faq.item_resync_requested` e `faq.resync_all_requested`.
- **Nada de conteúdo em log ou auditoria:** pergunta, resposta,
  palavras-gatilho e categoria nunca entram em linha de log nem em evento
  de sincronização. Só ids, versão, contagens e código.

### Buscas sem resposta (`faq_unanswered`)

O harness manda no `/complete` as buscas na base que não acharam nada
(`knowledge_gaps`, até 5). `parseKnowledgeGaps` lê a lista sem nunca
recusar o callback e `recordUnanswered` (`unanswered.ts`) grava uma linha
por busca, com a conversa da execução. É melhor esforço: nunca muda a
resposta do callback.

- O texto é fala de cliente. Fica só em `faq_unanswered.query_text`:
  nunca em `result_payload`, em auditoria ou em log (falha de gravação
  loga só ids, contagem, classe do erro e SQLSTATE).
- Depois de `FAQ_UNANSWERED_TEXT_HOURS` (24) a varredura apaga o texto e
  marca a linha como `expired`, num `UPDATE` só. A linha some junto com a
  execução (chave estrangeira com cascata).
- Cada linha que espera é mandada para a triagem (ver "Pedidos de IA"
  abaixo), que a transforma em candidata, soma numa que já existe ou a
  descarta. Em qualquer saída o texto é apagado no mesmo `UPDATE` que
  tira a linha de `waiting` (estados: `waiting`, `matched`, `created`,
  `discarded`, `expired`); uma conferência no banco garante que só a
  linha que espera tem texto. O resumo conta as que esperam
  (`unanswered_waiting`).
- `handoff_reason: "sensitive_topic"` no `/complete` é o harness dizendo
  que uma busca achou um item marcado como sensível: resposta vazia e
  conversa para a fila humana, como qualquer `request-human`.

### Pedidos de IA (sugerir, validar e a triagem; contrato do harness 1.4.0)

Gerar perguntas de teste e avaliar também são pedidos de IA (tipos
`generate_questions` e `evaluation`, contrato 1.5.0). O que vale para
todo pedido está aqui; o que é só deles está em "Avaliação", mais abaixo.
O relatório do auditor e cada mensagem da conversa também (tipos `audit`
e `audit_chat`, contrato 1.6.0); o que é só deles está em "Auditor".

Todo uso de modelo pela FAQ é um **pedido de IA**: uma linha em
`faq_ai_requests` e um job na fila de pedidos do harness, pelas mesmas
duas filas da cópia de busca. Quem chama o modelo é o harness; o backend
não tem chave de modelo. Código em `src/modules/faq/ai-requests.ts`,
`triage.ts` e `request-queue.ts`.

- **Três tipos:** `suggest_answer` (uma resposta para uma pergunta, com os
  itens publicados parecidos, os serviços ativos da organização e o texto
  do agente dela), `validate` (a versão em edição contra os publicados
  parecidos) e `triage` (uma busca sem resposta contra as candidatas). Na
  fila os nomes são `ai.suggest_answer`, `ai.validate` e `ai.triage`.
- **Estados:** `queued`, `done`, `failed`. Não há "rodando": o harness não
  avisa quando começa. O `id` da linha é o `request_id` do job.
- **Criar** (sugerir e validar): com `FAQ_AI_ENABLED=false`, 503
  `FAQ_AI_DISABLED`. Depois, numa transação sob a trava da FAQ da
  organização: o limite do tipo, contado nas linhas da janela
  (`FAQ_AI_SUGGEST_PER_MINUTE`, `FAQ_AI_VALIDATE_PER_MINUTE`; no limite, 429
  com `Retry-After` e `details.retry_after_seconds`, sem gravar linha), o
  item, e a linha `queued` com quem pediu e o prazo. O job entra na fila
  depois do commit, com a espera curta de `enqueueKnowledgeRequest`; se
  não entra, a linha vira `failed` com `not_queued` e a rota responde 502
  `UPSTREAM_UNAVAILABLE`.
- **O texto de um pedido não é guardado** em `faq_ai_requests`, nem vai
  para log, auditoria ou erro. A linha guarda ids, estado, o resultado, o
  código do erro e o consumo (`usage`: tokens, modelo, custo estimado).
- **Resultado** (`applyAiResult`, chamado por `applyIndexResult` para os
  tipos `ai.*`): casado por id do pedido, organização e tipo, e só fecha
  uma linha `queued`, num `UPDATE` só. Resultado desconhecido, repetido ou
  atrasado conclui o job sem efeito. Chave que esta versão não conhece é
  ignorada (o contrato declara os resultados abertos); um `done` fora do
  contrato fecha o pedido como `failed` com `internal`.
- **Prazo:** a varredura fecha como `failed` com `timeout` todo pedido
  `queued` além de `deadline_at` (`FAQ_AI_REQUEST_TIMEOUT_SECONDS`, 120;
  na triagem `FAQ_AI_TRIAGE_TIMEOUT_SECONDS`, 600).
- **Validação na versão:** o resultado `done` de um `validate` é gravado
  na versão (`validation_state`, `validation_json`, `validated_at`) só se
  ela não mudou desde o pedido (comparado no SQL). Salvar o texto apaga a
  validação. Não mexe em `revision` nem em `updated_at` do item.
- **Staff:** `bevox_admin` e `bevox_support` pedem; os três papéis leem o
  pedido. Sugerir e validar **não levam `reason`**: não mudam conteúdo da
  organização, e a linha registra a conta de staff que pediu
  (`staffReason: false` na tabela de rotas).
- **Sem auditoria** para pedir e para o resultado: a linha é o registro.

**A triagem** (`triage.ts`):

- **Uma por organização de cada vez**, para duas buscas iguais não virarem
  duas candidatas. Começar roda numa transação sob a trava da FAQ: nada
  acontece com a IA desligada, com uma triagem `queued` da organização ou
  no limite do dia (`FAQ_AI_TRIAGE_PER_DAY`, 300). A varredura começa
  (último passo) e o resultado de uma dispara a próxima.
- **Candidatas:** itens de origem `usage` nunca publicados, em rascunho, em
  revisão ou arquivados (a que alguém descartou), até 200, as mais
  perguntadas primeiro.
- **Saídas:** casa com uma candidata (`asked_count` +1 e `last_asked_at`;
  a arquivada continua arquivada); pergunta nova (item `usage` criado pelo
  sistema, já em revisão, sem resposta, com o evento `faq.item_created` do
  autor sistema); nova igual a uma candidata (casa com ela); nova igual a
  um item de outra origem (`already_exists`); teto de itens
  (`item_limit`); descarte com o motivo do harness (`not_a_question`,
  `personal_data`, `unclear`).
- **Contar não é escrever conteúdo:** não mexe em `revision` nem em
  `updated_at`.
- **Não terminou `done`:** a linha continua esperando, com a tentativa já
  contada; em `FAQ_AI_TRIAGE_MAX_ATTEMPTS` (2) ela espera o vencimento de
  24 horas.
- **O job de `ai.triage` leva fala de cliente:** é apagado do Redis ao
  terminar e fica no máximo 1 hora na falha.
- Os pedidos de triagem não aparecem na API: a leitura de um pedido
  responde 404 para eles.

### Avaliação (perguntas de teste, rodadas e confiança; contrato do harness 1.5.0)

A avaliação mede o quanto a IA responde bem a partir do que a organização
publicou. Cada organização guarda **perguntas de teste**; uma **rodada**
pede ao harness que responda cada pergunta em uso pela cópia de busca,
como o agente da organização responderia, e que julgue a resposta. Código
em `src/modules/faq/`: `evaluation-policy.ts` (as regras, sem banco),
`evaluation-questions.ts` (o conjunto e o gerador), `evaluation-runs.ts`
(as rodadas), `evaluation-review.ts` (a alteração mandada para revisão e a
confirmação ao publicar) e `evaluation.repository.ts`. Abrir e fechar o
pedido continua em `ai-requests.ts`, onde todo pedido de IA é aberto.

- **Fila própria:** `ai.generate_questions` e `ai.evaluate` levam minutos
  e viajam em `bevox.knowledge.batch` (`KNOWLEDGE_BATCH_QUEUE_NAME`), para
  não segurar a publicação de itens nem a triagem. O resultado volta pela
  fila de resultados de sempre.
- **Pergunta de teste** (`faq_evaluation_questions`): o texto (1 a 500
  caracteres, único por organização depois de normalizado; repetido é 409
  `FAQ_EVALUATION_QUESTION_EXISTS`, com `details.question_id`), o que se
  espera (`item`: a resposta de um item; `text`: um texto dado; `handoff`:
  passar para uma pessoa), a origem (`manual`, `generated`, `usage`), se
  está em uso e o último resultado. Teto de
  `FAQ_EVALUATION_MAX_QUESTIONS` em uso (409
  `FAQ_EVALUATION_QUESTION_LIMIT`); `FAQ_EVALUATION_MIN_QUESTIONS` é o
  mínimo de um conjunto completo, e só serve para o resumo, o gerador e
  a leitura "FAQ pronta".
- **Mudar o texto, o que se espera, o item ou o texto esperado** apaga o
  último resultado da pergunta e a tira das rodadas ainda na fila: o que
  a rodada medir da pergunta antiga não vira resultado da nova. Ligar e
  desligar não apaga.
- **O que se espera é calculado na hora** (`questionExpects`), não
  regravado quando o item muda: pergunta de um item arquivado, sem versão
  publicada ou sensível espera `handoff` enquanto o item estiver assim
  (`expects_now` na resposta).
- **Item de origem `usage` publicado pela primeira vez:** a pergunta dele
  entra no conjunto, na transação da publicação. Por isso toda publicação
  pega a trava da FAQ da organização antes da trava do item.
- **Gerador** (`generate_questions`): `planGeneration` decide quanto
  pedir (até 8 formas de perguntar por item, até 100 itens por pedido,
  primeiro os que têm menos perguntas, e de 10 a 30 perguntas de fora da
  base). Uma geração por organização de cada vez (409 `FAQ_INVALID_STATE`
  com `reason` `generation_running`, ou `nothing_to_generate`); limite
  `FAQ_AI_GENERATE_PER_DAY`; prazo `FAQ_AI_GENERATE_TIMEOUT_SECONDS`. No
  resultado, cada pergunta entra pelo autor sistema, menos a de texto
  repetido, a de item que deixou de ser da organização e as que passam do
  teto. O pedido guarda só contagens (`written`, `inserted`, `skipped`,
  `dropped`). Com pelo menos uma inserida, o sistema começa uma rodada
  completa (`startGeneratorRound`), que não conta no limite de rodadas.
- **Rodada:** um pedido de IA do tipo `evaluation`, uma linha em
  `faq_evaluation_runs` com o mesmo id e uma linha por pergunta em
  `faq_evaluation_results`, gravada ao pedir com o que se espera e o
  resultado anterior. Modos `full` (sobre o publicado) e `review` (com
  alterações por cima). Gatilhos `requested`, `generator` e `submit`.
  Toda rodada é aberta por `openEvaluationRound`. Uma rodada completa por
  organização de cada vez (409, `reason` `evaluation_running`); rodadas de
  revisão não seguram nem são seguradas. Limites por dia:
  `FAQ_AI_EVALUATION_FULL_PER_DAY` (as que uma pessoa pede) e
  `FAQ_AI_EVALUATION_REVIEW_PER_DAY`. Prazo
  `FAQ_AI_EVALUATION_TIMEOUT_SECONDS`. A rodada não aparece em
  `/ai/requests/:request_id` (404): lê-se pelas rotas das rodadas.
- **Resultado de uma rodada:** conferido antes de fechar o pedido
  (`checkEvaluationResult`: uma entrada por pergunta, nenhuma repetida, e
  a completa avalia todas). Fora disso o pedido fecha `failed` com
  `internal` e nada mais é gravado. Numa rodada completa as perguntas
  ganham o último resultado, sem mexer no `updated_at` delas, e o estado
  da organização registra de qual conteúdo os resultados são. A rodada de
  revisão grava só as próprias linhas e os totais.
- **Versão do conteúdo** (`faq_evaluation_state.content_version`): sobe
  a cada mudança do que está publicado (publicar; arquivar quando havia
  versão publicada). `results_current` diz se os últimos resultados são do
  conteúdo de agora; falso é o estado normal depois de publicar em lote ou
  de publicar o que não foi avaliado sozinho, até a próxima rodada
  completa.
- **Confiança do item:** acertos sobre as perguntas em uso ligadas a ele
  que têm resultado, só para item publicado; nula sem medida. A lista
  filtra por `confidence_below`, que não traz os sem medida.
- **Rodada de revisão:** começa depois do commit de `submit`, fora da
  transação do item, e nunca falha o envio (o que der errado é uma linha
  de log). No lote, uma rodada a cada 50 alterações enviadas. A alteração
  vai em `changes` e o harness a põe por cima do publicado só em memória.
  A versão guarda a rodada (`evaluation_run_id`) ou por que não houve
  (`evaluation_skip`: `ai_disabled`, `limit`). Sem pergunta em uso, ou com
  perfis de agente inválidos, nada é gravado. Devolver para rascunho
  limpa os dois campos. Gravar isso não é escrita de conteúdo: não mexe
  em `revision` nem em `updated_at`.
- **Confirmação ao publicar** (`confirmPublication`): na transação da
  publicação, depois das recusas do próprio item e antes de qualquer
  escrita. Com `FAQ_AI_ENABLED=false` ou sem pergunta em uso, nada é
  pedido. Senão, a rodada da versão decide: ainda na fila (`running`),
  falhou (`failed`), alguma pergunta piorou (`worse`) ou não há rodada
  (`missing`, o caso de publicar direto do rascunho) respondem 409
  `FAQ_EVALUATION_CONFIRMATION_REQUIRED`, a menos que o pedido traga
  `confirm_evaluation: true`. Rodada feita e sem piora publica sem
  perguntar. Os `details` da recusa levam `state`, `run_id`,
  `worsened_count` e `question_ids` (até 50): só ids e contagens, porque
  erro vai para o log. Confirmada, o evento de auditoria da publicação
  ganha `evaluation`, com as perguntas que pioraram (id e texto).
- **Promoção** (`promoteRound`): publicada uma versão cuja rodada
  terminou, era só dela e foi pedida no conteúdo que a publicação
  encontrou (nada mais mudou no meio), os resultados da rodada viram os
  últimos das perguntas, menos os das perguntas mudadas depois que a
  rodada terminou; se os resultados estavam em dia, continuam em dia.
  Rodada de lote nunca promove.
- **Staff:** acrescentar e mudar pergunta e pedir a geração levam
  `reason` (escrevem conteúdo da organização). Pedir uma rodada não leva.
- **Auditoria:** `faq.evaluation_question_created` e
  `faq.evaluation_question_updated` (`entity_type`
  `faq_evaluation_question`); `faq.evaluation_generation_requested` e
  `faq.evaluation_questions_generated`, esta do autor sistema e só com
  contagens (`entity_type` `faq_evaluation`, id da organização). Rodada
  não gera evento: a linha é o registro.
- **Texto:** perguntas, respostas da IA, textos esperados e frases do
  juiz são conteúdo da organização. Ficam nas tabelas da avaliação e na
  auditoria das perguntas; nunca em log, em erro nem na linha do pedido,
  que guarda ids, contagens e códigos.
- **Ordem de implantação:** o harness com o contrato 1.5.0 sobe antes.
  Com um harness anterior, gerações e rodadas ficam na fila longa sem
  quem atenda e vencem no prazo.

### Auditor (relatório, achados, ações e conversa; contrato do harness 1.6.0)

O auditor procura problemas **entre** os itens de uma organização: dois
ou mais itens que se contradizem, que se sobrepõem ou que ficam ambíguos
juntos. Quem compara é o harness; o backend pede, guarda o que voltou e
deixa uma pessoa agir. Código em `src/modules/faq/`: `audit-policy.ts`
(as regras, sem banco), `audit-runs.ts` (o relatório, os achados,
ignorar e o que os desatualiza), `audit-actions.ts` (aplicar e mesclar),
`audit-chat.ts` (a conversa) e `audit.repository.ts`. Abrir e fechar o
pedido continua em `ai-requests.ts`.

- **Qual texto de um item é auditado** (`auditedVersion`): a versão
  publicada de um item não arquivado; para um item sem versão publicada,
  a versão em revisão; nenhum outro. A alteração pendente de um item
  publicado nunca é auditada: o que a IA responde é o publicado.
- **Relatório:** um pedido de IA do tipo `audit` e uma linha em
  `faq_audit_runs` com o mesmo id. Viaja na fila longa. A carga leva os
  publicados só por id e versão (o harness lê o texto da cópia de busca)
  e os itens em revisão com o texto, os mandados para revisão por último
  primeiro, até 200. Um relatório por organização de cada vez (409
  `FAQ_INVALID_STATE` com `reason` `audit_running`); limite
  `FAQ_AI_AUDIT_PER_DAY`; prazo `FAQ_AI_AUDIT_TIMEOUT_SECONDS`. Com menos
  de dois itens, `nothing_to_compare`; com mais publicados do que o
  contrato leva num pedido (2000), `too_many_items`: não há relatório
  parcial de publicados. O relatório não aparece em
  `/ai/requests/:request_id` (404): lê-se pelas rotas dele.
- **Achado** (`faq_audit_findings`): o tipo (`contradiction`, `overlap`,
  `ambiguity`), a gravidade (`high`, `medium`, `low`), os itens com a
  versão que foi lida, a explicação e, às vezes, a correção: `rewrite`
  (o texto novo de um item) ou `merge` (um texto único para o item que
  fica, e os itens a arquivar). A identidade de um achado é o tipo mais o
  conjunto de pares item e versão; um índice único parcial impede dois
  achados abertos com a mesma identidade.
- **Ao chegar o resultado** (`applyAuditResult`), na transação que fecha
  o pedido, sob a trava da FAQ da organização e com as linhas dos itens
  citados trancadas em ordem de id: achado sobre uma versão que não é
  mais a auditada do item é contado como velho e não é gravado; achado
  igual a um aberto ou ignorado é contado como conhecido (é o que impede
  um relatório novo de trazer de volta o que alguém ignorou); os outros
  são gravados, abertos. Um item que não é da organização fecha o pedido
  como `failed` com `internal`, sem gravar nada.
- **Estados de um achado:** `open`, `ignored`, `applied`, `outdated`. Um
  achado só deixa de estar aberto por ação de uma pessoa ou porque um
  dos textos dele deixou de valer. **Um relatório novo nunca fecha o que
  não achou de novo.**
- **Desatualizar** (`outdateItemFindings`): toda transição de item, na
  própria transação e depois das escritas, marca `outdated` os achados
  abertos que citam uma versão que não é mais a auditada do item
  (publicou outra versão, foi arquivado, a versão em revisão foi
  devolvida ou descartada). Devolver para rascunho desatualiza também os
  ignorados daquela versão: o texto pode mudar com o mesmo id. Publicar
  uma versão em revisão como ela está mantém o id e os achados.
- **Ignorar, aplicar e mesclar** (mínimo `manage_audit`; sem
  `base_revision`: quem garante que o texto não mudou é o achado estar
  aberto). Recusas, 409 `FAQ_INVALID_STATE` com `details.action` e
  `details.reason`: `finding_not_open` (com `state`), `fix_unavailable`
  (sem correção, ou de outro tipo) e `pending_change` (com `item_id`: o
  item tem alteração pendente, que a pessoa resolve primeiro).
  - **Aplicar** (correção `rewrite`) e **mesclar** (correção `merge`)
    criam no item uma versão **já em revisão**, com a pergunta e a
    resposta sugeridas e o resto igual ao publicado, anotada com o achado
    (`audit_finding_id`) e, na mescla, com os itens a arquivar
    (`merge_archive_item_ids`). O achado fica `applied`. A rodada de
    revisão dispara depois do commit, como em qualquer envio. Nada é
    publicado nem arquivado por essas ações.
  - Ordem das travas das duas ações: a FAQ da organização, os itens em
    ordem de id, depois o achado.
- **Publicar uma mescla** arquiva os itens anotados na mesma transação,
  cada um como a ação de arquivar faria (evento próprio, com
  `merged_into_item_id`), pula o que já está arquivado, leva para o item
  que fica as perguntas de teste que esperavam a resposta dos arquivados
  (sem o último resultado) e não promove a rodada da versão. O item e os
  anotados são trancados juntos, em ordem de id, antes de qualquer
  escrita. Devolver para rascunho mantém a anotação; descartar a
  alteração a desfaz e o achado continua `applied`.
- **Conversa** (`faq_audit_messages`): uma por organização. Cada
  mensagem é um pedido de IA do tipo `audit_chat`, na fila de sempre, com
  o histórico das trocas já respondidas (até 10) e os itens indicados que
  estão publicados. Limite `FAQ_AI_AUDIT_CHAT_PER_DAY`; prazo
  `FAQ_AI_REQUEST_TIMEOUT_SECONDS`. Na volta, a resposta vira uma
  mensagem; os itens citados que não são da organização são tirados; a
  proposta, quando vem, vira um achado aberto de origem `chat` (ou aponta
  para um aberto igual), mesmo que exista um ignorado igual. Proposta
  velha ou com item de fora é descartada e a resposta fica. A mensagem
  não aparece em `/ai/requests/:request_id`. Como a rodada, o relatório e
  a mensagem de uma pessoa mostram `deadline_at`, o prazo do pedido (na
  resposta do auditor, nulo).
- **"Validada"** no resumo: a versão publicada foi validada como
  consistente **e** o item não está em nenhum achado aberto de
  contradição. O resumo traz `audit` (achados abertos, contradições
  abertas, o último relatório, o que está a caminho); o item e a linha
  da lista trazem `open_findings`.
- **Staff:** ignorar, aplicar e mesclar levam `reason`; pedir um
  relatório e mandar mensagem não levam. A conversa (as duas rotas) é só
  de `bevox_admin` e `bevox_support`: uma leitura que pede `admin` da
  organização não é aberta ao observador (`staffRolesOf`).
- **Auditoria:** `faq.audit_finding_ignored`,
  `faq.audit_finding_applied` e `faq.audit_finding_merged`
  (`entity_type` `faq_audit_finding`); `faq.audit_findings_reported`, do
  autor sistema e só com contagens (`entity_type` `faq_audit_run`); a
  alteração criada no item grava `faq.item_updated` com o achado de
  origem. Relatório pedido e mensagem não geram evento: a linha é o
  registro.
- **Texto:** a explicação e a correção de um achado, as mensagens e as
  respostas são conteúdo da organização. Ficam nas tabelas do auditor;
  nunca em log, em erro nem na linha do pedido, que guarda ids,
  contagens e códigos.
- **Ordem de implantação:** o harness com o contrato 1.6.0 sobe antes.
  Com um harness anterior, relatórios e mensagens ficam sem quem atenda
  e vencem no prazo.

### Conjuntos iniciais e "FAQ pronta"

Um **conjunto inicial** é uma lista de perguntas e respostas prontas para
um tipo de negócio (o nicho), num idioma, mantida pelo staff da Bevox,
que uma organização copia para a própria FAQ como rascunhos. É da
plataforma, não de uma organização. A leitura **"FAQ pronta"** diz se a
FAQ de uma organização está pronta para a IA responder clientes a partir
dela, em seis critérios. Código em `src/modules/faq/`:
`starter-sets-policy.ts` (as regras de um conjunto, sem banco),
`starter-sets.ts` (o que o staff faz com os conjuntos),
`starter-sets.staff.routes.ts` e `starter-sets.schemas.ts` (as rotas de
staff da plataforma), `starter-sets-organization.ts` (a lista e a
aplicação numa organização), `starter-sets.repository.ts`,
`draft-batch.ts` (o miolo da importação, que aplicar também usa) e
`readiness-policy.ts` (os critérios, sem banco).

- **Conjunto** (`faq_starter_sets`): nome e nicho (1 a 120 caracteres),
  idioma (uma etiqueta como `pt-BR`, conferida como a de uma
  organização), descrição (até 1000), `active` e a revisão. Os itens
  ficam em `faq_starter_set_items`, por posição, com os campos de um
  item: pergunta, resposta, categoria, palavras-gatilho e a marca de
  assunto sensível.
- **Rotas de staff da plataforma** (`/api/v1/staff/faq-starter-sets`,
  fora dos dois montadores da FAQ): os três papéis listam (filtros
  `active` e `niche`, por nome, uma página de cada vez) e leem um
  conjunto com os itens; só `bevox_admin` cria e muda, com `reason` num
  corpo estrito. Até `FAQ_IMPORT_MAX_ITEMS` itens (500 por padrão), cada
  um julgado pelas regras de uma linha da importação. Um item recusado
  (com a posição, o campo e a regra) ou uma pergunta repetida no
  conjunto (a mesma pergunta normalizada, com as posições de cada
  repetição) recusa o pedido inteiro, e nada é gravado. A mudança leva
  `base_revision` (409 `FAQ_VERSION_CONFLICT` com `current_revision`);
  `items` troca a lista inteira; a mudança que não muda nada não grava
  nada. Não há exclusão: um conjunto é desligado (`active: false`). As
  duas escritas aceitam corpo de até 4 MiB, o limite da importação.
  Nenhuma recusa leva texto de item.
- **Registro das mudanças** (`faq_starter_set_changes`): toda criação
  (`created`) e mudança (`updated`) grava, na mesma transação, quem,
  quando, o motivo e o conjunto com os itens antes e depois, como
  `alert_rule_changes`. Não vai para `audit_events`: a trilha de
  auditoria é por organização, e o conjunto é da plataforma.
- **A lista de uma organização** (`GET /starter-sets`): os conjuntos
  ativos, sem os itens, com `item_count` e `suggested` (o nicho do
  conjunto é o da organização, aparado e sem diferença de maiúsculas;
  organização sem nicho, ou com o reservado `to_be_defined`, não tem
  sugestão). Os sugeridos primeiro, depois
  por nome, sem página: a plataforma guarda poucos conjuntos.
- **Aplicar** (`POST /starter-sets/:set_id/apply`, corpo sem campo):
  copia os itens de um conjunto ativo como rascunhos de origem `preset`,
  na ordem das posições, pelo miolo da importação (`createDraftItems`),
  numa transação sob a trava da FAQ da organização. O conjunto é lido
  dentro dela, com a linha travada contra mudança até o fim
  (`FOR SHARE`), para que a revisão e os itens sejam do mesmo momento.
  - Pergunta que a organização já tem viva (a chave de uma versão
    `draft`, `in_review` ou `published` de item não arquivado), ou
    repetida, é pulada (`skipped_duplicate`). Por isso aplicar duas
    vezes não cria nada na segunda.
  - O teto (`FAQ_MAX_ITEMS_PER_ORGANIZATION`) recusa a aplicação inteira
    com 409 `FAQ_ITEM_LIMIT`; nada é contado quando não há o que criar.
  - Conjunto desconhecido ou desligado: o mesmo 404. Qualquer conjunto
    ativo se aplica a qualquer organização, de qualquer nicho.
  - A resposta traz `created`, `skipped` e uma linha por item, na ordem
    das posições (`position`, `outcome`, `item_id`).
  - O que a organização recebe é uma cópia: mudar o conjunto depois não
    muda nada dela, e aplicar não muda o conjunto. Nada é publicado.
- **O miolo da importação** saiu de `import.ts` para `draft-batch.ts`,
  com a origem, os candidatos e o evento de auditoria como parâmetros. A
  importação se comporta como antes.
- **"FAQ pronta"** (`GET /readiness`; a regra é `readinessOf`, função
  pura): seis critérios, sempre nesta ordem, cada um com `passed`,
  `value` (o que foi contado) e `required`; `ready` quando todos passam.

  | Critério | Passa quando | `value` | `required` |
  |---|---|---|---|
  | `has_content` | há pelo menos um item publicado, não arquivado | os publicados | 1 |
  | `synchronized` | a cópia de busca está ligada, todo publicado está na cópia na versão publicada e nenhum item, arquivado ou não, está `pending` ou `failed` | os itens fora de passo, cada um uma vez | 0 |
  | `no_high_contradiction` | nenhum achado aberto de contradição com gravidade `high` | esses achados | 0 |
  | `question_set_complete` | as perguntas de teste em uso chegam a `FAQ_EVALUATION_MIN_QUESTIONS` | as perguntas em uso | o mínimo |
  | `evaluation_current` | os últimos resultados são do que está publicado agora e toda pergunta em uso tem um | as perguntas em uso sem último resultado | 0 |
  | `pass_rate` | algo foi medido e a taxa de acerto chega ao corte | a taxa, arredondada para baixo; nula sem medida | `FAQ_READINESS_MIN_PASS_RATE` |

- **`FAQ_READINESS_MIN_PASS_RATE`** (1 a 100, padrão 80): o corte, em
  por cento das perguntas medidas. A taxa é um número inteiro
  arredondado para baixo, então o valor que alcança o corte é o que
  passa: 79,6 aparece como 79 e não alcança 80; 4 de 5 é exatamente 80.
- **O que a leitura não é:** é só uma leitura. Quatro consultas (as duas
  contagens do resumo, as contradições altas abertas e os publicados que
  a cópia não tem na versão publicada), sem trava, sem escrita e sem
  evento de auditoria. Não avança nenhum passo do onboarding nem muda o
  que a IA faz. Com `FAQ_INDEX_ENABLED=false`, `synchronized` nunca
  passa, e o valor são os publicados. Estar a IA ligada ou não
  (`FAQ_AI_ENABLED`) não muda nada: os critérios da avaliação leem o que
  está gravado.
- **Staff:** a lista é lida pelos três papéis, apesar do mínimo `admin`,
  porque não tem nada da organização (`staffObserverReads` na tabela);
  aplicar é de `bevox_admin` e `bevox_support`, com `reason`; a leitura
  "FAQ pronta", os três papéis.
- **Auditoria:** `faq.starter_set_applied` (`entity_type`
  `faq_starter_set`, id do conjunto), um evento por aplicação e só
  quando algo foi criado, com o id e a revisão do conjunto, as contagens
  e os itens criados; o do staff leva o motivo. Criar e mudar um
  conjunto não geram evento: o registro das mudanças é o registro.
- **Ordem de implantação:** nada muda no harness (nenhum contrato nem
  pedido novo). A migration `0035` cria as três tabelas antes de o
  código subir, como as outras.

## 16. Time da organização

O time de uma organização são as pessoas que trabalham nela, cada uma com
o que pode ver. Três tabelas em `db/schema/team.ts` (migrations
`0036_team_people_memberships.sql` a `0039_team_drop_users.sql`) tomaram
o lugar de `users`, que não existe mais; a quarta, `membership_invitations`
(`0040_team_invitations.sql`), guarda os convites. `0041_team_membership_revision.sql`
dá a revisão ao vínculo e o índice único de `professionals.membership_id`;
`0042_team_module_in_profiles.sql` (de dados, escrita à mão) dá o módulo
`team` aos perfis da plataforma Dono e Admin; `0043_people_language.sql` dá
o idioma à pessoa; `0044_account_deletion.sql` dá à pessoa as três colunas
da conta apagada e deixa `organizations.status_changed_by` aceitar `user` e
`system`; `0046_areas_in_profiles.sql` (de dados, escrita à mão) dá aos
perfis da plataforma as áreas do negócio que o papel de cada um alcança
(a `0045_areas_revision_and_indexes.sql`, de esquema, dá a revisão a
`services`, `professionals`, `customers` e `autonomy_profiles` e dois
índices: os clientes de uma organização por nome e os agendamentos de um
cliente por horário); `0047_approvals_conversations_in_profiles.sql` (de
dados, escrita à mão) dá aos perfis da plataforma Dono, Admin e Recepção as
áreas `approvals` e `conversations`, e ao Profissional nenhuma das duas; e
`0048_executions_waiting_approval_index.sql` (de esquema) dá a `executions`
um índice parcial, `executions_org_waiting_approval_idx`: as respostas que
esperam aprovação de uma organização, pela hora em que passaram a esperar
(`completed_at`). Código em
`src/modules/team/` (`repository.ts`, `access.ts`, `platform-profiles.ts`,
`clerk-sync.ts`, `clerk-client.ts`, `invitations.ts`,
`invitations.repository.ts`, `login-link.ts`, `cli.ts`,
`account-deletion.ts`, `account-sweep.ts`; a API do time em
`team-policy.ts`, `route-table.ts`, `routes.ts`, `staff.routes.ts`,
`service.ts`, `members.repository.ts`, `profiles.ts`,
`profiles.repository.ts`, `schemas.ts`, `people.staff.routes.ts` e
`people.staff.schemas.ts`) e em `src/shared/module-catalog.ts`; as rotas do
próprio login, em `src/modules/me/`.

- **Pessoa** (`people`): um ser humano na plataforma, seja qual for a
  organização. Nome (1 a 200 caracteres), e-mail e telefone opcionais e o
  id do login no provedor de identidade (`clerk_user_id`, ADR-013) quando
  há um. Leva também o idioma que ela escolheu para as telas (`language`,
  nulo enquanto não escolheu; não é o `locale` da organização). Não tem
  organização. Uma pessoa por e-mail na plataforma, sem diferença de
  maiúsculas, e uma por login (dois índices únicos parciais). Uma pessoa
  nasce de um convite, da porta de um parceiro ou do primeiro uso das rotas
  do login (abaixo). A pessoa de conta apagada (abaixo, "Apagar a conta")
  continua na tabela enquanto um vínculo aponta para ela: `deleted_at` diz
  quando, `deletion_origin` quem pediu (`self`, `provider`, `operator`) e
  `provider_deleted_at` quando o provedor de identidade confirmou que o
  login não existe mais; o nome é o valor reservado `account_deleted` e
  e-mail, telefone e idioma são nulos.
- **Vínculo** (`memberships`): uma pessoa numa organização, no máximo um
  por pessoa e organização. Leva o perfil de acesso que segue, os ajustes
  próprios sobre ele (`adjustments`), o papel efetivo (`role`, guardado
  para o guarda ler uma coluna e recalculado pela aplicação a cada
  escrita), a função no negócio (`business_function`, texto livre, 1 a 80
  caracteres) e o estado: `invited`, `active` ou `disabled`, com quem
  mudou por último e quando (`status_changed_*`, com a convenção de autor
  da FAQ: `user`, `partner`, `partner_person`, `staff`, `system`), e a
  revisão (`revision`, começa em 1 e nunca fica abaixo de 1; ver "A API do
  time" abaixo). Um vínculo liga no máximo um profissional da agenda (o
  índice único parcial de `professionals.membership_id`). O id
  nunca é gerado pela tabela. A organização leva os vínculos junto quando
  sai; pessoa ou perfil com vínculo não podem ser apagados (a única pessoa
  que sai da tabela é a de conta apagada sem vínculo nenhum, pela varredura).
- **Perfil de acesso** (`access_profiles`): um papel, os módulos que a
  pessoa vê e, em cada um, as partes escondidas. É da plataforma (sem
  organização, com uma chave estável) ou de uma organização (sem chave,
  com nome único nela, sem diferença de maiúsculas). `revision` sobe a
  cada escrita, como em `faq_items`. Os quatro perfis da plataforma têm
  ids fixos, os mesmos no código e na migration `0037`
  (`PLATFORM_PROFILES` em `platform-profiles.ts`; um teste de unidade
  prende o código e as quatro migrations que os gravam, `0037`, `0042`,
  `0046` e `0047`):

  | Chave | Nome | Papel | Módulos |
  |---|---|---|---|
  | `owner` | Dono | `owner` | `diagnostic`, `faq`, `team`, `services`, `professionals`, `customers`, `agenda`, `autonomy`, `approvals`, `conversations` |
  | `admin` | Admin | `admin` | os mesmos de Dono |
  | `reception` | Recepção | `operator` | `diagnostic`, `faq` sem `faq.import`, `faq.evaluation`, `faq.audit`, `faq.audit.chat` e `faq.starter`, `services`, `professionals`, `customers`, `agenda`, `approvals`, `conversations` |
  | `professional` | Profissional | `professional_viewer` | `diagnostic`, `agenda` |

  O perfil da plataforma de cada papel está em
  `PLATFORM_PROFILE_KEY_BY_ROLE` (`operator` segue `reception`,
  `professional_viewer` segue `professional`). Nunca inventar outro id
  para um perfil da plataforma. O módulo `team` entrou nos perfis Dono e
  Admin pela migration `0042`, de dados: acrescenta o módulo no fim da
  lista, sem nada escondido, só onde ainda falta, e sobe a revisão dos dois
  perfis; rodar de novo não muda nada. Os vínculos não precisam de nada: um
  módulo nunca muda um papel guardado. Recepção e Profissional não o têm.
  As cinco áreas do negócio entraram pela migration `0046`, também de
  dados e do mesmo jeito: cada perfil da plataforma, pelo id fixo, ganha no
  fim da lista só as áreas que ainda não tem, sem nada escondido, e a
  revisão dele sobe um; rodar de novo não muda nada. **Um perfil de uma
  organização não é tocado:** ganha uma área só quando quem gere o time a
  marca nele. O acesso de uma pessoa é calculado do perfil guardado, então
  é a migration que dá a área, não a lista do código.
  As áreas `approvals` e `conversations` entraram pela migration `0047`, de
  dados e do mesmo jeito, só nos perfis Dono, Admin e Recepção. **O
  Profissional não ganha nenhuma das duas**, e o id dele não está naquela
  migration: as duas mostram o que o cliente escreveu, e esse papel vê só a
  própria agenda. Quem segue um desses três perfis passa a tê-las pelo
  perfil, inclusive quem tem ajustes próprios: `remove_modules` tira só os
  módulos que nomeia.
- **O catálogo de módulos** (`MODULE_CATALOG`): os módulos do console, as
  partes de cada um que podem ser escondidas e o menor papel que vê cada
  um. Hoje `diagnostic` (`diagnostic.details`, `diagnostic.notify`; a
  partir de `professional_viewer`), `faq` (`faq.keywords`, `faq.import`,
  `faq.suggest`, `faq.validate`, `faq.evaluation`, `faq.audit`,
  `faq.audit.chat`, `faq.starter`; a partir de `operator`) e `team` (o
  time: `team.profiles`, os perfis de acesso, e `team.agenda`, a ligação
  com a agenda; a partir de `admin`), mais as áreas do negócio, sem
  parte para esconder: `services`, `professionals` e `customers` (a partir
  de `operator`), `agenda` (a partir de `professional_viewer`), `autonomy`
  (a partir de `admin`) e as duas em que um cliente espera uma pessoa,
  `approvals` (as respostas da IA que esperam a aprovação de alguém) e
  `conversations` (as conversas com os clientes), as duas a partir de
  `operator`. **O papel do profissional nunca alcança essas duas:** é o
  mínimo do catálogo que impede um perfil ou um ajuste de dar uma delas a
  esse papel (`effectiveAccess` corta, e `checkOrganizationProfile` recusa
  o perfil). Cada uma é um módulo próprio, que se dá ou se tira sozinho. As
  aprovações têm as três rotas de leitura (a fila, a contagem e uma resposta
  com a conversa; regra `backend-routes`, "Aprovações"), que a chave de um
  parceiro não abre; as conversas ainda não têm rota.
  A parte `team.agenda` é do time, não da área `agenda`. Espelha as
  definições do console à mão: módulo ou parte nova entra dos dois lados
  (`team` entrou aqui primeiro; o console o ganha depois).
  `profileModulesSchema` confere os módulos de um perfil contra o
  catálogo; uma parte tem nome exato (`faq.audit.chat` é uma parte, não
  filha de `faq.audit`).
- **Acesso efetivo** (`effectiveAccess`, função pura em `access.ts`),
  nesta ordem: o perfil (papel e módulos); os ajustes (`role` troca o
  papel, `remove_modules` tira, `add_modules` põe sem nada escondido,
  `hide` esconde partes e `show` mostra de novo); cada módulo fica só se
  o papel alcança o mínimo dele; com o pedido de um parceiro, o papel é o
  menor dos dois, os módulos são os que os dois têm e o mínimo é conferido
  de novo. As partes escondidas não mudam com o pedido do parceiro. A
  saída tem ordem fixa: a mesma entrada dá sempre a mesma saída.
  `validateAdjustments` é o esquema dos ajustes, conferido antes de
  gravar. É este acesso que diz se o login ou a pessoa de um parceiro tem
  o módulo de uma rota.
- **O login:** é a pessoa cujo `clerk_user_id` é o do login, e o lugar
  dela numa organização é o vínculo ali. **O id desse vínculo é o autor
  do login**: o `*_by_id` de tipo `user` da FAQ e o `actor_id` de
  `audit_events`. Os tipos de autor não mudaram. `GET …/users` responde
  os mesmos campos, um por vínculo, o mais antigo primeiro, com o id do
  vínculo, só ao login que alcança a lista do time (papel `admin` e módulo
  `team`, no guarda de papel). A ponte de pagamentos
  (`getMembershipIdByClerkId`) devolve o id do vínculo ou nulo.
- **A organização do login é a do caminho, e o vínculo decide**
  (`authenticateClerkLogin`, `src/plugins/clerk-auth.ts`, o miolo de
  `requireClerkAuth()` e do login em `requireOrganizationActor()`): toda
  rota de organização só deixa o login passar com vínculo `active` na
  organização do caminho (`:organization_id`). Sem vínculo, de outra
  organização, `invited` ou `disabled`: o mesmo 403 do guarda de papel
  (`errors.noActiveAccess`), sem dizer qual. Leitura que falha é erro de
  servidor, nunca passagem nem 403. Um só login alcança assim todas as
  organizações em que tem vínculo ativo, com o mesmo token. A
  `organization_id` do token do Clerk é **opcional** (o token padrão do
  Clerk não a tem); quando difere do caminho não é recusa: o caminho
  ganha e o vínculo decide. As rotas do próprio login (`/api/v1/me`,
  abaixo) não têm organização e a ignoram. Só as cinco rotas de dados de
  uma organização que não a têm no caminho a leem:
  `GET /api/v1/customers/:id/profile`, `GET` e
  `POST /api/v1/customers/:id/facts`, `GET /api/v1/customers/:id/export`
  e `GET /api/v1/realtime`; ali a organização é a do token, com o mesmo
  vínculo `active` conferido, e sem ela o login é recusado (403).
  `req.user` é o vínculo ativo (nunca nulo depois do guarda). A mesma
  leitura traz o papel e os módulos do perfil e os ajustes, como estão
  guardados, e fica no pedido (`req.loginAccess`): o guarda de papel a
  reusa, sem ler de novo. Conferências opcionais do token:
  `CLERK_ISSUER` (o `iss` tem de ser esse) e `CLERK_AUTHORIZED_PARTIES`
  (origens separadas por vírgula; o `azp` tem de existir e ser uma
  delas); sem elas, nada muda. **O token sem `azp`** (o de um aplicativo
  nativo, que não manda origem), com a lista configurada, só passa com
  `CLERK_ACCEPT_TOKENS_WITHOUT_AZP` ligado (desligado por padrão): então é
  aceito o token em que a chave `azp` não existe, desde que seja de sessão
  (`exp` e `sid` presentes); assinatura, emissor, prazo e `sub` são
  conferidos como sempre. O `azp` que está no token, com qualquer valor ou
  tipo (vazio e nulo também), continua tendo de ser um da lista, com o
  ajuste ligado ou não: é o que prende o token de uma página à origem dela.
  Ligado sem `CLERK_ISSUER`, `CLERK_JWKS_URL` ou
  `CLERK_AUTHORIZED_PARTIES`, a configuração não carrega, em qualquer
  `NODE_ENV`, e o erro diz só o nome da variável. Vale para o processo
  inteiro, e a API avisa uma vez ao subir, pelo nome, sem valor
  (`startupWarnings`, `src/config/env.ts`).
  **Token que não confere não é a mesma coisa
  que chave fora do alcance** (`getJwks`, `verifyClerkJwt`): assinatura,
  prazo, claims ou um `kid` que o conjunto de chaves lido não tem é 401;
  quando o próprio conjunto de chaves do Clerk não pôde ser lido (a busca
  falhou ou passou do tempo, a resposta não era um conjunto de chaves) é
  502 `UPSTREAM_UNAVAILABLE`, em todo guarda de login, porque nada se sabe
  do token e um 401 mandaria todo mundo para a tela de entrada. Nenhuma das
  duas respostas, nem o log, leva nada do token. No modo de teste
  (`TEST_AUTH_BYPASS_ENABLED`), `x-test-clerk-user` escolhe o login
  (padrão `test_clerk_user`) e `x-test-clerk-organization` faz as vezes
  da `organization_id` do token; o vínculo é conferido como num token de
  verdade.
- **O papel e o módulo do login** (`requireOrganizationRole()`,
  `src/plugins/organization-role.ts`), nas rotas da FAQ, do time e das
  cinco áreas do negócio e na lista antiga `GET …/users` (do módulo
  `team`), nesta ordem: o papel efetivo guardado alcança o mínimo da
  rota (senão 403 com
  `details.required_role`); depois, o módulo da rota está no acesso
  efetivo do vínculo, o mesmo que `GET …/team/me` mostra (senão 403 com
  `details.module`). Para a pessoa de um parceiro a ordem é a outra, o
  módulo e depois o papel. As duas são de propósito: o login que o papel
  recusa recebe sempre `required_role`, tenha ou não o módulo. Rota de
  nenhum módulo (`module: null`) confere só o papel. **O acesso guardado é
  lido pelo guarda do login, e dos guardas só o de papel o confere**, na
  rota de um módulo e depois do papel (`readStoredAccess`, a mesma função
  da pessoa de um parceiro): perfil ou ajustes que não se leem são ali
  erro de servidor, nunca passagem nem 403, e não derrubam a rota que não
  olha o acesso. As leituras que mostram um acesso (`GET …/team/me`,
  `GET /api/v1/me`) o conferem no serviço, também com erro de servidor.
- **Convites** (`invitations.ts`, pelos convites de aplicação do Clerk,
  ADR-013): convidar acha ou cria a pessoa do e-mail (sem diferença de
  maiúsculas) e cria um vínculo `invited` com o perfil dado (chave da
  plataforma ou perfil da organização) e o papel efetivo dele; pessoa já
  `active` ou `disabled` ali é 409 `TEAM_INVALID_STATE`
  (`already_member`); já `invited` ali é um reenvio. Perfil e ajustes que
  dariam o papel `owner` sem o módulo `team` são `owner_needs_team`
  (abaixo), para todo autor e para o dono na criação. Reenviar (só vínculo
  `invited`, senão `not_invited`) revoga no Clerk o convite anterior e
  manda outro; cancelar (só `invited`; `in_use` quando uma pessoa de
  parceiro aponta para o vínculo) revoga os convites abertos, apaga o
  vínculo, que nunca foi ativo, e revoga no Clerk. Cada envio ou
  tentativa é uma linha de `membership_invitations` (o vínculo, sem chave
  estrangeira de propósito: a linha fica depois de um cancelamento; o id
  do convite no Clerk; quem pediu), com o estado: `sent` (o Clerk
  aceitou), `not_sent` (sem `CLERK_SECRET_KEY`), `failed` (o Clerk não
  aceitou; `error_code` é um código curto: `timeout`, `network`,
  `rate_limited`, `http_4xx`, `http_5xx`, `invalid_response`), `revoked`
  (cancelado ou trocado por um reenvio) e `accepted`. O banco é uma
  transação; o Clerk é chamado depois do commit e a linha é atualizada.
  Em todo caso o vínculo fica `invited` e a ação dá certo: o reenvio
  tenta de novo. O Clerk recebe o e-mail, em `public_metadata` só o id do
  vínculo e, com `CLERK_INVITE_REDIRECT_URL` configurada, esse endereço
  com o id da organização do convite no parâmetro `organization_id`, no
  lugar de um que já estivesse nele (`invitationReturnUrl`). Vale para
  todo convite: a rota, o reenvio, a linha de comando e o dono na criação.
  O parâmetro serve à página que abre o link; o backend não o lê de volta
  para aceitar um convite, e o endereço não vai para log. Auditoria:
  `team.member_invited`, `team.invitation_resent`,
  `team.invitation_cancelled` e `team.invitation_accepted`, só com ids.
- **O dono na criação de uma organização** (seção 14): nas portas de
  staff, do parceiro e da linha de comando, a mesma gravação do convite, com
  o perfil da plataforma `owner`, na transação da criação. Na porta do
  login não há convite: o dono é a pessoa do login, com o vínculo `active`,
  e o evento `team.member_registered_by_signup` (autor `user`, o próprio
  vínculo; `before` nulo e, em `after`, só ids e códigos: a pessoa, o
  vínculo, o perfil, o papel e o estado).
- **Linha de comando** (`pnpm team`, `scripts/team.ts`; uso em
  `TEAM_USAGE`, `cli.ts`): `invite --org --email --name [--profile]
  [--function] [--reason]` (perfil padrão `professional`), `resend
  --membership`, `cancel --membership`, `show --org` (cada vínculo com o
  estado, o papel, o perfil, o último convite e o e-mail mascarado,
  `a***@example.com`) e `delete-account --person <id> | --email <e-mail>`
  (apaga a conta da pessoa pelo miolo de sempre, origem `operator`; não
  pergunta nada antes e não tem volta; o e-mail sai mascarado; o login fica
  para a varredura apagar no provedor). Autor `system`. Convite `not_sent`
  ou `failed` ainda é sucesso. Saída: 0 sucesso, 1 falha, 2 erro de uso.
- **Ligar o login à pessoa** (`login-link.ts`): pelo e-mail **primário**
  do usuário no Clerk (`primary_email_address_id`), só quando o Clerk o
  verificou (`verification.status` `verified`), seja qual for o jeito de
  entrar. O login passa a ser da pessoa desse e-mail só quando ela não
  tem login e nenhuma outra tem este. **Ligar não aceita convite nenhum:**
  nenhum vínculo muda, em nenhum estado. A única outra coisa gravada é o
  nome: a pessoa passa a ter o nome que o login tem no Clerk, quando tem
  um (o guardado foi digitado por quem a convidou); pessoa que já tem
  login não muda de nome aqui. A pessoa de conta apagada não tem mais
  e-mail, então nada se liga a ela: uma conta criada de novo com o mesmo
  e-mail é outro login e uma pessoa nova, sem nada da antiga. Três
  caminhos:
  - **na primeira entrada:** login de token válido sem vínculo na
    organização e sem pessoa ainda: o backend pede o usuário ao Clerk
    (`GET {CLERK_API_BASE_URL}/v1/users/{id}`) e liga, depois lê o
    vínculo de novo, seja qual for o desfecho: outro pedido do mesmo login
    pode tê-lo ligado nesse meio-tempo. Consulta que não ligou fica
    lembrada por login por 60 segundos no Redis
    (`LOGIN_LOOKUP_CACHE_SECONDS`; mais com um 429
    e `Retry-After`, até uma hora), para o login recusado não chamar o
    Clerk a cada pedido. Sem `CLERK_SECRET_KEY`, nada é pedido nem
    ligado;
  - **nas rotas do próprio login** (abaixo), que também criam a pessoa
    quando ninguém tem o e-mail;
  - **pelo webhook** (abaixo).
- **Um convite só é aceito quando a pessoa entra naquela organização:** o
  primeiro pedido do login dela a uma rota da organização que convidou
  (`acceptInvitationAtLogin`, no guarda do login) torna `active` o vínculo
  `invited` dali que tem convite aberto (`sent`, `not_sent`, `failed`),
  pelo autor `system`, com o último convite `sent` `accepted` e o evento
  `team.invitation_accepted`. Só aquele: os convites da pessoa em outras
  organizações continuam abertos até ela entrar em cada uma. Vale igual
  para quem acabou de ser ligado e para quem já tinha login. De vários
  pedidos do mesmo login ao mesmo tempo (a página que segue o convite manda
  mais de um), só um ativa o vínculo; os outros o leem de novo e passam
  também. Nada mais
  aceita um convite por um login: nem ligar, nem `GET /api/v1/me`, nem o
  webhook, nem alguém da organização (vínculo `invited` não se liga nem se
  desliga). A outra porta é a do parceiro, que apresenta a pessoa ali
  (abaixo). Vínculo `invited` sem convite aberto continua recusado. As
  duas funções que ativam (`invitations.repository.ts`) nomeiam cada uma
  um vínculo de uma organização: nenhuma mexe nos vínculos de uma pessoa
  em conjunto.
- **As consultas ao Clerk e a pausa** (`clerk-lookup-memory.ts`, memória
  do processo, com no máximo dez mil logins): nas rotas do próprio login,
  a consulta recusada ou que falhou fica lembrada por login e é respondida
  dali, sem o Clerk: 10 segundos para e-mail não verificado (quem acabou
  de confirmar o e-mail espera no máximo isso), 10 para consulta que
  falhou, 30 para `login_conflict`. O login que já tem pessoa nunca passa
  por ali. Quando o Clerk responde 429, **nenhum login é consultado por
  este processo** até passar o `Retry-After` dele, no máximo 60 segundos
  (10 quando o Clerk não diz), nas duas portas; a primeira entrada numa
  organização também começa a pausa. A pausa não segura convite, e o 429
  de um convite não a começa: o convite é um pedido por ação de uma
  pessoa, e seguro só seria gravado como `failed` sem ter sido tentado; as
  consultas é que se multiplicam com o tráfego de um estranho.
- **As rotas do próprio login** (`src/modules/me/`, `ME_ROUTES`), sem
  organização no caminho e só para o login da Bevox: `GET /api/v1/me` (quem
  sou eu), `PATCH /api/v1/me` (o idioma), `POST /api/v1/me/organizations`
  (a criação da seção 14) e `GET` e `POST /api/v1/me/deletion` (apagar a
  própria conta, abaixo). O guarda é `requireLogin()`
  (`src/plugins/clerk-auth.ts`): o token conferido como nas outras rotas, o
  limite de pedidos por login, depois a pessoa do login (`req.loginPerson`).
  O login de uma conta apagada recebe 401 em todas elas, como quem saiu da
  conta, menos nas duas de apagar, que respondem em que pé a exclusão está.
  Ordem, limites e recusas na regra `backend-routes`.
  - **A pessoa do primeiro uso** (`ensureLoginPerson`, `login-link.ts`): o
    login que já tem pessoa segue, sem o Clerk ser chamado. Senão o usuário
    é pedido ao Clerk, e o e-mail primário tem de estar verificado. Pessoa
    com esse e-mail e sem login: ligada pela função de sempre, com o nome
    do Clerk, **e nenhum convite aceito**. Ninguém com esse e-mail: **a
    pessoa é criada**, com o nome do Clerk (na falta, a parte do e-mail
    antes do `@`), o e-mail e o login, **e nenhum vínculo**. Pessoa com
    outro login: recusa. Em toda recusa nada é gravado. Dois pedidos ao
    mesmo tempo fazem uma pessoa só. A recusa fica lembrada por login na
    memória do processo (acima), para o Clerk não ser chamado a cada
    pedido. A pessoa criada aqui não tem evento de auditoria (a trilha é por
    organização): é uma linha de log com o id e o desfecho.
  - **Quem sou eu:** a pessoa, os vínculos que ela vê, por nome da
    organização, e `can_create_organization` (seção 14). Entram os vínculos
    `active`, os `invited` com convite aberto e os `disabled` que já foram
    ativos; organização `deleted`, nunca. O acesso efetivo só vem no vínculo
    `active` (nulo nos outros). **Ler nunca aceita convite:** ele aparece
    como `invited`, no primeiro pedido do login inclusive, até a pessoa
    entrar na organização.
  - **O idioma** é preferência da pessoa, não escrita numa organização: sem
    evento de auditoria. `null` o apaga. Se a conta foi apagada entre o
    guarda e a escrita, nada é gravado e a resposta é o 401 do guarda, nunca
    um erro de servidor.
- **O webhook do Clerk** (`POST /api/v1/webhooks/clerk`, `clerk-sync.ts`):
  o Clerk entrega ao menos uma vez, com o mesmo `svix-id` a cada nova
  tentativa: depois da assinatura conferida, a entrega repetida responde
  200 e não faz nada (`SET NX` no Redis por 24 horas; a chave volta quando
  o evento falha, para a nova tentativa ser aplicada). `user.created` e
  `user.updated` leem o e-mail primário verificado: a pessoa daquele
  login recebe o nome e esse e-mail (e-mail de outra pessoa não é gravado
  e o guardado fica; sem e-mail primário verificado, o guardado fica);
  login sem pessoa é ligado pelo e-mail verificado, com o nome do evento,
  como na primeira entrada, e sem aceitar convite: um evento do Clerk não é
  a pessoa entrando numa organização. O webhook nunca cria pessoa nem
  vínculo: um login sem pessoa nem convite só ganha a pessoa quando usa as
  rotas do próprio login, e um vínculo vem de um convite, da porta de um
  parceiro ou da criação da própria organização. Um evento sobre o login
  de uma conta apagada não muda nada: chegando atrasado, não devolve nome
  nem e-mail. `user.deleted` apaga a conta da pessoa pelo mesmo miolo do
  pedido dela (abaixo, "Apagar a conta"), com a origem `provider` e o autor
  `system`, sem lista confirmada: o login já não existe. Se a conta já
  tinha sido apagada aqui, o evento só grava a confirmação do provedor
  quando faltava. Quando o evento falha, a entrega é tentada de novo. A
  linha de log leva o tipo do evento, ids e contagens: nunca nome, e-mail
  nem telefone.
- **Apagar a conta** (`deleteAccount`, `account-deletion.ts`): um miolo só,
  por três portas. A própria pessoa (`POST /api/v1/me/deletion`, origem
  `self`), o provedor de identidade (`user.deleted`, `provider`) e a linha
  de comando (`pnpm team delete-account`, `operator`). Nenhuma regra mora
  na porta.
  - **O que faz, numa transação:** cancela os convites que a pessoa não
    aceitou, como um cancelamento do time (`team.invitation_cancelled`, com
    o motivo `account_deleted`; o que uma pessoa de parceiro segura fica e é
    contado); termina cada vínculo `active` (`disabled`, revisão mais um,
    função no negócio apagada, evento `team.member_account_deleted`);
    desliga a organização de que a pessoa era o único dono ativo (seção 14,
    "A organização que fica sem dono"); e apaga o que identifica a pessoa
    (`erasePerson`: o nome vira `account_deleted`, e-mail, telefone e idioma
    nulos). Os vínculos ficam, desligados: a autoria aponta para eles. O id
    do login fica na linha por um tempo, para o login não ser ligado a outra
    pessoa nem virar uma pessoa nova enquanto o token antigo vale.
  - **O plano e a confirmação:** `planAccountDeletion` (função pura) diz o
    efeito em cada organização. Com a origem `self`, o pedido leva as
    organizações que a pessoa viu que seriam desligadas; o plano é refeito
    sob as travas e, se não for exatamente aquele, nada é gravado e a
    resposta é 409 `CONFLICT` com `details.reason` `deletion_plan_changed`.
    Nenhuma organização é desligada sem ter sido mostrada.
  - **Travas, sempre nesta ordem:** a linha da pessoa; todos os vínculos
    dela, por id; a trava do time de cada organização em que é dona ativa,
    por id da organização; as linhas dessas organizações. É a ordem das
    escritas do time (o vínculo, depois a trava do time).
  - **Uma pessoa de conta apagada nunca conta como dono ativo**
    (`lockActiveOwners` e a contagem do plano, `readAccountDeletionFacts`):
    alguém do time pode ligar de novo o vínculo dela (serve só à pessoa que
    um parceiro apresenta; o login dela não alcança organização nenhuma),
    e isso não pode impedir que o último dono de verdade seja contado como
    o último, nem que a organização seja desligada quando ele apaga a conta.
  - **A prova de que é a pessoa** (só no pedido dela): o token de sessão do
    Clerk diz há quantos minutos o primeiro fator foi conferido (claim
    `fva`). O guarda o lê só de um token já conferido
    (`firstFactorAgeMinutes`, `src/plugins/clerk-auth.ts`) e o serviço decide
    (`requireRecentProof`, `src/modules/me/service.ts`): até
    `REVERIFICATION_MAX_AGE_MINUTES` (10) minutos, senão 403 `FORBIDDEN` com
    `details.reason` `reverification_required` e `details.max_age_minutes`.
    Claim ausente, fora do formato ou negativo é sem prova. No modo de teste
    (`TEST_AUTH_BYPASS_ENABLED`, que a configuração recusa em produção),
    `x-test-clerk-fva` (`3,-1`) faz as vezes do claim, só junto de
    `x-test-clerk-user`; ao lado de um token de verdade o cabeçalho não é
    nada.
  - **O banco primeiro, o Clerk depois:** nada começa enquanto o login não
    puder ser apagado no provedor (sem `CLERK_SECRET_KEY`, ou com o Clerk em
    pausa por um 429): 502 `UPSTREAM_UNAVAILABLE`, nada gravado. Depois do
    commit, `DELETE {CLERK_API_BASE_URL}/v1/users/{id}`
    (`finishProviderDeletion`, `account-sweep.ts`): 2xx ou 404 é sucesso e
    grava `provider_deleted_at`; qualquer falha deixa a conta `pending`, sem
    erro para quem pediu (202). A conta já apagada responde em que pé está,
    e o pedido repetido tenta o provedor de novo: repetir é seguro, com a
    mesma chave ou outra.
  - **A varredura** (`runAccountSweep`, fila `bevox.accounts.sweep`, a cada
    60 s; regra `backend-workers`): tenta de novo no provedor as contas
    `pending`; 30 dias depois da confirmação, apaga de vez a pessoa para a
    qual nenhum vínculo aponta e tira o id do login das outras, que ficam
    na tabela, sem nome.
  - **Depois de apagada:** o guarda das rotas do login recusa a pessoa com
    401; as leituras de vínculo de um login deixam a pessoa apagada de fora,
    então toda rota de organização responde o 403 de sempre, mesmo com o
    vínculo ligado de novo; a criação da própria organização e a mudança de
    idioma conferem de novo e não gravam nada.
  - **O que fica:** o que a pessoa escreveu nas organizações, com a autoria
    apontando para o vínculo; a trilha de auditoria, que só tem ids; o
    cadastro que um parceiro mandou (`partner_people`) e o profissional da
    agenda ligado ao vínculo, que não são mexidos aqui.
- **Variáveis** (`.env.example`, nenhuma obrigatória):
  `CLERK_SECRET_KEY` (a chave da API do Clerk: nunca em log, erro,
  resposta nem linha; sem ela, convite `not_sent`, nenhuma ligação na
  primeira entrada e ninguém se cadastra: o login sem pessoa recebe 502 nas
  rotas do próprio login; ninguém apaga a própria conta, 502, e a varredura
  não pede nada ao Clerk), `CLERK_API_BASE_URL` (padrão
  `https://api.clerk.com`; aponta para um Clerk falso em teste),
  `CLERK_INVITE_REDIRECT_URL` (onde o link do convite cai, a página
  `/invite` do app do cliente, enviada como `redirect_url` com o
  `organization_id` acrescentado; sem ela, a página do Clerk),
  `CLERK_ISSUER`, `CLERK_AUTHORIZED_PARTIES` e
  `CLERK_ACCEPT_TOKENS_WITHOUT_AZP` (acima; ligado, este exige os dois e
  `CLERK_JWKS_URL`). O cliente
  (`clerk-client.ts`) usa `fetch` puro, sem SDK, com 10 s por chamada, e
  reduz toda falha a um código curto: chave, URL e resposta nunca chegam a
  um erro.
- **A passagem dos dados e o id herdado** (`0037_team_move_people.sql`,
  migration de dados escrita à mão, sem mudança de esquema): grava os
  quatro perfis da plataforma; cada e-mail entre os `users` vira uma
  pessoa e cada usuário sem e-mail, uma pessoa sua; **cada usuário vira
  um vínculo com o id do próprio usuário**, com o perfil da plataforma do
  seu papel, e o papel, o estado e a data dele. Por isso a autoria já
  guardada aponta para um vínculo sem reescrita. Cada pessoa de parceiro
  é ligada ao vínculo da sua pessoa na sua organização (criado quando
  falta), e cada profissional ligado a um usuário, ao vínculo de mesmo id.
  Todo passo só acrescenta o que falta ou preenche o que está nulo: rodar
  de novo não muda nada. Depois, `0038` tira `professionals.user_id` e
  torna `partner_people.membership_id` obrigatório, e `0039` apaga
  `users`. O teste de migration cobre a passagem num banco com dados.
- **A porta do parceiro:** `partner_people.membership_id` é obrigatório,
  e o vínculo de uma pessoa de parceiro não pode ser apagado. Um pedido
  de acesso embutido (`createGrant`, `src/modules/embed/grants.ts`) aceita
  o mesmo corpo e responde o mesmo, e garante e confere o vínculo, na
  mesma transação: a pessoa que o parceiro já mandou fica com o vínculo a
  que está ligada; a nova é ligada ao vínculo da pessoa do seu e-mail
  (sem diferença de maiúsculas; a pessoa é criada quando falta, e sem
  e-mail é sempre uma pessoa sua), criado quando ela não tem um ali: o
  perfil da plataforma do papel pedido, esse papel, `active`, mudado pelo
  parceiro. Essa primeira entrada pelo parceiro é um evento do parceiro:
  `team.member_registered_by_partner`, na mesma transação, com o vínculo
  como entidade, `before` nulo e, em `after`, só ids e códigos (a pessoa,
  o vínculo, o perfil, o papel e o estado), nunca nome, e-mail ou
  telefone. Só quando o pedido cria o vínculo. **O vínculo que já existe
  obedece ao que está guardado**, achado de um jeito ou de outro:
  `disabled` recebe o mesmo 404 de uma organização desconhecida, sem nada
  gravado; `invited` vira `active`, mudado pelo parceiro (apresentar a
  pessoa é aceitar o convite), com os convites abertos `accepted` e o
  evento `team.invitation_accepted` pelo parceiro; `active` fica como
  está. Perfil, ajustes e papel nunca mudam.
  Módulo pedido que o catálogo não conhece é tirado, não recusado. A
  troca lê o vínculo de novo: ausente ou não `active` é o mesmo
  `EMBED_GRANT_INVALID`, e o código fica gasto; o token e a resposta
  levam o acesso efetivo, com `hidden` (seção 13). O guarda do ator
  confere o vínculo `active` da pessoa em toda rota, e o guarda de papel
  reusa essa leitura: uma leitura do banco por pedido da pessoa de um
  parceiro.
- **O que ainda não existe:** a tela do time no console (plano 4). A API
  do time existe (abaixo); a linha de comando continua para convidar,
  reenviar e cancelar.
- **Dados pessoais:** nome, e-mail e telefone ficam em `people` (e, para a
  pessoa de um parceiro, também em `partner_people`). Saem de `people` na
  hora em que a conta é apagada ("Apagar a conta", acima); a linha sem
  vínculo sai 30 dias depois de o provedor confirmar. O que está em
  `partner_people` não é apagado por isso, e não há outro prazo de
  retenção. Nenhuma função do repositório do time loga, e nenhum erro
  dele leva nome, e-mail ou telefone.
- **O erro de quem não é deste código nunca vai inteiro para o log**
  (`errorForLog`, `src/shared/error-log.ts`): a mensagem do driver do
  banco numa consulta que falha é a consulta com todos os parâmetros (o
  nome, o e-mail e o login da pessoa), o erro do Postgres leva os valores
  da linha, e o do cliente Redis, o comando com os argumentos. De um erro
  só se guarda a classe, os códigos curtos, o status HTTP, do banco o
  SQLSTATE e os nomes (restrição, tabela, coluna, esquema, rotina), os
  quadros da pilha sem a mensagem, e o mesmo das causas. Um `AppError`
  guarda o código, o status e os `details` dele, e a mensagem dele é o
  texto da linha. Vale para a linha de log (`{ err: errorForLog(err) }`,
  nunca `{ err }`), para o texto guardado ou respondido (`errorSummary`,
  nunca `err.message`) e para o que vai ao rastreador de erros
  (`scrubErrorEvent`, no `beforeSend`). Nunca montar um `AppError` com a
  mensagem de outro erro: passe-o como `cause`.
  `test/unit/error-log.test.ts` lê `src/` e falha quando um lugar passa
  por fora.

### A API do time (rotas, regras, perfis e a busca do staff)

As pessoas de uma organização são lidas e mudadas por rota. As regras
moram em funções puras (`team-policy.ts`); o serviço (`service.ts`,
`profiles.ts`) as aplica numa transação, com o vínculo travado.

- **Rotas:** declaradas uma vez em `route-table.ts` (`TEAM_ROUTES`) e
  montadas duas vezes, como as da FAQ: por `routes.ts`, em
  `/api/v1/organizations/:organization_id/team` (o login, a pessoa de um
  parceiro e a chave do parceiro), e por `staff.routes.ts`, em
  `/api/v1/staff/organizations/:organization_id/team` (o staff). Rota nova
  entra na tabela, nunca num montador só. Tabela e guardas na regra
  `backend-routes`.

  | Rota (depois de `/team`) | Mínimo | Parte |
  |---|---|---|
  | `GET /members`, `GET /members/:membership_id` | `admin` | |
  | `POST /members` (201), `…/resend`, `…/cancel` | `admin` | |
  | `PATCH /members/:membership_id`, `…/disable`, `…/enable` | `admin` | |
  | `GET /me` | `professional_viewer` (sem módulo) | |
  | `GET /profiles`, `POST /profiles` (201), `PATCH` e `DELETE /profiles/:profile_id` | `admin` | `team.profiles` |
  | `GET /professionals` | `admin` | `team.agenda` |
  | `PUT` e `DELETE /members/:membership_id/professional` | `admin` | `team.agenda` |

  Toda rota, menos `me`, é do módulo `team`: o login e a pessoa de um
  parceiro só a alcançam com o módulo no acesso efetivo. A parte é só uma
  marca: quem esconde a parte é o console; o guarda confere o módulo e o
  papel.
- **`me`:** todo membro lê o próprio vínculo e o acesso efetivo dele,
  seja o que for que recebeu (o guarda de papel recebe `module: null` e
  confere só o papel). Para a pessoa de um parceiro, o acesso é o
  guardado cruzado com o que o parceiro pediu, o mesmo pelo qual o guarda
  a julga. A chave do parceiro não tem vínculo: 403. Não é montada para o
  staff.
- **Quem muda quem** (`mayChangeMember`), nesta ordem:
  1. quem não gere o time (membro abaixo de `admin`, staff
     `bevox_observer`) recebe 403 `FORBIDDEN`;
  2. **só um dono mexe num dono:** toda mudança num vínculo de papel
     `owner` (mudar, desligar, ligar, convidar, cancelar, reenviar) e
     toda mudança para o papel `owner` pedem um membro `owner`, a chave
     do parceiro, o sistema ou o staff `bevox_admin`; um membro `admin` e
     o staff `bevox_support` recebem `owner_only`;
  3. um `admin` gere o resto;
  4. **ninguém se desliga:** desligar o próprio vínculo é `self`.
- **O dono sempre tem o módulo `team`** (`ownerWithoutTeam`): a escrita do
  acesso de um vínculo que o deixaria com o papel efetivo `owner` e sem o
  módulo `team` no acesso efetivo é `owner_needs_team`, seja quem for o
  autor (membro, chave do parceiro, staff, linha de comando). Perguntam: a
  mudança de perfil ou de ajustes de um vínculo, a mudança de papel ou de
  módulos de um perfil (cada vínculo que o segue, em qualquer estado, com
  os ajustes dele; `details` leva o primeiro) e o convite, que é também o
  dono na criação de uma organização. Esconder partes do módulo não é
  tirar o módulo. Perfil que ninguém segue pode ser de dono sem o módulo:
  o que se recusa é dá-lo a alguém. O vínculo que já estava assim não é
  julgado enquanto o acesso dele não for escrito de novo: as outras
  escritas passam (função, estado, agenda) e o conserto é aceito. Com o
  último dono (abaixo), sempre há na organização quem possa gerir o time.
- **O último dono** (`wouldLeaveNoOwner`): desligar, cancelar e a mudança
  que tira o papel `owner` do último dono ativo é `last_owner`. Os donos
  ativos são contados sob **a trava do time**, uma trava consultiva da
  organização (`pg_advisory_xact_lock` de `team_owners|<id>`,
  `lockActiveOwners`), tomada depois da trava da linha do vínculo, para
  duas mudanças ao mesmo tempo não deixarem a organização sem dono. A
  contagem deixa de fora a pessoa de conta apagada, mesmo com o vínculo de
  dono ligado de novo: ela não gere nada. A regra em si não mudou. Quem sai
  apagando a própria conta não passa por esta recusa: a organização é
  desligada (seção 14).
- **Revisão** (`memberships.revision`): sobe um a cada escrita no vínculo
  (perfil, ajustes, função, estado) e a cada recálculo por um perfil.
  Toda mudança de estado sobe a revisão, por qualquer porta: o convite
  aceito pelo login ou pela porta do parceiro, e a conta apagada. Toda
  escrita num vínculo pela rota leva `base_revision`; se não for a atual,
  409 `TEAM_VERSION_CONFLICT` com `current_revision`
  (o formato do conflito da FAQ, com um código do time). Ligar a agenda
  não mexe na revisão: a ligação é a linha do profissional.
- **Mudar um vínculo** (`PATCH`): `profile` (chave da plataforma ou id de
  um perfil da organização), `adjustments` (o conjunto inteiro) e
  `business_function` (`null` apaga); o papel efetivo é calculado de novo.
  O perfil lido fica travado contra mudança até o commit. **Desligar e
  ligar** pedem só `base_revision`; vínculo `invited` é `not_invited` (um
  convite se cancela). A mudança que não muda nada não grava nada: nem
  revisão, nem evento.
- **Convidar** pela rota é o convite de sempre (seção acima), com
  `adjustments` opcionais e as regras conferidas na transação; reenviar e
  cancelar levam o motivo do staff.
- **Perfis de acesso da organização** (`profiles.ts`, parte
  `team.profiles`): a lista traz os perfis da plataforma primeiro, na
  ordem fixa, e os da organização por nome, cada um com a revisão,
  `platform` e `membership_count` (quantos vínculos da organização o
  seguem, em qualquer estado). Criar e mudar passam por
  `checkOrganizationProfile` (nome de 1 a 80 caracteres, um papel, módulos
  e partes do catálogo, cada módulo alcançado pelo papel; 400
  `INVALID_INPUT` com os problemas). Nome que outro perfil da organização
  tem, sem diferença de maiúsculas, é `name_taken`; perfil da plataforma
  não muda nem é apagado pela organização (`platform_profile`); perfil de
  outra organização ou desconhecido, 404. A mudança leva `base_revision`
  (409 `TEAM_VERSION_CONFLICT` com `current_revision` e `profile_id`).
  **Recálculo:** quando o papel ou os módulos mudam, na mesma transação, o
  papel efetivo de todo vínculo da organização que segue o perfil é
  calculado de novo com os ajustes dele, e a revisão de cada um sobe;
  renomear não toca vínculo. Deixar um desses vínculos como dono sem o
  módulo `team` é `owner_needs_team`. Tirar o papel `owner` do último dono
  ativo é `last_owner`, contado sob a trava do time. Perfil que toca um
  dono (o papel é ou vira `owner`, ou um vínculo `owner` o segue) pede quem
  mexe em dono (`owner_only`). Ordem das travas: os vínculos que seguem o
  perfil (por id), o perfil, depois a trava do time; mudar um vínculo e
  convidar seguram o perfil lido até o commit. **Apagar** só o perfil que
  nenhum vínculo segue (`profile_in_use`).
- **Ligação com a agenda** (parte `team.agenda`): `PUT …/professional`
  com `professional_id` liga o vínculo a um profissional da organização,
  e o profissional anterior do vínculo é desligado na mesma transação;
  `DELETE` desliga. Profissional de outra organização ou desconhecido:
  404; ligado a outro vínculo: `professional_linked`. Ligar o que já está
  ligado, ou desligar sem ligação, não grava nada. Só um dono muda a
  ligação de um dono. Travas: o vínculo, o profissional, depois o
  anterior. **`GET /professionals`** lista os profissionais da
  organização para a ligação, para a tela do time escolher um em vez de
  pedir o id: por nome (sem diferença de maiúsculas), cada um com
  `role_type`, `is_active`, `is_bookable` e o vínculo a que está ligado
  (`linked_membership_id`, nulo quando livre); `unlinked=true` traz só os
  livres. Sem página: uma organização tem poucos profissionais. **Nunca**
  leva e-mail nem telefone do profissional: não servem para ligar, e as
  respostas do time não alargam o que a pessoa de um parceiro vê. É uma
  leitura: sem trava, sem escrita, sem evento. No staff, os três papéis
  leem. As rotas próprias dos profissionais não mudam.
- **Recusas:** 409 `TEAM_INVALID_STATE` com `details.reason`
  (`TEAM_REFUSAL_REASONS`: `last_owner`, `owner_only`, `self`,
  `already_member`, `not_invited`, `profile_in_use`, `in_use`,
  `name_taken`, `platform_profile`, `professional_linked`,
  `owner_needs_team`; e `no_email` no reenvio), 403 `FORBIDDEN` para quem
  não gere o time, 409 `TEAM_VERSION_CONFLICT`, 404 para vínculo, perfil ou
  profissional que não é da organização. `details` leva só ids.
- **A busca do staff por uma pessoa** (`GET /api/v1/staff/people`,
  `people.staff.routes.ts`, rota da plataforma, fora dos dois montadores):
  pelo e-mail exato (sem diferença de maiúsculas) ou pelo id
  (`person_id`), exatamente um dos dois; responde a pessoa e os vínculos
  dela em todas as organizações, cada um com o acesso efetivo. Aberta aos
  três papéis de staff. **Nunca** busca por parte do e-mail nem pelo nome
  (sem pessoa, 404), nunca grava nada (nem evento de auditoria) e nunca
  leva o e-mail buscado a uma linha de log: a rota serializa o pedido sem
  a consulta, e o 404 não o leva.
- **Auditoria** (`writeAuditEvent`, `entity_type` `membership`):
  `team.member_updated` (antes e depois: perfil, ajustes, papel e
  função), `team.member_disabled` e `team.member_enabled` (o estado),
  `team.professional_linked` e `team.professional_unlinked` (o id do
  profissional), `team.member_account_deleted` (o estado e, em `after`, a
  origem da exclusão; autor `user` com o próprio vínculo quando a pessoa
  pediu, `system` nas outras origens); `entity_type` `access_profile`:
  `team.profile_created`,
  `team.profile_updated` (nome, papel e módulos do perfil, antes e
  depois, e `memberships_recomputed`) e `team.profile_deleted`. Mais os
  dos convites, o da porta do parceiro,
  `team.member_registered_by_partner` (o vínculo criado pela primeira
  entrada de uma pessoa pelo parceiro, com o parceiro como autor e o
  prefixo da chave), e o da criação pelo login,
  `team.member_registered_by_signup`. Só ids, os campos do acesso e do
  perfil e contagens: nunca nome, e-mail ou telefone de uma pessoa. O staff grava com
  `staff.` na frente da ação, o id do staff e o motivo.
- **Respostas:** a lista, o cartão e a busca do staff levam nome, e-mail e
  telefone: são os dados do time, lidos por quem o gere. Para a pessoa de
  conta apagada o nome é o valor reservado `account_deleted` (a tela mostra
  palavras próprias) e e-mail e telefone são nulos. As rotas do próprio
  login levam o nome e o e-mail da própria pessoa, a ela mesma. A rota
  antiga `GET …/users` leva o nome e o e-mail de todos os vínculos e por
  isso pede o que a lista do time pede: o papel `admin` e o módulo `team`.
  Nada além delas (log, erro, evento) os leva. A lista dos
  profissionais não é o time: leva só o nome do profissional, nunca o
  e-mail nem o telefone dele.
- **Contrato:** OpenAPI 1.33.0, componentes `Team*` (e `TeamStaff*`, com
  `reason`) e `StaffPerson*`, nos dois prefixos, e `Me*`, das rotas do
  próprio login (`MeDeletion*` para apagar a conta). `test/unit/openapi-team-contract.test.ts` lê `TEAM_ROUTES` e
  `test/unit/openapi-me-contract.test.ts`, `ME_ROUTES`. `GET
  …/users` está marcada como obsoleta (`deprecated`): use
  `GET …/team/members`; ela responde os campos de sempre, só ao login, com
  o papel e o módulo daquela lista.

## 17. Aprovações: decidir uma resposta

Uma resposta que a IA preparou e que espera uma pessoa (execução em
`waiting_approval`) é decidida por três ações: aprovar (o texto da IA é
enviado como está), editar (outro texto é enviado no lugar) e rejeitar
(nada é enviado). As regras moram num lugar só,
`src/modules/approvals/decide.ts`, e por ali passam as três linhas das
aprovações (`decide.route-lines.ts`: `POST …/approvals/:id/approve`,
`/edit` e `/reject`) e as rotas antigas por execução
(`…/executions/:id/approve|edit|reject`, `src/modules/executions/`), que
continuam com os corpos e as respostas de sempre.

- **Uma decisão de cada vez.** A decisão segura a linha da execução do
  primeiro ao último passo, numa transação (`withAnswerLock`,
  `FOR NO KEY UPDATE NOWAIT`): quem chega em segundo recebe na hora 409
  `APPROVAL_BEING_DECIDED`, e a trava some no instante em que quem a
  segura termina ou morre. Não é `FOR UPDATE`: as linhas que só apontam
  para a execução (um evento de auditoria, um rastro) continuam sendo
  gravadas pelas outras conexões que a própria decisão usa enquanto segura
  a trava. A varredura de vencimento pula a resposta que está sendo
  decidida (`SKIP LOCKED`).
- **Os passos de um envio**, nesta ordem, cada um parando com nada
  enviado: a resposta ainda espera (pelo estado e pelo relógio: passada a
  hora, é vencida, com ou sem varredura); nada dela chegou ao canal ainda
  e nenhuma tentativa pode estar rodando no gateway; a conversa ainda é da
  IA; o cliente não escreveu depois da última mensagem que a pessoa viu
  (`last_seen_message_id`; as rotas antigas não sabem disso e não são
  perguntadas); a mensagem pode sair (texto, número, canal conectado,
  dentro das 24 horas do WhatsApp, com um minuto de margem), perguntado
  **antes** de marcar qualquer coisa; se uma tentativa anterior pode ter
  chegado, a pessoa foi avisada (abaixo); as ações da resposta são feitas, a
  menos que a pessoa as deixe de fora (`actions: "skip"`), e qualquer uma
  que não foi feita segura o envio (`approvalHold`); a mensagem é enviada;
  o estado, a soltura da conversa e o registro de quem decidiu são
  gravados juntos, na transação da trava.
- **Uma tentativa por toque.** O envio de uma aprovação não repete
  sozinho uma falha que pode ter entregado a mensagem
  (`retryOn: "not_sent_only"` em `deliverToChannel`): só o limite de
  pedidos do próprio gateway é tentado de novo. O gateway guarda a chave
  de uma mensagem só quando ela termina, então um segundo pedido com a
  mesma chave enquanto o primeiro ainda roda entregaria a mensagem duas
  vezes. A IA respondendo sozinha continua com as tentativas de sempre.
- **Gateway que não confirma:** 502 `UPSTREAM_UNAVAILABLE`, nada é
  gravado como enviado e a resposta continua esperando. Quando não veio
  palavra nenhuma do gateway (tempo esgotado, conexão cortada), a
  tentativa fica em dúvida: toda decisão daquela resposta recebe
  `APPROVAL_BEING_DECIDED` com `details.retry_after_seconds` até o gateway
  não poder mais estar rodando o pedido (`sendInDoubtUntil`). A tentativa
  é gravada antes de o gateway ser chamado (`execution.send_attempted`),
  então a dúvida vale também quando o pedido que a fez morreu no caminho.
- **Nenhum segundo envio às cegas.** Com uma tentativa não confirmada, a
  decisão só envia quando diz que a pessoa foi avisada de que o cliente pode
  já ter a mensagem (`send_unconfirmed_seen`); senão, 409
  `APPROVAL_SEND_UNCONFIRMED`, julgado sob a trava e antes de qualquer ação.
  As rotas antigas não têm como dizer isso e nunca reenviam nesse caso.
- **Canal que recusa:** a resposta termina (`error`, com a marca
  `not_delivered`) e a conversa passa para a fila de pessoas, na mesma
  transação. A recusa fala só daquela tentativa: a dúvida de uma anterior
  continua na nota (`result_payload.sending`), na leitura, na resposta da
  decisão e no motivo da passagem (`send_unconfirmed`, `delivery_unconfirmed`).
- **De quem é o texto.** Resposta aprovada como estava é da IA; editada, é de
  quem editou: a mensagem é gravada com o vínculo dessa pessoa e com a
  execução (`editedAnswerSender`), e assim aparece nas duas áreas e no
  histórico da IA. A editada antes disso é reconhecida pelo evento
  `execution.edited` (`editOfAnswer`).
- **Enviada e não gravada.** Entre o envio e a gravação a mensagem já
  está com o cliente e a resposta ainda diz que espera. O que a própria
  entrega grava logo depois de o gateway aceitar (o evento
  `metaapi.send.success`, ou a mensagem na conversa) é a prova: a próxima
  decisão daquela resposta, ou a varredura de vencimento
  (`settleSentAnswers`, antes de vencer qualquer coisa), completa o
  registro como enviada, por quem tinha pedido, e nada é enviado de novo.
  O mesmo quando o gateway responde que a chave daquela resposta já foi
  usada com outro texto (`IDEMPOTENCY_CONFLICT`): a mensagem foi entregue
  antes, com aquele texto; nunca é "o canal recusou".
- **A marca da decisão** (`decision-record.ts`): em `result_payload`, sob
  `decision`, o que foi decidido, como terminou, quando e quem, pelo id
  que a auditoria usa (o vínculo do login ou a pessoa de um parceiro),
  nunca um nome e nunca o id do login. É o que distingue uma resposta que
  uma pessoa aprovou (`done` com a marca) de uma que a IA enviou sozinha
  (`done` sem ela). `completed_at` não é escrito por uma decisão: continua
  dizendo desde quando a resposta esperava. As ações feitas ficam em
  `result_payload.proposal_execution` mesmo quando a mensagem não saiu.
- **Auditoria** (`entity_type` `execution`, com o autor da decisão):
  `execution.approved`, `execution.edited` (diz que foi editada, nunca o
  texto) e `execution.rejected` (o código do motivo; o detalhe livre vai
  para `reason_text`), mais `execution.send_attempted`. Só ids e códigos.
- **Dinheiro:** aprovar ou editar uma resposta que cobra ou reembolsa pede
  `admin`. Rejeitar, não.
- **Quantos envios ao mesmo tempo:** cada envio segura uma conexão do
  conjunto enquanto o gateway trabalha, e usa uma segunda para as próprias
  leituras. Um processo segura no máximo `MAX_SENDS_IN_FLIGHT` (6); o
  seguinte recebe 429 com `Retry-After`.
- **Para onde vai a resposta** (`findExecutionDeliveryContext`): para o
  número de onde o cliente escreveu (o do canal da conversa); sem ele, o
  do canal principal do cliente naquele provedor; só sem nenhum dos dois,
  o telefone digitado na ficha. Vale também para a IA respondendo
  sozinha.
- **`then: "take"`** (a pessoa responde no lugar da IA) pede também o
  módulo `conversations`. A rejeição e a conversa no nome de quem rejeitou
  são a mesma transação (`takeConversation`, seção 18): nunca uma sem a
  outra. O que o cliente escreveu nesse meio tempo fica para a pessoa, e a
  IA não é chamada. Conversa que já está no nome de outra pessoa continua
  com ela.
- **Texto:** nenhuma resposta de escrita, evento, erro ou linha de log
  leva texto de mensagem, nome ou telefone.

## 18. Conversas: escrever como pessoa e devolver para a IA

Duas escritas de uma conversa que está com a equipe, em
`src/modules/conversations/`: a mensagem que uma pessoa escreve ao cliente
(`reply.ts`, `POST …/conversations/:id/messages`) e a conversa que volta para
a IA (`owner.ts`, `POST …/conversations/:id/return-to-ai`). Quem tem a
conversa muda só em `owner.ts`, e nas ações de staff.

- **Uma mensagem digitada uma vez chega uma vez, ou a pessoa ouve que
  ninguém sabe.** A tela dá um nome a cada texto (`client_message_id`) e o
  repete em toda tentativa. A chave no gateway é esse nome dentro da
  conversa (`buildPersonMessageKey`), com prefixo próprio: um nome escolhido
  por uma tela nunca é a chave de uma resposta da IA. **Mensagem já gravada
  com esse nome é a resposta, antes de qualquer outra conferência:** senão a
  repetição de uma mensagem que chegou seria recusada como "chegou mensagem"
  por ela mesma.
- **O envio é o mesmo das aprovações** (`src/modules/executions/seams.ts`:
  `deliverToChannel` para uma resposta, `deliverPersonMessage` para uma
  pessoa), com uma tentativa por toque. A tentativa é gravada antes de sair
  (`conversation.send_attempted`), e o fim dela é o que a entrega grava
  (`metaapi_send`, com o id da tentativa, nunca o nome que a tela deu). O
  tempo em dúvida é o de `sendInDoubtUntil`. Do que o gateway responde a uma
  mensagem de pessoa só o código é guardado.
- **Nenhuma trava fica aberta durante o envio.** A trava é da linha da
  conversa (`lockConversation`), por milissegundos: uma transação julga e
  grava a tentativa, o envio acontece sem conexão presa, outra transação
  grava quem ficou com a conversa. O que segura uma segunda escrita é a
  tentativa sem fim gravado: ela espera até `PATIENCE_MS` e depois recebe
  429 (`conversation_writes`), ou 502 quando é a mesma mensagem.
- **A dúvida aparece para quem abre a conversa** (`in-doubt.ts`), colega ou
  quem escreveu e recarregou a página: `unconfirmed_messages` diz de quem é,
  desde quando e até quando a tentativa ainda pode estar rodando, para toda
  mensagem do último dia que o cliente pode ter e a conversa não mostra. O
  texto não: ele não é guardado em lugar nenhum antes de o gateway aceitar.
- **Enviada e não gravada:** a próxima tentativa da mesma mensagem acha a
  mensagem, ou o fim da tentativa, e completa o registro em nome de quem a
  enviou. Nada é enviado de novo. A que está na conversa e ninguém repete é
  completada pela varredura dos tempos esgotados (`completeLeftReplies`).
- **Quem tem a conversa.** A primeira mensagem de uma pessoa põe a conversa
  no nome dela (`current_owner_id` é o vínculo); um colega pode escrever, e a
  conversa continua com a primeira. **Dono e estado são gravados no mesmo
  comando, sempre:** a lista e a contagem acham uma conversa da equipe pelos
  dois. Se o staff deu a conversa à IA enquanto a mensagem saía, ela fica com
  a IA, e a resposta diz.
- **Devolver** não chama ninguém. O evento `conversation.returned_to_ai`
  guarda a última mensagem que a pessoa viu (`last_seen_message_id`), e o
  corte não despacha uma janela em que o cliente não escreveu nada depois
  dela (`nothingNewSinceReturn`; janela `skipped_returned`). A devolução feita
  pelo staff não guarda mensagem nenhuma e continua como era.
- **A IA nunca fala numa conversa que está com uma pessoa.** O corte não
  despacha, e a resposta autônoma que termina depois de a equipe assumir não
  é enviada nem executa nada (`resolveComplete`, `conversation_with_people`).
  Uma execução que pede uma pessoa ou falha depois disso também não tira a
  conversa de quem a tem: o resultado dela diz `skipped_owner` e guarda o
  motivo, e a auditoria não registra uma passagem que não houve.
- **O que a IA lê depois** (`dispatch-history.ts`): cada mensagem escrita por
  uma pessoa vem depois de um evento `system` que diz isso, porque o contrato
  tem um papel só para toda resposta enviada. Uma mensagem de pessoa, ou uma
  resposta da IA, que ninguém sabe se chegou não está entre as mensagens: um
  evento diz isso no lugar em que foi enviada. O despacho nunca passa de
  `DISPATCH_MESSAGES_MAX` entradas.
- **Auditoria** (`entity_type` `conversation`): `conversation.person_replied`,
  `conversation.taken_by_person`, `conversation.returned_to_ai` e
  `conversation.send_attempted`. Só ids e códigos.

## 19. Completar uma execução: uma resposta da IA é uma mensagem

O `/complete` do harness é feito em `src/modules/executions/completion.ts`
(quem faz e que é feito uma vez), `completion.repository.ts` (o que grava) e
`complete-service.ts` (o que a resposta vira). O harness desiste dele depois
de 10 segundos e roda tudo de novo; um gateway lento demora mais do que isso.

- **O primeiro `/complete` toma a execução** (`takeCompletion`: de uma rodada
  em curso para `completing`) e grava, no mesmo comando, o que o harness disse
  e a posse dele (`result_payload.completion.claim`). Todo comando seguinte
  pede essa posse. Outro `/complete`, com qualquer texto, não faz nada: 409
  enquanto o primeiro está em curso, 200 com o estado depois.
- **A tentativa é gravada antes de sair** (`recordSendTry`, o mesmo
  `execution.send_attempted` das aprovações, aqui sem autor), uma por
  execução, com a linha travada: só quem tem a posse, e só a primeira vez.
  Nenhuma conexão fica presa durante o envio.
- **O desfecho é uma transação** (`finishCompletion`): estado, resultado,
  evento e soltura da conversa.
- **Processo que morre no meio:** a varredura dos tempos esgotados (processo
  de workers, a cada 2 minutos) toma a execução parada há mais de
  `COMPLETION_LEASE_SECONDS` (120) e a termina (`finishInterruptedCompletions`).
  Sem tentativa gravada, faz o que faltava com o que estava guardado, o envio
  inclusive. Com tentativa, nunca envia: a prova da entrega
  (`readSendEvidence`) a completa como enviada; sem prova, ela termina em
  `error` (`delivery_failed`, `delivery_unconfirmed`) e a conversa vai para a
  equipe. A que falha três vezes também vai (`completion_interrupted`). A que
  a equipe trocou por outra execução termina calada (`completion_replaced`).
- **Por que a equipe recebe a conversa:** `delivery_failed` só quando nenhuma
  tentativa pode ter chegado; senão `delivery_unconfirmed`, que a lista de
  conversas chama de `send_unconfirmed`. Vale a pior das tentativas de um
  envio, não a última (`send_unconfirmed` no resultado de `deliverToChannel` e
  no evento `metaapi.send.error`).
- **Conversa que ficou presa** a uma execução terminada, e mensagem que chegou
  nesse meio tempo e ninguém despachou: `settleLeftConversations`
  (`src/modules/orchestration/leftovers.ts`), no mesmo job.
- **Quantas vezes o servidor insiste** numa resposta que a IA envia sozinha
  está num lugar só, `ALONE_SEND_RETRY` (`alone-send.ts`). Hoje `any`: até
  quatro tentativas, que podem entregar até quatro cópias quando o gateway
  entrega e não confirma. Os dois valores têm teste
  (`test/integration/alone-sends-once.test.ts`).
