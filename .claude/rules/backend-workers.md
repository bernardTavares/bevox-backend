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

## Schema versionado

- Payload schema versionado em `src/integration/harness-dispatch.schema.ts`
- Mudança em campo obrigatório = breaking → bump major + ADR no canon
- Mudança em campo opcional = minor

## Referências canon

- ADR-015 — Idempotency Key content-derived
- ADR-019 (harness) — payload organization_id-native + execution_mode
- Skill `bevox-agent-harness-consumer` (plugin) — referência completa de payload/callbacks
