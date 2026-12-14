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
- Nenhuma linha de log desses handlers leva pergunta, resposta, palavra-gatilho, categoria ou texto de busca. Só ids, tipo, estado, contagens e código.

## Schema versionado

- Payload schema versionado em `src/integration/harness-dispatch.schema.ts`
- Mudança em campo obrigatório = breaking → bump major + ADR no canon
- Mudança em campo opcional = minor

## Referências canon

- ADR-015 — Idempotency Key content-derived
- ADR-019 (harness) — payload organization_id-native + execution_mode
- Skill `bevox-agent-harness-consumer` (plugin) — referência completa de payload/callbacks
