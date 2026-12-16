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

## Schema versionado

- Payload schema versionado em `src/integration/harness-dispatch.schema.ts`
- Mudança em campo obrigatório = breaking → bump major + ADR no canon
- Mudança em campo opcional = minor

## Referências canon

- ADR-015 — Idempotency Key content-derived
- ADR-019 (harness) — payload organization_id-native + execution_mode
- Skill `bevox-agent-harness-consumer` (plugin) — referência completa de payload/callbacks
