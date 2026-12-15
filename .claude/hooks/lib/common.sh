#!/usr/bin/env bash
# bevox-backend/.claude/hooks/lib/common.sh — funções compartilhadas pelos hooks.
# Pattern: warn-only (sem block()). Decisão: 2026-06-04 brainstorming.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
HUB_ROOT="$(cd "$REPO_ROOT/../bevox-PRD-consolidation" 2>/dev/null && pwd || echo "")"
HARNESS_ROOT="$(cd "$REPO_ROOT/../bevox-harness" 2>/dev/null && pwd || echo "")"
META_API_ROOT="$(cd "$REPO_ROOT/../bevox-meta-api" 2>/dev/null && pwd || echo "")"
KNOWLEDGE_ROOT="$(cd "${BEVOX_KNOWLEDGE_PATH:-${BEVOX_KNOWLEDGE_ROOT:-$REPO_ROOT/../../bevox-knowledge}}" 2>/dev/null && pwd || echo "")"

log_info()  { printf '[hook] %s\n' "$*" >&2; }
log_warn()  { printf '[hook WARN] %s\n' "$*" >&2; }
log_error() { printf '[hook ERROR] %s\n' "$*" >&2; }

# hook_target — lê o JSON do hook no stdin e imprime tool_input.file_path relativo a REPO_ROOT.
# Claude Code manda o caminho absoluto no stdin (não existe variável de ambiente com ele).
# Imprime vazio se não houver caminho ou se o arquivo estiver fora do repo.
hook_target() {
  local input path
  input="$(cat 2>/dev/null || true)"
  [[ -n "$input" ]] || return 0
  if ! command -v jq >/dev/null 2>&1; then
    log_warn "jq não encontrado no PATH; hook ignorado"
    return 0
  fi
  path="$(printf '%s' "$input" | jq -r '.tool_input.file_path // empty' 2>/dev/null || true)"
  [[ -n "$path" ]] || return 0
  if [[ "$path" == "$REPO_ROOT/"* ]]; then
    printf '%s' "${path#"$REPO_ROOT/"}"
  elif [[ "$path" != /* ]]; then
    printf '%s' "$path"
  fi
}

# dispatch_warning <topic> <message> — warn-only. Guarda o aviso para emit_warnings e
# também escreve no stderr (visível no transcript). Sempre retorna 0.
HOOK_WARNINGS=()
dispatch_warning() {
  local topic="$1" msg="$2"
  HOOK_WARNINGS+=("⚠️ [$topic] $msg")
  printf '\n⚠️  [%s] %s\n' "$topic" "$msg" >&2
  return 0
}

# emit_warnings — se houve avisos, imprime no stdout o JSON que o Claude Code entrega ao
# agente (hookSpecificOutput.additionalContext) sem bloquear a edição. Chamar antes do exit 0.
emit_warnings() {
  (( ${#HOOK_WARNINGS[@]} > 0 )) || return 0
  local text
  text="$(printf '%s\n' "${HOOK_WARNINGS[@]}")"
  jq -n --arg ctx "$text" '{hookSpecificOutput: {hookEventName: "PostToolUse", additionalContext: $ctx}}'
}
