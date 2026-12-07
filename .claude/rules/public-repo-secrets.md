---
name: public-repo-secrets
glob: "**"
description: Repo público, histórico permanente. Nenhum segredo, dado privado ou spec colada entra em commit.
priority: 1
---

# Regra: repositório público — segredos e dados privados

Fonte canon: ADR-005 (consume-by-reference), CLAUDE.md §4 invariante 6.

## Premissa

- **Este repositório é público e o histórico é permanente.** Tudo que entra em um push — arquivo, mensagem de commit, nome de branch ou tag — e tudo que é escrito em PR, issue ou comentário deve ser tratado como publicado para sempre. Por quê: clones, forks, caches e indexadores copiam o conteúdo em minutos; apagar depois não recolhe as cópias.

## Nunca commitar

- **Credenciais reais**: chaves de API, tokens, senhas, chaves privadas, connection strings com usuário e senha. Vale para código, testes, fixtures, docs, comentários, mensagens de commit e logs. Por quê: robôs varrem repositórios públicos atrás de credenciais; uma chave exposta está comprometida no mesmo instante.
- **Testes usam valores obviamente falsos** (palavras legíveis como `test-secret`, sequências repetidas), nunca uma chave de sandbox "que não faz mal". Por quê: quem lê (pessoa ou scanner) precisa distinguir o falso do real sem investigar, e chave de sandbox também dá acesso a alguma coisa.
- **`.env.example` só tem nomes de variável, com valor vazio ou fictício.** Valor real fica no `.env` local (ignorado pelo git) ou no gerenciador de segredos do ambiente. Por quê: é o único arquivo de ambiente versionado; ele documenta o que configurar, não entrega acesso.
- **Dados de cliente ou parceiro e dados pessoais**: nomes, telefones, e-mails, documentos, conversas, dumps de banco, payloads reais de webhook. Fixture usa dado sintético. Por quê: publicar dado pessoal é incidente de privacidade (LGPD) e quebra a confiança de quem o forneceu; não existe despublicar.
- **Hostnames e IPs internos, e caminhos absolutos da máquina de quem desenvolve** (diretório home, pastas temporárias locais). Use variável de ambiente, caminho relativo ou placeholder (`example.com`, `localhost`). Por quê: revelam topologia de infraestrutura e identidade de pessoas, e não funcionam em outra máquina.
- **Texto de spec, PRD ou ADR.** O canon é consumido por referência (invariante 6, ADR-005): cite o número da ADR ou o caminho via `$BEVOX_KNOWLEDGE_PATH`, nunca cole o conteúdo. Por quê: o canon tem contexto interno que não foi escrito para publicação, e cópia local vira fork desatualizado.

## Antes de commitar e de enviar

- **Adicione arquivos pelo nome** (`git add caminho/arquivo`), nunca `git add -A` nem `git add .`. Por quê: "adicionar tudo" leva junto arquivo local não rastreado que ninguém revisou.
- **Leia `git diff --cached` antes de cada commit**, e releia a mensagem. Por quê: é a última revisão barata; depois do push o custo é rotacionar chave.
- **Confira a identidade do commit** (`git log -1 --format='%an <%ae>'`): use o e-mail noreply da plataforma, não o pessoal. Por quê: nome e e-mail de autor também são dado pessoal e ficam gravados no histórico público.
- **Varra o intervalo inteiro antes do push**: `gitleaks git --redact --no-banner -v --log-opts="origin/main..HEAD"`. Confira na saída quantos commits foram varridos: se o `git log` interno falha (ref inexistente, por exemplo), o `gitleaks` registra `ERR`, não varre nada e ainda assim sai com 0. Por quê: o hook só vê o que está staged; commits antigos da branch chegam ao remoto sem passar por ele.
- **Nunca use `--no-verify`.** Se um hook bloqueou, leia a saída (o valor vem redigido), corrija, ou trate o falso positivo pelo procedimento de allowlist abaixo. Por quê: o bloqueio é o aviso de que algo está prestes a ficar público; pular o hook só adia a descoberta para o CI, quando já vazou.

## Se algo vazou

1. **Pare.** Nenhum push novo, nenhum commit "de conserto" por cima.
2. **Avise o mantenedor** na hora, com arquivo, commit e tipo de credencial — sem repetir o valor.
3. **Rotacione a credencial primeiro** (revogar e emitir outra). Só depois cuide do histórico.
4. **Reescrever o histórico não desfaz a exposição.** Por quê: o valor continua em clones, forks e caches; o risco só termina quando a chave antiga deixa de valer.

## Como a guarda funciona aqui

- **`.gitignore`** — ignora todo arquivo de ambiente exceto `.env.example`, chaves e certificados (`*.pem`, `*.key`, `*.p12`, `*.pfx`) e segredos locais (`keys/`, `secrets/`, `*.secret.env`). É a primeira barreira, não a única: `git add -f` e nomes fora do padrão passam por ela.
- **Hook local (opcional)** — `scripts/git-hooks/pre-commit` roda `gitleaks` no que está staged, com saída redigida. Ativar uma vez por clone: `git config core.hooksPath scripts/git-hooks` (isso passa a valer no lugar de `.git/hooks` naquele clone). Sem `gitleaks` instalado, o hook avisa em uma linha e deixa o commit seguir; quem garante é o CI.
- **CI** — `.github/workflows/secrets.yml` roda `gitleaks` (release fixada, sha256 conferido) em todo push e todo pull request, sobre o histórico completo do ref. Finding, erro do scanner ou scan vazio deixam o job vermelho; o job lê o `.gitleaksignore` do próprio ref.
- **Allowlist** — só para valor comprovadamente fictício, o mais estreito possível:
  - valor novo: comentário `gitleaks:allow` na mesma linha, no mesmo commit que introduz o valor;
  - valor que já está no histórico: fingerprint exato em `.gitleaksignore` (linha `<commit>:<arquivo>:<regra>:<linha>`, copiada do campo `Fingerprint:` de `gitleaks git --redact --no-banner -v --log-opts="HEAD"`), com um comentário dizendo por que é falso. O fingerprint contém o hash do commit: se o commit for reescrito (rebase, squash, amend), gere de novo;
  - nunca desligar uma regra inteira nem liberar um diretório (`test/` incluso). Por quê: allowlist larga esconde o próximo vazamento real.
