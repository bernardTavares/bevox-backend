---
name: backend-harness-contract
glob: "{src/modules/executions/**,src/integration/**,src/modules/orchestration/**}"
description: 4 callbacks harness→backend + X-Execution-Token + payload BullMQ.
priority: 1
---

# Regra: contrato backend↔harness

Fonte canon: ADR-019 (harness, organization_id-native), PRD harness §callbacks, skill `bevox-agent-harness-consumer` (plugin).

## Direção do dispatch

Backend → enfileira job BullMQ → harness consome → processa → callbacks para backend.

## Payload BullMQ (backend dispatch)

Schema em `src/integration/harness-dispatch.schema.ts`. Campos obrigatórios:

- `execution_id: string` (UUIDv7)
- `execution_token: string` (token efêmero; backend valida em callbacks via `X-Execution-Token`)
- `organization_id: string` (UUID; ADR-021 canon)
- `execution_mode: "manual_assisted" | "copilot" | "autonomous_supervised"` (ADR-006). O despacho nunca escreve `autonomous_supervised` (`modeForHarness`): nele as ferramentas de agenda do harness marcam sozinhas e o `/complete` não diz nada. A execução guarda o modo do negócio, e é por ele que `resolveComplete` decide o que espera uma pessoa
- `messages: Array<...>` (histórico recente, em ordem). `role`: `user` = fala do
  cliente; `assistant` = resposta enviada; `system` = evento da conversa (foi
  para a equipe humana, uma pessoa assumiu, voltou para a IA; e, antes de cada
  resposta escrita por uma pessoa da equipe, que foi ela quem a escreveu),
  montado por `buildDispatchMessages` a partir da auditoria da conversa e de
  quem gravou cada mensagem (`modules/orchestration/dispatch-history.ts`). No
  máximo 100 entradas, os eventos incluídos
- `agent_config: { system_prompt, default_model?, agents?, routing? }`. `agents`
  (perfis da organização) e `routing` (cada intenção, ou `default`, para um
  perfil ou para `human`) são do contrato 1.1.0, opcionais e sempre enviados
  juntos; validados por `checkAgentProfiles` (`integration/agent-profiles.schema.ts`)
  e montados por `getAgentDispatchConfig` (`modules/orchestration/agent-profiles.ts`)
- `skills: string[]` (allowlist plana de tool names — PERM-05)
- `account_denied_tools: string[]` (blacklist plana — opcional)

## 4 callbacks que backend EXPÕE

Endpoints em `src/modules/executions/routes.ts`:

| Endpoint | Quando | Body |
|---|---|---|
| `POST /v1/executions/:id/status` (PATCH aceito como alias) | mudança de status (running/paused/cancelled/dead_letter) | `{ status, attempt?, failedReason? }` |
| `POST /v1/executions/:id/traces` | passos da execução (classificação, busca, modelo, ferramenta, desfecho) | `{ traces: TraceEntry[] }` (até 100) |
| `POST /v1/executions/:id/stream` | streaming de tokens LLM | `{ chunk }` |
| `POST /v1/executions/:id/complete` | desfecho terminal | `{ result, proposals?, strategy }` |

Todos validam header `X-Execution-Token`. Token inválido → 401.

## Idempotency

- Backend persiste `Idempotency-Key` em status changes e completions
- harness deriva key via sha256 (ADR-015)
- Dead-letter authoritativa: `executions.status = 'dead_letter'` setada por `worker.on('failed')` na tentativa final (não confundir com `sendComplete(strategy:'failed')` que é semântica diferente)

## Breaking changes

Mudança em campo obrigatório do payload ou shape de callback = breaking → bump major + ADR no canon (`30_adr/_shared/` ou `30_adr/bevox-harness/`).

## Contrato vendorizado

- `openapi/vendor/agent-harness-v1.yaml` é cópia byte a byte do OpenAPI do harness. Não editar aqui: a mudança começa no repositório do harness; depois `cp` + `pnpm openapi:harness-types`.
- `src/types/harness-contract.ts` é gerado dessa cópia.
- `test/unit/harness-contract-types.test.ts` quebra o `pnpm typecheck` quando os schemas Zod dos callbacks divergem do contrato (enum de `strategy`, `handoff_reason`, `idempotency_key` das propostas) e quando `AgentProfileSchema` diverge de `AgentProfile` e `Intent` (contrato 1.1.0).
- O mesmo teste cobre `TraceEntry` e o corpo de `/status` (contrato 1.2.0): campo, limite ou valor de `type` que divirja quebra o `pnpm typecheck`.
- `/traces` (1.2.0): cada entrada é julgada sozinha (`src/integration/harness-traces.ts`). Fora do formato, acima de 16 KB ou que o banco não guarda → recusada e contada em `executions.rejected_trace_count`; as demais do lote são guardadas. Teto de 500 por execução. Uma entrada é identificada por tentativa e passo: reenvio não duplica nem conta como recusa. Resposta `{ accepted, rejected }`. Nada de uma entrada vai para o log. O token da execução continua valendo só para `/traces` por `TRACE_GRACE_AFTER_END_MINUTES` (10) depois do fim (`COALESCE(completed_at, updated_at)`); os outros callbacks recusam com 401 o token de uma execução encerrada, fora o `dead_letter` de `/status` e o `/complete`, que responde 200 com o estado em que ela terminou e não faz nada.
- `/status` com `running` abre uma tentativa em `execution_attempts` (`attempt` do contrato 1.2.0, ou numerada pelo backend para um harness 1.1.0); o desfecho da execução a encerra (`src/modules/executions/attempts.ts`). Registrar tentativa é melhor esforço: nunca muda a resposta do callback.
- **Um `/complete` por execução** (`CLAUDE.md` §19). O harness desiste de um `/complete` depois de 10 s e roda o job inteiro de novo. O que cada resposta causa nele: 200 no `/complete` encerra o job; qualquer outra o faz voltar mais tarde, com espera crescente; 409 em `/status` `running` o faz voltar **sem chamar modelo nenhum**. Por isso `running` e `paused` só valem para uma execução cuja rodada não terminou (`STATUS_MAY_FOLLOW`), e nunca a tiram de `completing`, `waiting_approval`, `rejected`, `expired` ou `timeout`. Esgotadas as tentativas ele manda `dead_letter`, que também não passa por cima de uma resposta.
- Batimento (1.2.0): cada instância viva do harness grava `harness:heartbeat:<instance_id>` (JSON `HarnessHeartbeat`, a cada 15 s, validade 45 s) e entra no sorted set `harness:heartbeat:index`; viva = a chave existe (id no índice sem chave = instância parada). Lido por `src/integration/harness-heartbeat.ts` (índice + um `MGET`, nunca `KEYS` nem `SCAN`) para `GET /api/v1/staff/harness-health`.
- `/complete`: nove valores de `strategy` (`direct`, `react`, `plan-execute`, `rewoo`, `workflow`, `request-human`, `failed`, `aborted_timeout`, `aborted_cost`) e `handoff_reason` opcional (até 500 caracteres) com `request-human`.
- `/complete` (1.3.0): `knowledge_gaps` opcional, até 5 buscas na base que não acharam nada (`mode`, `query` de 1 a 1000 caracteres, `best_score` número ou nulo). `parseKnowledgeGaps` nunca lança: lista fora do formato vira vazia e item inválido é descartado; o campo jamais faz o callback responder erro. O texto é fala de cliente: vai só para `faq_unanswered`, nunca para `result_payload`, auditoria ou log. `handoff_reason` ganha o valor fixo `sensitive_topic` (uma busca achou item sensível; `response_text` vazia).
- Filas de conhecimento (1.3.0, não são rota HTTP): `KnowledgeRequest` e `KnowledgeResult`, espelhados em Zod em `src/integration/knowledge-messages.schema.ts` e conferidos contra o contrato pelo mesmo teste de tipos. O backend produz os pedidos e consome os resultados; a regra de quem manda o quê e quando está em `CLAUDE.md` §15 e na regra `backend-workers`.
- Tarefas que chamam um modelo (1.4.0, pelas mesmas filas): os pedidos `ai.suggest_answer`, `ai.validate` e `ai.triage`, os três resultados, `usage` no envelope do resultado (tokens, modelo, custo estimado) e os códigos `llm_failed` e `llm_invalid_output`, todos espelhados em Zod no mesmo arquivo e conferidos pelo teste de tipos. Os resultados `ai.*` são abertos no contrato: quem consome ignora a chave que não conhece. Um harness 1.3.0 não responde a esses pedidos; o prazo do backend os encerra.
- Tarefas longas (1.5.0): os pedidos `ai.generate_questions` e `ai.evaluate` (modos `full` e `review`; o de revisão leva `changes`, até 50 alterações que o harness põe por cima do publicado em memória) e os dois resultados, espelhados em Zod no mesmo arquivo e conferidos pelo teste de tipos. Viajam numa terceira fila, `bevox.knowledge.batch`; os resultados voltam pela fila de resultados. O resultado de uma rodada traz, por pergunta, `evaluated`, `outcome`, `handoff_cause`, `passed`, `judged`, `reason`, `answer`, `retrieved_item_ids`, `reference_retrieved` e `best_score`; numa rodada de revisão, `evaluated: false` quer dizer que nada mudou para a pergunta. Um harness 1.4.0 não lê a fila longa: o prazo do backend encerra o pedido.
- Auditor da base (1.6.0): os pedidos `ai.audit` (o relatório; viaja na fila longa, com os publicados só por id e versão e os itens em revisão com o texto) e `ai.audit_chat` (uma mensagem; fila de pedidos, com o histórico e os itens indicados), os dois resultados e o achado (`type`, `severity`, `items` com a versão lida, `explanation`, `fix` nulo, `rewrite` ou `merge`), espelhados em Zod no mesmo arquivo e conferidos pelo teste de tipos. O contrato deixa abertos os dois resultados, o achado e a correção: quem lê ignora a chave que não conhece em cada um desses níveis (`readAuditResult`, `readAuditChatResult`). Um harness 1.5.0 não conhece os dois tipos: o prazo do backend encerra o pedido.
- A versão esperada do harness (`HARNESS_CONTRACT_VERSION`) é 1.6.0: uma instância em versão anterior aparece com `contract_matches: false` na saúde do harness.

## Propostas da agenda (o que o backend lê de `proposals[].params`)

O harness não confere os parâmetros de uma proposta: nos modos de aprovação a ferramenta devolve o que o modelo escreveu. O backend lê só os nomes abaixo (`src/modules/calendar/seam-context.ts`, `readAgendaAction`) e nunca completa o que falta.

| Ação | Nomes do harness | Nomes anteriores, ainda lidos |
|---|---|---|
| `create-appointment` | `service_id`, `member_id` (opcional), `date`, `start_time` | `professional_id`, `start_at` |
| `reschedule-appointment` | `appointment_id`, `new_date`, `new_start_time` | `professional_id`, `start_at` |
| `cancel-appointment` | `appointment_id` | |

- Formatos: dia `YYYY-MM-DD` e hora `HH:MM`, no relógio do negócio; `start_at` é um instante ISO 8601 com o deslocamento, em minuto cheio. Serviço, profissional, dia ou hora em outro formato, ou que não é do negócio, é um problema com nome fixo (`AGENDA_PROBLEMS`) e a ação não é feita. Com as duas formas de dizer o horário, as duas têm de dizer o mesmo.
- Nunca lidos: `calendar_id` (o calendário é o do negócio), `customer_name` e `customer_phone` (o cliente é o da conversa, e o telefone é o número de onde a conversa foi escrita, o do canal dela) e `reason`.
- O agendamento de um reagendamento ou de um cancelamento tem de ser do cliente da conversa. Qualquer outro id responde igual a um que não existe.
- A chave da proposta (`idempotency_key`) fica no agendamento que ela cria, também no de um reagendamento: a mesma proposta feita de novo responde o mesmo agendamento e não grava nada.
- As ações de agenda de uma resposta são lidas todas antes de qualquer uma rodar: uma que não pode ser feita impede as outras. Depois da primeira que não foi feita, as seguintes não são tentadas.
- Cada resultado de `executeProposals` leva `status` e, quando não é sucesso, `reason` em palavras fixas (`ProposalFailureReason`). Quem envia a resposta pergunta antes a `approvalHold` (`src/modules/approvals/actions.ts`): qualquer ação que não foi feita segura o envio.
- Mudar um nome de parâmetro numa ferramenta do harness muda este leitor e a cópia de teste `test/fixtures/harness-agenda-proposals.ts` na mesma entrega.
- `waitlist-add` (`src/modules/calendar/waitlist/seam-tool.ts`): `calendar_id`, `service_id` e `professional_id` têm de ser do negócio (ativos; o serviço, um que aceita lista de espera). Um id de outro negócio responde igual a um que não existe: a ação não é feita e nada é gravado. O cliente da entrada é o da conversa da resposta, com o nome da ficha e o número de onde a conversa foi escrita; `customer_id`, `customer_name`, `customer_phone` e `customer_email` da proposta não são lidos.
