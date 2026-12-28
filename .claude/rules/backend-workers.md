---
name: backend-workers
glob: "src/queue/**"
description: BullMQ workers. Idempotency, retries, observabilidade.
priority: 1
---

# Regra: BullMQ workers

## Idempotency

- Dedup key content-derived: `sha256(execution_id : step_index : tool_name : canonical(params))` (ADR-015)
- Nunca UUID aleatório como dedup key
- Worker valida via Zod no entry; payload Zod-inválido lança `UnprocessablePayloadError` (NÃO retorna silenciosamente)

## Retries

- Backoff exponencial; máx 7 tentativas para transientes (alinhado com harness)
- Não-retryable: `UnprocessablePayloadError`, ceiling de custo, cancel explícito
- Final attempt falha → handler escreve `status='dead_letter'` na tabela authoritativa do backend (NÃO fila BullMQ dedicada)

## Observabilidade

- Pino structured logs (`logger.info`, `logger.warn`, `logger.error`); nunca `console.log`
- Redact de PII (mensagens, telefones, emails) via `pino` redact patterns no logger global
- OpenTelemetry spans por job; metric counters em `src/shared/metrics.ts`
- Errors em job final-attempt → `logger.error` (level 50), não `fatal`

## Varredura de alertas

- Fila `bevox.alerts.evaluate`, job repetido pelo cron `ALERT_EVALUATION_CRON` (padrão: a cada minuto). A agenda é registrada com `upsertJobScheduler` e identificador fixo: mudar o cron troca a agenda, sem deixar a antiga rodando junto.
- `runAlertEvaluation` (`src/modules/alerts/evaluator.ts`), nesta ordem: observar as condições fora de transação; decidir e gravar numa transação que começa com `pg_try_advisory_xact_lock(0x4256, 0x0003)` (sem a trava, sai sem gravar); publicar `alert.opened` e `alert.resolved` em `realtime:staff`; tentar de novo os envios que falharam; enviar os avisos novos.
- Um aviso tem no máximo uma tentativa por avaliação e três no total; cada tentativa é uma linha em `alert_deliveries`.
- Condição que não pôde ser lida (saúde do harness indisponível) não abre nem fecha nada: a regra é pulada naquela avaliação, com log `warn`.
- Falha de envio ou de publicação nunca interrompe a avaliação. O log leva ids, tipo da regra, canal e o código curto do erro; nunca token, segredo, URL ou nome de organização.
- Todo horário gravado ou comparado vem do relógio injetado (`deps.now()`), não do relógio do banco.

## Filas de conhecimento e varredura da FAQ

- `bevox.knowledge.results` (nome em `KNOWLEDGE_RESULTS_QUEUE_NAME`): o worker chama `handleKnowledgeResult` com concorrência 1. Resultado velho (o `request_id` não é o do item) ou fora do formato **conclui** o job, sem nova tentativa; só erro inesperado (banco fora) falha o job para o BullMQ tentar de novo. O erro relançado leva só a classe e o código do original: o texto de um erro de banco pode carregar parâmetros.
- `bevox.faq.sweep`: agenda de id fixo `faq-sweep`, a cada 60 s, handler `handleFaqSweep` → `runFaqSweep(new Date())`. Lotes com `FOR UPDATE SKIP LOCKED`, para dois processos de worker não reenviarem o mesmo item.
- O backend **produz** em `bevox.knowledge.requests` (`getKnowledgeRequestsQueue()` em `src/lib/queues.ts`): 3 tentativas, espera exponencial a partir de 5 s, 1 h de retenção no sucesso e 24 h na falha; `index.reconcile` vai com 1 tentativa. O `jobId` é o id do pedido.
- Um `reconcile` confirmado (`done`) dispara um segundo envio dos itens da organização, registrado em `info` com ids e contagem. Não acontece em `reconcile` com falha nem com `FAQ_INDEX_ENABLED=false`.
- Os resultados dos tipos `ai.*` (contrato 1.4.0) chegam pela mesma fila: `applyIndexResult` os entrega a `applyAiResult` (`src/modules/faq/ai-requests.ts`). Todo desfecho conclui o job (aplicado, desconhecido, já fechado); só erro inesperado o faz tentar de novo.
- O backend também produz os pedidos `ai.*` em `bevox.knowledge.requests`: sugerir e validar com 2 tentativas e 1 h de retenção no sucesso e na falha; `ai.triage` com 3 tentativas, **apagado ao terminar** e 1 h na falha, porque leva fala de cliente (`KNOWLEDGE_AI_REQUEST_JOB_OPTIONS` e `KNOWLEDGE_AI_TRIAGE_JOB_OPTIONS` em `src/lib/queues.ts`).
- Tarefas longas (contrato 1.5.0): `ai.generate_questions` e `ai.evaluate` são produzidos em `bevox.knowledge.batch` (`getKnowledgeBatchQueue()`, nome em `KNOWLEDGE_BATCH_QUEUE_NAME`), com **uma tentativa** e 1 h de retenção no sucesso e na falha (`KNOWLEDGE_BATCH_REQUEST_JOB_OPTIONS`): repetir a tarefa pagaria todas as chamadas de novo. O job leva conteúdo da organização (respostas, referências, o texto do agente). Os resultados chegam pela fila de resultados de sempre e passam por `applyAiResult`: o de uma rodada é conferido contra a rodada antes de fechar o pedido, e o de uma geração que inseriu pergunta dispara, depois do commit, o pedido de uma rodada completa.
- Auditor (contrato 1.6.0): `ai.audit` é produzido na fila longa, com as opções das tarefas longas (uma tentativa); `ai.audit_chat`, na fila de pedidos, com as opções dos pedidos curtos que uma pessoa faz. Os dois jobs levam conteúdo da organização (itens em revisão; mensagens). Os resultados passam por `applyAiResult`: o de um relatório é conferido (`checkAuditResult`) e aplicado na transação que fecha o pedido, sob a trava da FAQ da organização e com os itens trancados em ordem de id; o de uma mensagem grava a resposta e, se houver, a proposta como achado. O prazo é o da linha do pedido (`FAQ_AI_AUDIT_TIMEOUT_SECONDS` no relatório, `FAQ_AI_REQUEST_TIMEOUT_SECONDS` na mensagem).
- Aplicar e mesclar um achado disparam a rodada de revisão da alteração criada, depois do commit, como um envio para revisão.
- Uma rodada de revisão é pedida depois do commit de um envio para revisão, fora da transação do item (`startReviewRounds`, `src/modules/faq/evaluation-review.ts`): nunca lança, e o que der errado é uma linha de log com ids, contagem, classe e código do erro.
- O prazo dos dois tipos é o da linha do pedido (`FAQ_AI_GENERATE_TIMEOUT_SECONDS`, `FAQ_AI_EVALUATION_TIMEOUT_SECONDS`): o mesmo passo da varredura os fecha com `timeout`.
- Passos da varredura, nesta ordem: apagar o texto das buscas vencidas; fechar com `timeout` os pedidos de IA além do prazo; reenviar a sincronização pendente; começar uma triagem para cada organização que tem busca esperando e nenhuma em andamento. O resultado traz `resent`, `failed`, `erased`, `ai_timed_out` e `triage_started`.
- Nenhuma linha de log desses handlers leva pergunta, resposta, palavra-gatilho, categoria, texto de busca, sugestão ou explicação do modelo, nem pergunta de teste, resposta da IA numa rodada ou frase do juiz, nem explicação ou correção de um achado, mensagem ou resposta da conversa com o auditor. Só ids, tipo, estado, desfecho, contagens, tokens e código.

## Varredura de contas apagadas

- Fila `bevox.accounts.sweep`: agenda de id fixo `accounts-sweep`, a cada 60 s, handler `handleAccountSweep` → `runAccountSweep(new Date())` (`src/modules/team/account-sweep.ts`; `CLAUDE.md` §16, "Apagar a conta"). Os jobs não levam nada.
- Passos, nesta ordem: (1) um lote de até `ACCOUNT_PROVIDER_BATCH_SIZE` contas apagadas cujo login ainda não foi apagado no Clerk, numa transação, com `FOR UPDATE SKIP LOCKED` e as tentadas há mais tempo primeiro; cada uma é pedida uma vez (`DELETE /v1/users/{id}`; 2xx e 404 são sucesso, gravado na mesma transação); a que falha vai para o fim da fila (`deferProviderDeletion`); (2) 30 dias depois da confirmação do provedor (`ACCOUNT_PURGE_AFTER_DAYS`, pelo relógio da rodada), em lotes de `ACCOUNT_PURGE_BATCH_SIZE`: a pessoa para a qual **nenhum vínculo aponta** é apagada de vez (`purgeDeletedPeople`), depois as outras perdem o id do login (`releaseDeletedLogins`) e ficam na tabela; (3) as contas que esperam o provedor há mais de uma hora são contadas, com log `warn`.
- Clerk fora, lento, com 5xx ou pedindo pausa interrompe o lote do passo 1; a recusa de um login só (4xx) não, para um login não segurar os outros. Sem `CLERK_SECRET_KEY`, ou durante a pausa do Clerk, o passo 1 não roda; os outros rodam. Um 429 numa exclusão começa a pausa do processo (`clerkLookupMemory`).
- **O que a varredura apaga de vez é só** a pessoa com `deleted_at`, com `provider_deleted_at` de 30 dias ou mais, e sem vínculo nenhum em qualquer estado; o `DELETE` repete a regra inteira na linha que apaga. Pessoa não apagada, pessoa cujo login ainda não foi apagado no provedor e pessoa com vínculo nunca saem. Não afrouxar nenhuma das três condições sem teste de integração contra a linha que tem de ficar.
- Os 30 dias e a hora do aviso são contados a partir do relógio da rodada (`now`); `deleted_at` e `provider_deleted_at` são gravados pelo relógio do banco.
- Falha do banco falha o job, que roda de novo no minuto seguinte; o erro relançado leva só a classe do original.
- Nenhuma linha de log leva nome, e-mail, telefone, id de login ou chave: o id da pessoa, o código curto do erro e contagens.

## Schema versionado

- Payload schema versionado em `src/integration/harness-dispatch.schema.ts`
- Mudança em campo obrigatório = breaking → bump major + ADR no canon
- Mudança em campo opcional = minor

## Referências canon

- ADR-015 — Idempotency Key content-derived
- ADR-019 (harness) — payload organization_id-native + execution_mode
- Skill `bevox-agent-harness-consumer` (plugin) — referência completa de payload/callbacks
