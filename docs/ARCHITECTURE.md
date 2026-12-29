# Arquitetura do Teambench

> Este documento descreve como o sistema funciona HOJE. Não é aspiracional — se algo
> aqui ficar desatualizado depois de uma mudança, o documento é que está errado, não
> o código. Ver Princípio VI da [constituição](../.specify/memory/constitution.md)
> para a regra que obriga a manter isto sincronizado.

## O que é

App de registo de jogo de futsal em tempo real, offline-first, usada ao vivo em
quadra por treinadores — hoje serve um único clube real (Académica de Leça, Sub-15).
Nasceu como extração do motor de jogo de um app anterior de equipa única
([AAL-NEW](https://github.com/antunhag/AAL-NEW)), com a ambição original de virar um
produto multi-equipa — ver Princípio III da constituição: essa ambição não foi
abandonada, só adiada; o esquema de dados já reflete isso (clube → equipa → membro),
mesmo com um único clube em uso.

## Stack

- **Monorepo npm workspaces**: `packages/*` + `apps/*`.
- **`packages/engine`** — lógica pura de domínio (TypeScript, zero DOM, zero rede).
  Relógio de jogo, replay de eventos, resumo/exportações, timeline, plano de rotação.
  Testado com Vitest (`packages/engine/test/`) — é a camada com mais cobertura. `apps/web`
  tem testes Vitest da lógica pura (fila de sincronização, Consola, mensagens de erro), e
  desde 2026-11-07 o `npm test` da raiz corre os três pacotes.
- **`packages/db-tests`** (2026-10-13) — primeiro teste automatizado de SQL/trigger do
  projeto, contra PGlite (Postgres embutido via WASM, zero Docker, zero rede, nunca o
  Supabase real — ver Princípio IV da constituição, emendado pra permitir isto). Carrega
  o ARQUIVO real da migração sob teste (`fs.readFileSync`, nunca uma cópia retranscrita)
  contra um esquema mínimo (só as tabelas que a trigger referencia por FK) — se a
  migração for editada depois, o teste passa a testar o arquivo editado automaticamente.
  Casos: `guard_match_events_update` (`0026`), consistência de equipa em `match_events`
  (`0027`) e RLS da auto-inserção em `club_members` (`0028`, com papel `authenticated` e
  `auth.uid()` simulado, para a RLS ser de facto avaliada).
- **`apps/web`** — Preact + Vite + TypeScript, é a única interface (SPA, PWA com
  service worker via `vite-plugin-pwa`). Sem framework de componentes pesado de
  propósito — o domínio já fica isolado em `packages/engine`.
- **Supabase** — único backend: Postgres + Auth + Row Level Security. Não existe
  nenhum servidor de aplicação próprio; toda escrita/leitura vai direto do browser
  pro Supabase via `@supabase/supabase-js`, governada por RLS (ver `docs/SECURITY.md`).
- **Deploy**: GitHub Actions (`.github/workflows/deploy.yml`) builda e publica no
  GitHub Pages a cada push em `main` — sem staging, sem ambiente de pré-produção.
  Isso é uma escolha consciente de projeto pequeno/solo, não um descuido (ver
  Princípio e Portões de Qualidade na constituição) — mas significa que todo push
  é imediatamente visível pro clube real.

## Modelo de domínio

### Hierarquia de acesso

```
clubs (Admin do Clube: acesso implícito a TODAS as equipas do clube)
  └── teams (Sub-13, Sub-15, Sub-17, ...)
        └── team_members (papel por equipa: team_admin | data_entry | viewer)
```

Um clube pode ter várias equipas (escalões); hoje só existe uma equipa real em uso,
mas a estrutura já comporta mais sem mudança de esquema — ver Princípio III.

### Navegação e seleção de equipa

`apps/web/src/App.tsx` é uma casca (`Nav` + topbar), nunca mais uma página só com
tudo empilhado. `useUserTeams.ts` (`apps/web/src/team/`) carrega TODAS as equipas
a que o utilizador pertence (não só uma — isto substituiu um `useCurrentTeam.ts`
que fazia `.limit(1)` de propósito, com um comentário já a admitir a limitação) e
gere qual está selecionada; um seletor no topbar só aparece pra quem pertence a
2+ equipas. A última equipa selecionada, e o último ecrã ativo
(`useActiveScreen.ts`), ficam em `localStorage` — por aparelho, nunca
sincronizados entre aparelhos nem com um link/URL próprio por ecrã (decisão
deliberada, ver `specs/002-multi-team-navigation/research.md`).

Quais itens de navegação aparecem é uma função pura —
`packages/engine/src/navigation.ts` (`visibleNavItems(role)`) — reavaliada sempre
que o papel do utilizador NA equipa selecionada muda (troca de equipa, ou perda
de papel a meio da sessão). Um item sem o papel mínimo necessário é removido por
completo da navegação, nunca mostrado desabilitado; isto é só apresentação — a
proteção real continua a ser a RLS do Supabase, inalterada por esta feature.
`useUserTeams.ts` também reconsulta a lista de equipas periodicamente (20s) e ao
recuperar o foco da janela, pra avisar com clareza se a equipa selecionada deixar
de estar acessível a meio da sessão (ex.: foi removido por um Admin) — sem usar
Supabase Realtime, que este projeto não usa em mais nenhum ponto.

### Registo de jogo — event-sourced

`match_events` é o coração do sistema: cada lance (substituição, golo, cartão,
falta, pausa, início/fim de parte, atendimento) é um evento imutável, nunca
reescrito — correções entram como eventos novos ou flags (`correcao`,
`aproximado`), nunca apagando o passado silenciosamente (a única exceção
controlada é a função de apagar um evento errado/duplicado, restrita a
`team_admin` — ver migração `0011`). O estado do jogo (quem está em quadra,
placar, minutos por atleta) é sempre recalculado a partir do registo cronológico
via `replayEvents` (`packages/engine/src/replay.ts`), nunca guardado como estado
mutável por si só.

**Integridade de "quem está em quadra" — achado real, corrigido** (correção
manual de um jogo real expôs isto): a Registo (`MatchEventEditor.tsx`) deixava
gravar uma substituição logicamente impossível — "entra" alguém que já estava
em quadra, ou "sai" alguém que não estava — sem nenhum aviso. Isso tinha uma
consequência silenciosa real: `markOnSince` (`packages/engine/src/clock.ts`)
sobrescrevia incondicionalmente `onCourtSince` de quem "entrava" de novo,
apagando sem aviso o tempo já creditado desde a entrada verdadeira. Corrigido
em duas camadas: (1) defesa no motor — `replayEvents` e `doSub` agora só
chamam `markOnSince` se o atleta AINDA NÃO estiver em `onCourt`, nunca
reiniciando um relógio já em marcha; `describeEvents` ganhou o mesmo teto de 5
que `replayEvents` já tinha, pra nunca inflar o "em quadra" exibido num golo
com um evento incongruente. (2) validação na origem — nova função pura
`onCourtTimeline` (`packages/engine/src/report.ts`), única fonte de verdade
de "quem estava em quadra antes/depois de cada evento", reaproveitada tanto
por `describeEvents` quanto pela Registo: salvar ou adicionar uma substituição
cujo "entra" já está em quadra, ou cujo "sai" não está, mostra um aviso
explícito e desativa o botão — nunca mais entra como dado incongruente. A
mesma `onCourtTimeline` também filtra os seletores de jogador da Registo:
"Entra" só oferece quem NÃO está em quadra naquele instante, "Sai" só quem
está — a opção incongruente nem aparece pra escolher, não é só um aviso
depois.

Isso é o que permite o app funcionar **offline** (um aparelho sem rede continua
registando localmente; sincroniza quando a rede volta, via `apps/web/src/sync/`)
e o que torna possível reconstruir a Timeline/Resumo de forma consistente mesmo
depois de correções feitas noutro aparelho.

**Achado real, encontrado e corrigido durante specs/007-convocados-sync/**: a
frase acima ("mesmo depois de correções feitas noutro aparelho") só era
verdade pra um aparelho que NUNCA tinha cache local nenhum deste jogo —
`useLiveMatch.ts`'s `checkRemote` só ia buscar a versão nova no Supabase
quando `state.events` local estava vazio; uma vez com qualquer progresso em
cache, nunca mais voltava a verificar, mesmo que o jogo tivesse sido
corrigido depois pela aba Registo (que grava direto no Supabase, sem tocar
nesse cache). Na prática: corrigir um jogo `finished` pela Registo e reabrir
a aba Jogo no MESMO aparelho continuava a mostrar a versão antiga, poluída,
até limpar o cache à mão. Corrigido: pra um jogo `finished`, `checkRemote`
ignora o cache local e confia sempre no Supabase — seguro porque um jogo
`finished` nunca mais recebe uma ação local legítima por esse caminho (só a
Registo mexe nele a partir daí).

**Atualização (jogo do Póvoa, specs/009):** `finish_live_match` (migração
`0019`) só passa de `live` para `finished`; um jogo que nunca chegou a `live`
ficava com a cópia local de antes das correções. Agora `checkRemote` também
vai ao servidor quando o próprio aparelho já tem o jogo terminado
(`state.finished`), e **junta em vez de substituir**:
`engine.juntarComServidor` = eventos do servidor + eventos locais ainda por
sincronizar (fila lida antes e depois da leitura, mais o lance à espera de
zona da Consola). Fila ou quarentena ilegível, ou quarentena com itens, mantém
todos os eventos locais — nunca esconde um lance que ainda não chegou ao
servidor. Com cópia local, a leitura tem prazo de 8 s (rede do pavilhão que
liga mas não responde). Jogos a decorrer: inalterado (a cópia local manda).

**Durações mostradas** ("Fim da pausa (…)", "Fim da parte (… jogados)",
"Atendimento terminado (…)", eixo da Timeline) são recalculadas das horas dos
próprios eventos (`duracoesDerivadas`, `report.ts`) — o valor gravado na
criação fica velho quando a Registo corrige uma hora. O Resumo do jogo lê
`match_events` sem os eventos de escalação (`semEventosDeEscalacao`).

**Pausa só desconta minutos quando é pedido de tempo de verdade** — `pause()`/
`endPause()` (`packages/engine/src/liveMatch.ts`) nunca param o relógio da
parte (ver comentário na própria função); em vez disso, ao fechar a pausa,
descontavam a duração do tempo em quadra de todo mundo que estava dentro, pra
compensar o tempo "morto" sem bola rolando. Isso é certo pra "Pedido de
Tempo" (ninguém jogou mesmo). Mas a mesma `pause()` também serve pra "Outro
motivo" (atendimento médico, árbitro, etc. — só o `reasonId` muda), e nesse
caso estava errado: quem fica em quadra durante um atendimento continua em
quadra, só não há bola rolando por um instante — não deveria perder minutos.
Corrigido com `isTimeoutPause(reasonId)` (só `tempo_nos`/`tempo_advers`
descontam), aplicado nos três lugares que reproduziam esse desconto:
`endPause` (ao vivo), `replayEvents` (reconstrução a partir dos eventos) e
`buildTimelineData` (`packages/engine/src/timeline.ts`, o "buraco" visual na
barra da Timeline). A faixa visual que já distinguia os dois tipos de pausa
na timeline exportada (`pause-band` vs `pause-band.other`, cor diferente) não
mudou — só a contabilidade de minutos é que estava uniforme demais.

**Trocas durante um pedido de tempo (achado real, jogo do Caxinas):** o desconto
empurrava o "em quadra desde" de quem estava em quadra no FIM da pausa — quem
entrava durante a pausa perdia a pausa inteira (sem a ter jogado) e quem saía não
perdia nada; o texto exportado (minutos de `buildRows`) divergia da Timeline em
~1 min por atleta. Regra agora, igual no ao vivo (`endPause`/`doSub`/`doCard`) e no
replay: o tempo do pedido de tempo não conta para ninguém — quem sai durante a pausa
fica com o tempo até ao início dela (`settlePlayerDuringPause`), quem entra começa a
contar no recomeço (`discountPause`, `clock.ts`). O texto exportado tem agora uma
célula por coluna do cabeçalho (antes começava pelo número e ficava 3 colunas
desalinhado na folha do clube).

**Pausas e tempo efetivo (Resumo e Timeline):** `resumoPausas` (`report.ts`) lista cada
pausa com a duração real e, por parte, duração registada − pedidos de tempo = tempo
efetivo (o que fica a quem jogou a parte toda). Pedidos de tempo acima de 1:00 (o que o
árbitro acrescenta) aparecem em destaque no Resumo e na Timeline exportada (faixa e linha
por baixo do título de cada parte). Só leitura — a regra de minutos não muda: desconta a
duração real do pedido de tempo.

### Versão da app e aviso de atualização (2026-12-29)

A PWA usa `registerType: "prompt"` (`vite.config.ts`): nunca troca de versão sozinha.
Cada build embute o commit curto (`__APP_VERSION__`, de `GITHUB_SHA` ou do git) e publica
`version.json` ao lado, fora do precache do service worker. `useAppUpdate.ts` só mostra
"Nova versão disponível" quando `version.json` difere da versão a correr
(`haVersaoNova`, `appVersion.ts`). Achado real: no iPhone, uma cópia do service worker
ficava "à espera" para sempre e o aviso voltava sem nenhuma publicação nova. Com a mesma
versão, essa cópia é aplicada em silêncio, sem recarregar. Com um jogo ao vivo a decorrer
(`liveActivity.ts`, ligado pelo `useLiveMatch`), o aviso fica escondido. A versão aparece
no rodapé e nas definições da Consola.

**Registo por vídeo retirado (2026-12-29):** o botão "🎬 Registar com vídeo" (modo
manual) saiu do Jogo ao vivo. O motor mantém o modo (`manualResumeOrStart`), e um aparelho
que ainda esteja nesse modo continua a ver "Voltar ao tempo real". Lances em falta
acrescentam-se na Registo.

### Autogolo do adversário (2026-11-08)

Num golo **nosso**, o tipo "Própria baliza" (`ppb`, `TIPO_PROPRIA_BALIZA` em
`goalTypes.ts`) significa sempre autogolo do adversário: o evento `golo` fica sem
`playerId` nem `assistId`, conta no placar e não conta para nenhum atleta. `doGoal`
força isto e recusa um golo nosso sem marcador de outro tipo. A janela do golo (Jogo ao
vivo e Consola) e a Registo aplicam a mesma regra. A descrição e a Timeline mostram
"autogolo do adversário". Num golo sofrido, "Própria baliza" continua a ser autogolo nosso.

### Fila de sincronização e lances recusados (specs/010-fila-recusados/)

Cada lance entra no estado local e numa fila por conta (`apps/web/src/sync/outbox.ts`,
`teambench.outbox.<ownerId>`), enviada a cada 8 s por `outboxFlusher.flush()` num único
upsert (idempotente por `client_event_id`). Desde 2026-11-07:

- Se o lote for recusado, `classificarRecusa` (`sync/rejection.ts`) decide:
  - **geral** (rede, sessão/JWT, `PGRST*`, 5xx, erro sem código SQL): nada muda e o lote
    volta a ser tentado depois;
  - **do lance** (guarda 0026 → "alterado", `42501` → "sem_permissao", `23503` →
    "nao_existe", outro SQLSTATE → "outro"): o envio passa a ser lance a lance.
- O código HTTP da resposta entra na classificação (o `PostgrestError` não o traz): um
  401 (pedido sem sessão válida) é sempre geral. Os erros transitórios do Postgres (`08`,
  `40`, `53`, `54`, `55`, `57`, `58`, `XX`) também são gerais. Cada pedido tem um prazo de
  15 s; um pedido pendurado conta como geral.
- Se no envio lance a lance **nenhum** lance for aceite e **todos** forem "sem permissão",
  o problema é quase de certeza a sessão (pedido anónimo, outra conta) e não os lances:
  nada é posto de lado. Uma troca de conta (`cancel()` do controlador) pára o ciclo antes
  do pedido seguinte.
- No envio lance a lance, os aceites saem da fila e os recusados passam para
  `teambench.outbox.<ownerId>.recusados` (`moveToRejected`), deixando de bloquear os
  outros. Uma recusa geral a meio pára o ciclo e deixa o resto na fila. Escreve-se primeiro
  nos recusados e só depois se remove da fila: uma falha a meio duplica, nunca perde. O
  item guardado é exatamente o da fila (nunca recalculado).
- Os recusados voltam a ser tentados (`retryRejected`) no arranque do controlador, a cada
  5 min e no botão "Tentar outra vez". Uma tentativa sem rede não conta, e um toque no botão
  durante um envio em curso é aplicado no fim dele. Só saem com uma resposta positiva do
  servidor e nunca são apagados pela app. Os recusados "alterado" e "nao_existe" nunca vão
  ser aceites (invariante da fila e guarda 0026), por isso o aviso fica até haver uma forma
  de os dispensar com confirmação (entrega futura).
- `useLiveMatch.checkRemote` conta-os como pendentes, com um retrato dos recusados antes e
  depois da leitura: ler o servidor nunca os esconde.
  Uma lista ilegível mantém todos os lances locais.
- Aviso (`sync/RejectedNotice.tsx`) no ecrã principal e no "Jogo ao vivo"; na Consola, uma
  pastilha "⚠ N recusados" que abre o aviso. É mostrada também no iPhone, onde a pastilha
  de sincronização normal está escondida.
- A quarentena (fila ilegível) mantém o comportamento anterior e é separada dos recusados.

### Seleção de convocados/titulares — também event-sourced, mas separada do registo de jogo

A lista de convocados (quem está disponível pra jogar) e titulares (cinco
inicial), marcada antes do apito em `PreMatch.tsx`, segue o MESMO pipeline
de sincronização do resto (fila local + `match_events`, ver acima) — mas
antes da `specs/007-convocados-sync/` vivia só em `localStorage`, nunca
sincronizada, causa raiz de um incidente real (treinador perdeu parte da
seleção ao trocar de aparelho sob pressão de tempo, e depois não tinha
como adicionar um atleta em falta já com o jogo a decorrer).

A correção: 4 tipos de evento novos (`convocado_add`/`convocado_remove`/
`titular_add`/`titular_remove`, `packages/engine/src/types.ts`), que
passam pela MESMA fila de sincronização (`apps/web/src/sync/outbox.ts`)
já usada por golo/cartão/substituição — nenhuma tabela nova. A diferença
central pro resto do registo: estes 4 tipos vivem num campo PRÓPRIO,
`LiveMatchState.squadEvents`, separado de `LiveMatchState.events`
(ações em quadra) — nunca misturados. Misturar exigiria filtrar em cerca
de 10 sítios que leem `events` direto esperando só lances de jogo
(timeline, registo cronológico, exportação) — separar por construção
evita essa classe de bug inteira, em vez de só reduzir a chance. Qualquer
consulta ao Supabase que alimente essas telas exclui os 4 tipos via a
constante `SQUAD_EVENT_TYPES` (`types.ts`).

Reconstrução do estado: `convocadoIds`/`onCourt` (pré-apito) são sempre uma
PROJEÇÃO pura de `squadEvents` — "a ação com o `ts` mais recente vence, por
atleta" (`deriveConvocadoIds`/`deriveTitularIds`), nunca reprodução de um
toggle (que seria ambíguo sob reordenação concorrente entre aparelhos). Um
efeito em `useLiveMatch.ts`, ativo só antes do apito, busca e funde
periodicamente (~10s) os eventos de escalação que outro aparelho do MESMO
utilizador já tenha sincronizado — mesmo padrão de poll só-leitura já usado
por `useLiveMatchPoint.ts` (specs/006). Jogos de antes desta feature (sem
nenhum `squadEvents`) continuam a funcionar pelo heurístico antigo (todo id
que aparece em `playerId`/`outId`/`lineup` dos eventos de jogo já
sincronizados) — nada regride.

### Trava de edição ao vivo

Dois Lançadores de dados diferentes não podem registar o mesmo jogo ao mesmo
tempo — `matches.live_holder_id` + heartbeat (migração `0009`) trava por
UTILIZADOR (conta), não por aparelho: o mesmo utilizador pode trocar de
telemóvel a meio do jogo sem travar a si próprio. Sem rede, a trava não pode
ser verificada — o app assume posse local e só reivindica a trava quando a
rede volta (decisão consciente: priorizar conseguir registar o jogo sobre
bloquear por uma trava inconsultável em campo).

### Consola — segunda tela de registo ao vivo (specs/009-captura-detalhada/)

Aba "Consola" no `MatchHub`, ao lado de "Jogo", visível com a mesma condição
(`canTrackLive`). Monta o MESMO `MatchFlow` com `view="consola"`, por isso usa
a mesma trava (`useMatchLock`), o mesmo `useLiveMatch`, o mesmo localStorage e
a mesma fila de sincronização; só a tela final muda (`Consola.tsx` em vez de
`LiveMatch.tsx`, que fica intocado). As duas abas nunca estão montadas ao
mesmo tempo. Etapa 1 (atual): só ações que o "Jogo ao vivo" já usa — nenhum
tipo de evento novo, nenhuma alteração no motor nem na base de dados.

- Uma linha por jogador em quadra com as ações na própria linha; a posição de
  cada linha é estado de UI (`consola/flows.ts` `reconcileSlots`, guardado em
  `teambench.consola.slots.<matchId>`), porque o motor guarda `onCourt` como
  lista e põe quem entra no fim. Quem entra herda a linha de quem sai; um
  vermelho deixa a linha vaga na mesma posição.
- Substituição e reposição de vaga são uma máquina de estados pura
  (`consola/flows.ts` `stepFlow`): cancelar e concluir são transições
  distintas; a reposição de uma vaga exige escolha + confirmação.
- Tamanho dos botões 48–64 px escolhido por `consola/layout.ts` a partir da
  altura medida da lista; a Consola ocupa o ecrã inteiro (camada fixa abaixo
  das folhas), fora da `.page` de 760 px.
- "Desfazer" usa o `undo()` de sempre; desativado a meio de um fluxo e quando o
  último evento é um limite de parte (o relógio nunca recua).

**Visual v2 (2026-11-01, aprovado pelo utilizador)** — `specs/009-captura-detalhada/contracts/consola-visual.md`
e `docs/prototipos/consola-v2-maqueta.html`: tema escuro só na Consola (tokens redefinidos
em `.consola`), cartões de jogador (GR: saídas 1x1 + faltas; linha: Golo · Remate ▸ ·
faltas), registo rápido de equipa à direita (transições em 1 toque já com a superioridade
3x1/2x1/3x2/2x0 + "…"; cartão "Adversário" com golo sofrido e remates deles — "Defendido"
vai para o GR em quadra; "Bola" com perdas/recuperações), mosaicos com "−" sempre à vista,
banco sempre à vista com tempo no banco e **troca de linha** (`flows.ts`: fila de até 4
entradas; cada "SAI" fecha um par pela ordem). Componentes: `PlayerCard`, `BenchStrip`,
`QuickPanel`, `TransicaoSheet`; `consola/bench.ts` calcula o tempo no banco.

Etapa 2d — **depois do jogo**: o Resumo do jogo mostra "Transições desperdiçadas com
vantagem" (`transicoesDesperdicadas`, `report.ts`: a favor, sem finalização, superioridade
em `TRANSICAO_NUMEROS_VANTAGEM`, sem anuladas) e "Estatísticas da Consola"
(`resumoDetalhado`: por parte e total, sobre `eventosEfetivos`); a Timeline
(`buildTimelineData`) ignora os lances anulados; a Registo (`MatchEventEditor`) mostra,
corrige (desfecho, resultado, direção, superioridade, zona/terço) e acrescenta os tipos
novos — a zona usa a grelha de referência.

Etapa 2c (substituída no visual pela v2; lógica igual) — **na Consola**: "Remate ▸" (nosso) e "Remate deles ▸" (linha do
GR: defendido = `defesa` do GR em campo; fora/bloqueado = `remate_adv` sem
jogador) abrem o desfecho na própria linha; saída 1x1 no ⋯ do GR; transições
a favor/contra em 2 toques (com/sem finalização + superioridade); perdas e
recuperações por terço (coluna lateral no tablet, "Mais…" no iPhone); GR-linha
com duração visível; contadores "parte · total" e Resumo rápido sobre
`eventosEfetivos`; "−" na barra (tablet) e no Resumo rápido (todas as
categorias de equipa). `describeEvent` descreve os tipos novos e a anulação
("Anulado: …").

Etapa 2 — **novos tipos de evento, sem migração** (`match_events.type`
é text sem CHECK): `remate`, `remate_adv`, `defesa`, `saida`, `transicao`,
`perda`, `recuperacao`, `goleiro_linha_inicio/fim`, `anulacao`; zona opcional
(1-12) também em faltas e cartões. Ações puras em `liveMatch.ts`; entrada
inválida devolve o estado sem evento.

- **"−" por categoria = evento `anulacao`** com `alvoId` (nunca apaga nem
  altera o original; `data_entry` não pode apagar — migração `0011`).
  `eventosEfetivos` (`packages/engine/src/annul.ts`) tira as anulações e os
  eventos anulados (anular uma anulação reativa o original); placar
  (`recomputeScoreFor`) e contagens por categoria usam essa projeção. Uma
  anulação só tem efeito se o alvo for de um tipo anulável (`TIPOS_ANULAVEIS`) ou
  outra anulação (2026-11-07): uma linha inserida à mão na API a apontar para um
  golo é ignorada, em vez de o tirar do placar.
- **2º apito na mesma parte** (jogo reaberto a meio por replay e retomado com
  "Iniciar Parte N"): `resumeOrStart` e o replay só iniciam a contagem de quem ainda
  não está a contar — antes recomeçavam todos e perdia-se o tempo entre o 1º apito e
  a retoma (2026-11-07). A Timeline segue as mesmas regras do replay para entradas
  repetidas e vermelho durante um pedido de tempo.
- **Zona depois do lance sem UPDATE** (`consola/deferredEnqueue.ts` +
  `useLiveMatch.applyDeferred`): o lance entra logo no estado local, mas só vai
  para a fila quando a zona é escolhida, o painel fecha, há outra ação, passam
  ~10 s, a app vai para segundo plano/fecha, a tela desmonta, ou no arranque
  seguinte (chave `teambench.liveMatch.pending.<matchId>`). A zona entra no
  evento ANTES de ser enfileirado — um item enfileirado nunca é recalculado
  (`outbox.ts`, guarda `0026`). O "Jogo ao vivo" não usa este caminho.

### Ciclo de vida de `matches.status`

`matches.status` (`scheduled` → `live` → `finished`) é só de apresentação
hoje — nenhuma RLS, policy ou outra função depende dele; só decide o rótulo
do botão de entrada no Calendário ("Iniciar jogo"/"Continuar jogo"/"Ver
resumo", migração do `MatchHub`). Duas funções `SECURITY DEFINER` (mesmo
padrão de `claim_live_match`/`release_live_match` acima) fazem as duas
transições, cada uma a partir de um sinal puro calculado no motor
(`packages/engine`, nunca lido do banco):

- `start_live_match` (migração `0020`) — `scheduled` → `live`, chamado
  quando `state.started` fica verdadeiro (só depois de "Iniciar Parte 1"
  ou "Registar com vídeo" — este último retirado da interface em 2026-12-29 —, nunca só por abrir a tela).
- `finish_live_match` (migração `0019`) — `live` → `finished`, chamado
  quando `state.finished` fica verdadeiro (as duas partes terminaram).

Achado real nesta sessão, corrigido na mesma migração 0020:
`claim_live_match` (migração `0009`) originalmente também marcava
`status = 'live'` como efeito colateral de reivindicar a trava — ou seja,
só por ABRIR a tela do jogo, mesmo sem tocar em nada. Isso ficou visível
quando "Planear rotações" passou a ser uma aba dentro do `MatchHub` (antes
era um botão próprio, sem tocar na trava do jogo): só espreitar as
rotações de um jogo agendado já marcava "live" sem o treinador ter
começado de verdade. Corrigido separando as duas coisas — `claim_live_match`
volta a só mexer na trava, nunca em `status`.

Achado relacionado, também corrigido na 0019: marcar um jogo como
terminado exigia UPDATE direto em `matches`, mas a policy
`matches_update_coach` só permite `team_admin` — um Lançador de dados (o
papel que mais regista jogos do início ao fim) nunca conseguia fechar um
jogo, nem pelo botão manual em `MatchSummary.tsx`. As duas funções usam o
mesmo gate de `claim_live_match`/`release_live_match`
(`has_team_role(['team_admin', 'data_entry'])`), não a policy de UPDATE
direto.

**Achado real, muito mais sério, encontrado e corrigido durante
specs/007-convocados-sync/**: `start_live_match`/`finish_live_match` (e,
numa severidade menor, `release_live_match`/`release_resource_lock`) eram
chamados como `supabase.rpc(...)` solto, sem `await`/`.then()`. No
supabase-js, o valor devolvido por `.rpc()` é um *thenable* preguiçoso — o
pedido HTTP só é mesmo enviado quando esse thenable é consumido. Uma
chamada solta, descartada, NUNCA disparava pedido nenhum. Na prática,
`matches.status` nunca saiu de `'scheduled'` sozinho, pra NENHUM jogo,
desde que a migração `0020` existe — só `claim_live_match` (já `await`ado
em `useMatchLock.ts`) de facto funcionava. Ficou invisível porque
`status` só decidia um rótulo cosmético no Calendário, até a aba "Registo"
do `MatchHub` passar a depender dele (`status !== 'scheduled'`) — foi isso
que expôs o problema: um jogo real já jogado, com o registo inteiro
sincronizado, nunca ganhava a aba de correção. Corrigido acrescentando
`.then(() => {})` às 4 chamadas soltas — mesmo espírito "melhor esforço"
de antes, só consumindo o thenable de verdade.

### Trava de edição nas telas de gestão

Generaliza a trava do jogo (acima) pras 3 telas de gestão que podem ter dois
Admins/Lançadores a mexer ao mesmo tempo sem perceber: Plantel, Formato de
Jogo e Convites. `resource_locks` (migração `0016`) é uma tabela genérica
chaveada por `(team_id, resource_type)`, com `claim_resource_lock`/
`release_resource_lock` (`SECURITY DEFINER`, heartbeat de 20s) — mesmo
padrão de `matches.live_holder_id`, só que parametrizado em vez de ter uma
coluna fixa por recurso. Ao contrário do jogo (onde abrir a tela já é a
intenção de editar), estas 3 telas ficam sempre visíveis no painel — só
entram em disputa pela trava quando há uma edição de facto em curso (ex.:
uma linha do Plantel aberta para editar), nunca só por ver a lista.
`apps/web/src/team/useResourceLock.ts` consome isto, com um parâmetro
`enabled` que não existe na trava do jogo, por essa razão.

### Histórico de acesso e proteção do último Admin

`team_access_log` (migração `0017`) regista automaticamente cada entrada/
saída de alguém numa equipa (`granted`/`revoked`) — nunca escrito pelo
cliente, só por triggers em `team_members` (`AFTER INSERT`/`AFTER DELETE`/
`AFTER UPDATE OF role`). Guarda um snapshot do email no momento do evento
(`target_email`/`actor_email`), não um FK obrigatório — uma conta apagada
(RGPD) não fica presa para sempre por aparecer no histórico. Só team_admin
lê (`list_team_access_log`, `SECURITY DEFINER`, mesmo padrão de
`list_team_members_with_email`).

Uma equipa nunca pode ficar com zero `team_admin` — `prevent_last_admin_removal`
(migração `0017`) bloqueia tanto `DELETE` (remover alguém) quanto
`UPDATE OF role` (despromover) quando seria o último, libertando assim que
há 2+ Admins. Cobrir `UPDATE`, não só `DELETE`, foi necessário porque
`accept_invite()` (migração `0007`) já mudava o papel de alguém via
`ON CONFLICT DO UPDATE` ao reaceitar um convite — um caminho que passava
completamente ao lado de uma proteção pensada só para `DELETE`.

Mudar o papel de alguém diretamente (migração `0018`, policy de `UPDATE` em
`team_members` restrita a team_admin da própria equipa) reaproveita esses
mesmos dois triggers sem alterá-los — ambos já disparam em qualquer
`UPDATE OF role`, não só no caminho do convite.

### Planeamento de rotação e aptidão

**Importar plano de texto** (planeador): `engine.parseRotationText`
(`rotationImport.ts`) lê "Vaga: Atleta início-fim, …" (com "Parte N" opcional
ou aplicado a todas as partes), encontra os atletas no plantel (nome, prefixo
único ou #número), recusa ambíguos/inexistentes e valida limites, sobreposições
e atleta em duas vagas; grava pelo mesmo `saveStints` depois de pré-visualizar
e confirmar.

`rotation_plans`/`rotation_plan_stints` guardam um plano PRÉ-jogo opcional
(4 vagas fixas de linha: Fixo, Ala Esquerda, Ala Direita, Pivô — guarda-redes
nunca entra, por desenho). `player_aptitudes` classifica cada atleta
independentemente em A/B/C por vaga (não é mais uma lista ordenada única —
vários atletas podem ser "A" na mesma vaga ao mesmo tempo). O plano pode ser
montado à mão, turno a turno, ou gerado automaticamente (ver abaixo) — nos
dois casos vira os mesmos `rotation_plan_stints`, sem diferença depois de
salvo.

**Sugestão de escalação por vaga** (`packages/engine/src/rotationSuggestion.ts`,
`recentMinutes.ts` — specs/003-data-driven-rotation/) ordena o seletor de
atleta de cada vaga, mas nunca monta o plano sozinha — SUGERE, o treinador
decide. Mescla 3 fontes, com pesos deliberadamente desiguais:

- **Aptidão A/B/C por vaga** — fator dominante da ordenação ("jogam os
  melhores").
- **Estado do atleta** (`players.availability_status` — migração `0021`,
  `apto`/`a_retomar`/`indisponivel`, gerido no Plantel): só afasta o
  `indisponivel` pro fim da lista; `a_retomar` nunca muda a ordem, só o
  motivo exibido. `indisponivel` persiste até o treinador revertê-lo
  manualmente (lesão longa); `a_retomar` reverte sozinho pra `apto` assim
  que um plano que inclui o atleta é guardado (`useRotationPlan.saveStints`).
- **Minutos recentes** (últimos 5 jogos terminados, agregados por
  `aggregateRecentMinutes` reaproveitando `replayEvents` — nunca recalculado
  em SQL): NUNCA entra na ordenação, só compõe a frase de motivo
  (`explainSuggestion`) — um atleta sem histórico é ordenado só pela
  aptidão, nunca priorizado nem penalizado por falta de jogos.

**Geração automática de plano completo**
(`packages/engine/src/rotationWeights.ts`, `rotationGenerator.ts` —
specs/004-rotation-plan-generation/) dá um passo além da sugestão: em vez de
só ordenar o seletor, preenche o plano inteiro (todas as vagas, todas as
partes) de uma vez, sempre por ação explícita do treinador (nunca sozinha).

- **Peso por atleta, por vaga, por jogo** (`rotation_plan_weights`, migração
  `0022` — tabela nova com RLS nova, revisada pelo `security-auditor` antes
  de aplicar). Escala curta de 1 a 5, começando num valor sugerido a partir
  da aptidão + estado (`defaultWeight`), mas livremente ajustável pelo
  treinador pra aquele jogo específico — inclusive numa vaga onde o atleta
  não tem aptidão cadastrada (ex.: alguém "A" na Ala Esquerda que precisa
  jogar de Fixo nesse jogo). Nunca escreve de volta em `player_aptitudes`.
- **3 opções por geração** (`generateRotationOptions`): cada parte é dividida
  em janelas fixas de 5 minutos (teto rígido, nunca mais, pedido direto do
  treinador pra forçar rodízio real) e, janela por janela, decide de uma vez
  quem entra em cada uma das 4 vagas — correspondência gulosa, determinística
  (nunca sorteio), onde o PESO manda de verdade: um atleta claramente melhor
  (peso 5) nunca perde pra um sem aptidão na vaga (peso 1, o padrão) só porque
  "já jogou bastante" — só pesos PRÓXIMOS (ex.: 5 vs. 4) alternam entre si
  (`REPEAT_PENALTY`, Decisão 6 em specs/004-rotation-plan-generation/research.md
  — substitui um decaimento contínuo por tempo acumulado que, na prática,
  deixava um atleta sem aptidão nenhuma acabar entrando numa vaga que não é
  dele). Um atleta com peso em mais de uma vaga RODA DE POSIÇÃO entre elas ao
  longo do jogo (nunca preso numa só), podendo somar mais de 5 min "em quadra"
  dividido entre duas ou três. O teto de 5 min por permanência CONTÍNUA numa
  MESMA vaga é absoluto e IGUAL nas 3 opções (Decisão 8) — nenhuma, nem a mais
  favorável ao peso, deixa um atleta segurar a mesma vaga por 2 janelas
  seguidas (`FORCE_OUT_PENALTY`, incondicional). As 3 opções são 3
  **filosofias de rotação**, não 3 tamanhos de turno: variam um
  "esfriamento" (`cooldownWindows`) — quantas janelas depois de SAIR de uma
  vaga até poder voltar a competir por ela em pé de igualdade — "Foco nos
  mais aptos" (volta em força já na próxima janela livre, na prática
  alternando só entre o 1º e o 2º melhor), "Equilibrada" e "Dá minutos a
  todos" (esfriamento mais longo, abrindo espaço de verdade pra mais gente
  além do 2º melhor). `COOLDOWN_PENALTY` fica em 1 (nunca 2) — maior
  derrubaria um peso real baixo (ex.: 2) pra abaixo do padrão de quem não tem
  nenhuma aptidão ali, violando a garantia da Decisão 6. Mesmo na opção mais
  favorável ao peso, ninguém trava uma vaga o jogo inteiro nem por mais de 5
  min seguidos — evita o caso visto ao vivo de um especialista segurando
  100% do tempo numa vaga com zero rotação real.
- O treinador escolhe uma das 3 — vira os turnos reais do jogo
  (`saveStints`, mesmo caminho de sempre) e continua 100% editável depois,
  sem nenhuma restrição adicional por ter vindo de uma geração.

## Estrutura de pastas

```
packages/engine/src/
  clock.ts        # relógio de jogo (tempo decorrido, pausas)
  events.ts        # criação/idempotência de eventos; placar; juntarComServidor
  liveMatch.ts       # estado e ações do jogo ao vivo (partilhado por "Jogo ao vivo" e Consola)
  annul.ts           # anulações ("−") e eventos efetivos; categorias de equipa
  rotationImport.ts  # importar plano de rotação em texto
  replay.ts         # reconstrói estado a partir do registo cronológico
  rotationPlan.ts    # plano de rotação + aptidão A/B/C
  recentMinutes.ts         # agrega minutos através de vários jogos (reaproveita replayEvents)
  rotationSuggestion.ts      # sugestão de escalação por vaga: aptidão + estado + minutos
  rotationWeights.ts            # peso padrão sugerido por vaga (aptidão + estado → 1-5)
  rotationGenerator.ts            # gera 3 opções de plano completo a partir dos pesos
  timeline.ts         # export visual (HTML) + buildEventsExport (JSON p/ ferramentas externas)
  report.ts            # descrições textuais, exportação pro Excel/Sheets do clube
  navigation.ts          # itens de navegação visíveis por papel (visibleNavItems)
  resourceLock.ts          # trava genérica das telas de gestão
  rows.ts, matchFormat.ts, goalTypes.ts, time.ts, types.ts

apps/web/src/
  Nav.tsx, useActiveScreen.ts   # casca de navegação + ecrã ativo (localStorage)
  auth/     # Login.tsx (link mágico + senha)
  team/     # Plantel, convites, clube/equipa, AcceptInvite, useUserTeams (todas as equipas do utilizador)
  match/    # fluxo ao vivo, Resumo, Timeline, corretor pós-jogo, planeador de rotação
    Consola.tsx, consola/   # segunda tela de registo ao vivo (specs/009); layout/flows/bench/deferredEnqueue puros com testes
  errorMessage.ts  # textoDeErro/traduzirErro: mensagens técnicas → português simples (Princípio V)
  sync/     # fila de sincronização offline → Supabase; recusados (rejection.ts, RejectedNotice.tsx)

supabase/migrations/   # histórico completo do esquema — ver docs/SECURITY.md pro resumo do modelo de RLS
```

## Decisões que não são óbvias de fora

- **Sem backend próprio, de propósito.** Supabase + RLS faz o papel de camada de
  autorização; isso simplifica o deploy (estático, GitHub Pages) ao custo de toda
  regra de acesso viver em SQL/RLS, não em código de servidor revisável como
  TypeScript. É por isso que mudanças de RLS têm barra mais alta (Princípio II).
- **`packages/engine` nunca importa nada de `apps/web` ou do Supabase.** É lógica
  pura, testável sem rede — qualquer cálculo (minutos em quadra, placar, validação
  de rotação) deve viver aqui, não espalhado pela UI.
- **O módulo de corte de vídeo (planeado, ainda não construído) fica
  deliberadamente FORA deste repositório** — roda local/offline, nunca como
  serviço online; `apps/web` só exporta os dados estruturados (`buildEventsExport`
  em `timeline.ts`) que essa ferramenta externa vai consumir.
