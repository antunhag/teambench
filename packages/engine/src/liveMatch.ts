// Orquestração do jogo ao vivo — porta das funções de ação do banco.html
// (resumeOrStart, doPause, doGoal, doCard, doFoul, doSub, endPeriod, etc.),
// reescritas como funções puras: recebem o estado e devolvem um novo estado,
// nunca mutam nada por fora. Isso é o que torna esta camada testável sem
// precisar simular a interface, e é também o que a torna segura para rodar
// tanto localmente offline quanto (no futuro) num worker de sincronização.
import {
  createClockAccounting,
  discountPause,
  markOnSince,
  nowElapsedMs as clockNowElapsedMs,
  playerSeconds,
  settleAll,
  settlePlayer,
  settlePlayerDuringPause,
} from "./clock";
import type { ClockState } from "./clock";
import { eventosEfetivos, podeAnular } from "./annul";
import { createEvent, recomputeScoreFor } from "./events";
import { TIPO_PROPRIA_BALIZA, TRANSICAO_NUMEROS_IGUALDADE_OU_DESVANTAGEM, TRANSICAO_NUMEROS_VANTAGEM } from "./goalTypes";
import { isLastPeriod } from "./matchFormat";
import type { ClockAccounting, Desfecho, EventType, MatchEvent, MatchFormat, Score, Zona3 } from "./types";

export interface Treatment {
  playerId: string;
  startedAtMs: number;
}

export interface ActivePause {
  startedAtMs: number;
  label: string;
  reasonId?: string;
}

/**
 * Só "pedido de tempo" de verdade (tempo_nos/tempo_advers — 1 por equipa por
 * parte, regra do futsal) desconta o tempo em quadra de quem estava dentro:
 * é a única pausa em que o jogo realmente não corre para ninguém. Qualquer
 * outro motivo (atendimento médico, árbitro, etc. — ver PAUSE_REASONS em
 * LiveMatch.tsx) NÃO desconta: quem está em quadra continua a contar os
 * minutos durante essa pausa, porque continua em quadra mesmo que o jogo
 * tenha parado um instante por outra razão.
 */
export function isTimeoutPause(reasonId?: string | null): boolean {
  return reasonId === "tempo_nos" || reasonId === "tempo_advers";
}

export interface LiveMatchState {
  convocadoIds: string[];
  onCourt: string[];
  titularIds: string[];
  clock: ClockState;
  period: number;
  events: MatchEvent[];
  /**
   * Eventos de escalação (`convocado_add`/`remove`, `titular_add`/`remove` —
   * ver `EventType`/`SQUAD_EVENT_TYPES` em types.ts) — separados de `events`
   * de propósito: `events` é lido direto por várias funções puras e telas
   * (describeEvents, buildTimelineData, foulsInPeriod, exportText, o
   * registo cronológico da aba Registo...) que só esperam ações que
   * aconteceram EM QUADRA. Misturar eventos de escalação ali exigiria
   * filtrar em cada um desses lugares; mantê-los num campo à parte evita
   * esse risco por construção (specs/007-convocados-sync/research.md
   * Decisão 3). `convocadoIds`/`onCourt` continuam sendo a projeção já
   * pronta destes eventos — ver `toggleConvocado`/`toggleTitular`.
   */
  squadEvents: MatchEvent[];
  score: Score;
  treatment: Treatment | null;
  /**
   * Pausa em curso (pedido de tempo ou outro motivo) — NUNCA para o relógio
   * da parte (ver pause()/endPause()): o risco de esquecer de retomar um
   * relógio parado é maior do que o benefício de o parar de verdade. Em vez
   * disso, endPause() desconta a duração da pausa do tempo em quadra de
   * quem estava em campo — mas só quando é um pedido de tempo de verdade
   * (ver isTimeoutPause); outro motivo (atendimento, árbitro...) não desconta.
   */
  activePause: ActivePause | null;
  periodFouls: number;
  /** Faltas sofridas pelos nossos jogadores (cometidas pelo adversário) na parte atual. */
  periodFoulsAdvers: number;
  clockAcc: ClockAccounting;
  started: boolean;
  /** Verdadeiro depois de terminar a última parte do formato configurado (regulares + prolongamento). */
  finished: boolean;
}

export function createLiveMatchState(convocadoIds: string[] = []): LiveMatchState {
  return {
    convocadoIds,
    onCourt: [],
    titularIds: [],
    clock: { running: false, elapsedMs: 0, startTs: null },
    period: 1,
    events: [],
    squadEvents: [],
    score: { nos: 0, advers: 0 },
    treatment: null,
    activePause: null,
    periodFouls: 0,
    periodFoulsAdvers: 0,
    clockAcc: createClockAccounting(),
    started: false,
    finished: false,
  };
}

/** Tempo decorrido no relógio de jogo (não no relógio da parede) para o estado atual do jogo ao vivo. */
export function matchElapsedMs(state: LiveMatchState, nowMs: number): number {
  return clockNowElapsedMs(state.clock, nowMs);
}

/**
 * Projeta `squadEvents` num conjunto de ids — pra cada atleta, vale a ação
 * (`addType` ou `removeType`) do evento com o `ts` mais recente entre todos
 * os conhecidos (local + mesclados de outro aparelho) — "última ação
 * vence", nunca reprodução de um toggle (que seria ambíguo sob reordenação
 * concorrente — ver specs/007-convocados-sync/research.md Decisão 2).
 * Determinístico não importa a ordem em que os eventos chegam.
 */
function deriveMembership(events: MatchEvent[], addType: EventType, removeType: EventType): string[] {
  const latest = new Map<string, { add: boolean; ts: number }>();
  for (const e of events) {
    if (e.type !== addType && e.type !== removeType) continue;
    if (!e.playerId) continue;
    const prev = latest.get(e.playerId);
    if (!prev || e.ts >= prev.ts) {
      latest.set(e.playerId, { add: e.type === addType, ts: e.ts });
    }
  }
  return Array.from(latest.entries())
    .filter(([, v]) => v.add)
    .map(([id]) => id);
}

/** Convocados atuais, projetados de `squadEvents` — ver `deriveMembership`. */
export function deriveConvocadoIds(events: MatchEvent[]): string[] {
  return deriveMembership(events, "convocado_add", "convocado_remove");
}

/**
 * Cinco inicial (pré-apito) atual, projetado de `squadEvents` — ver
 * `deriveMembership`. Alimenta `state.onCourt` ANTES do apito; depois do
 * apito, `onCourt` passa a ser gerido só por eventos reais de jogo
 * (substituição, cartão vermelho — ver `goLive`/`doSub`), nunca mais por
 * `squadEvents`.
 */
export function deriveTitularIds(events: MatchEvent[]): string[] {
  return deriveMembership(events, "titular_add", "titular_remove");
}

export function toggleConvocado(state: LiveMatchState, playerId: string, nowMs: number): LiveMatchState {
  const adding = !state.convocadoIds.includes(playerId);
  const ev = createEvent(adding ? "convocado_add" : "convocado_remove", playerId, 0, state.period, nowMs);
  const squadEvents = [...state.squadEvents, ev];
  return { ...state, squadEvents, convocadoIds: deriveConvocadoIds(squadEvents) };
}

/** Só antes do jogo começar — depois de "started", troca de titular é sempre uma substituição registada. */
export function toggleTitular(state: LiveMatchState, playerId: string, nowMs: number): LiveMatchState {
  if (state.started) return state;
  const adding = !state.onCourt.includes(playerId);
  if (adding && state.onCourt.length >= 5) return state;
  const ev = createEvent(adding ? "titular_add" : "titular_remove", playerId, 0, state.period, nowMs);
  const squadEvents = [...state.squadEvents, ev];
  return { ...state, squadEvents, onCourt: deriveTitularIds(squadEvents) };
}

export function goLive(state: LiveMatchState): LiveMatchState {
  return { ...state, titularIds: state.onCourt.slice() };
}

/**
 * Liga o relógio da parte — chamada uma única vez por parte, no apito real
 * (ver PreMatch/preKickoff em LiveMatch.tsx). Depois disso o relógio nunca
 * mais para sozinho até endPeriod(): pausas (ver pause()/endPause()) não o
 * param, só descontam tempo depois.
 */
export function resumeOrStart(state: LiveMatchState, nowMs: number): LiveMatchState {
  const atMs = matchElapsedMs(state, nowMs);
  let clockAcc = state.clockAcc;
  // Só quem ainda não está a contar: ao retomar uma parte reaberta por replay,
  // os que já estavam em quadra continuam desde o 1º apito (sem perder tempo).
  state.onCourt.forEach((id) => {
    if (clockAcc.onCourtSince[id] == null) clockAcc = markOnSince(clockAcc, id, atMs);
  });
  // O lineup no kickoff é o que permite reconstruir os titulares da parte 1
  // só a partir dos eventos sincronizados (ver titularIdsFromEvents) — sem
  // isto, um jogo sem golos na 1ª parte não teria nenhum registo de quem
  // começou em campo.
  const ev = createEvent("kickoff", null, atMs, state.period, nowMs, {
    label: `Início da parte ${state.period}`,
    lineup: state.onCourt.slice(),
  });
  return {
    ...state,
    clock: { running: true, elapsedMs: state.clock.elapsedMs, startTs: nowMs },
    clockAcc,
    started: true,
    events: [...state.events, ev],
  };
}

/**
 * Inicia uma pausa (pedido de tempo ou outro motivo) — deliberadamente NÃO
 * para o relógio da parte. Um relógio parado que o treinador esquece de
 * retomar é pior do que descontar o tempo depois (ver endPause()): aqui só
 * fica marcado o instante em que a pausa começou.
 */
export function pause(state: LiveMatchState, nowMs: number, label: string, reasonId?: string): LiveMatchState {
  if (state.activePause) return state; // já em pausa — não sobrepõe
  const atMs = matchElapsedMs(state, nowMs);
  const ev = createEvent("pausa", null, atMs, state.period, nowMs, { label, reasonId });
  return { ...state, activePause: { startedAtMs: atMs, label, reasonId }, events: [...state.events, ev] };
}

/**
 * Fecha a pausa em curso. O relógio nunca parou, então não há nada para
 * "retomar" ali — em vez disso, SE for pedido de tempo de verdade (ver
 * isTimeoutPause), desconta a duração da pausa do tempo em quadra de quem
 * estava em campo, empurrando pra frente o instante "em campo desde" de
 * cada um (equivalente a subtrair, reusando a mesma contabilidade de
 * clock.ts). Qualquer outro motivo (atendimento, árbitro...) só regista o
 * evento pro histórico/timeline — ninguém perde minutos por isso, porque
 * continuaram em quadra, o jogo só não teve bola rolando por um instante.
 */
export function endPause(state: LiveMatchState, nowMs: number): LiveMatchState {
  if (!state.activePause) return state;
  const atMs = matchElapsedMs(state, nowMs);
  const durMs = Math.max(0, atMs - state.activePause.startedAtMs);
  // Pedido de tempo: ver discountPause (clock.ts) — quem entrou durante a
  // pausa só começa a contar no recomeço.
  const clockAcc = isTimeoutPause(state.activePause.reasonId)
    ? discountPause(state.clockAcc, state.onCourt, state.activePause.startedAtMs, atMs)
    : state.clockAcc;
  const ev = createEvent("fim_pausa", null, atMs, state.period, nowMs, {
    label: state.activePause.label,
    reasonId: state.activePause.reasonId,
    duracaoSec: Math.round(durMs / 1000),
  });
  return {
    ...state,
    clockAcc,
    activePause: null,
    events: [...state.events, ev],
  };
}

/** Quem sai de quadra: durante um pedido de tempo, o tempo dele acaba no início da pausa (ver settlePlayerDuringPause). */
function settleOut(state: LiveMatchState, acc: ClockAccounting, playerId: string, atMs: number): ClockAccounting {
  return state.activePause && isTimeoutPause(state.activePause.reasonId)
    ? settlePlayerDuringPause(acc, playerId, atMs, state.activePause.startedAtMs)
    : settlePlayer(acc, playerId, atMs);
}

export function doGoal(
  state: LiveMatchState,
  scorerId: string | null,
  assistId: string | null,
  nowMs: number,
  tipo?: string | null,
  zona?: number | null,
  transicaoNumeros?: string | null,
  transicaoBalizaDeserta?: boolean
): LiveMatchState {
  // Autogolo do adversário ("Própria baliza"): sem marcador nem assistência.
  // Qualquer outro golo nosso tem de ter marcador.
  const autogolo = tipo === TIPO_PROPRIA_BALIZA;
  if (autogolo) {
    scorerId = null;
    assistId = null;
  } else if (!scorerId) {
    return state;
  }
  const atMs = matchElapsedMs(state, nowMs);
  const ev = createEvent("golo", scorerId, atMs, state.period, nowMs, {
    assistId,
    lineup: state.onCourt.slice(),
    tipo: tipo ?? null,
    zona: zona ?? null,
    transicaoNumeros: transicaoNumeros ?? null,
    transicaoBalizaDeserta: transicaoBalizaDeserta ?? false,
  });
  const events = [...state.events, ev];
  return { ...state, events, score: recomputeScoreFor(events) };
}

export function doOppGoal(
  state: LiveMatchState,
  nowMs: number,
  tipo?: string | null,
  zona?: number | null,
  transicaoNumeros?: string | null,
  transicaoBalizaDeserta?: boolean
): LiveMatchState {
  const atMs = matchElapsedMs(state, nowMs);
  const ev = createEvent("golo_sofrido", null, atMs, state.period, nowMs, {
    lineup: state.onCourt.slice(),
    tipo: tipo ?? null,
    zona: zona ?? null,
    transicaoNumeros: transicaoNumeros ?? null,
    transicaoBalizaDeserta: transicaoBalizaDeserta ?? false,
  });
  const events = [...state.events, ev];
  return { ...state, events, score: recomputeScoreFor(events) };
}

/** Cartão vermelho tira o atleta de campo e assenta o tempo dele na hora; amarelo só regista. */
export function doCard(state: LiveMatchState, playerId: string, kind: "amarelo" | "vermelho", nowMs: number, zona?: number | null): LiveMatchState {
  const atMs = matchElapsedMs(state, nowMs);
  const type = kind === "amarelo" ? "cartao_amarelo" : "cartao_vermelho";
  const ev = createEvent(type, playerId, atMs, state.period, nowMs, zonaExtra(zona));
  let onCourt = state.onCourt;
  let clockAcc = state.clockAcc;
  if (kind === "vermelho" && onCourt.includes(playerId)) {
    clockAcc = settleOut(state, clockAcc, playerId, atMs);
    onCourt = onCourt.filter((id) => id !== playerId);
  }
  return { ...state, events: [...state.events, ev], onCourt, clockAcc };
}

export function doFoul(state: LiveMatchState, playerId: string, nowMs: number, zona?: number | null): LiveMatchState {
  const atMs = matchElapsedMs(state, nowMs);
  const ev = createEvent("falta", playerId, atMs, state.period, nowMs, zonaExtra(zona));
  return { ...state, events: [...state.events, ev], periodFouls: state.periodFouls + 1 };
}

/** Falta sofrida por um dos nossos jogadores (cometida pelo adversário) — conta para o total do adversário na parte. */
export function doFoulSuffered(state: LiveMatchState, playerId: string, nowMs: number, zona?: number | null): LiveMatchState {
  const atMs = matchElapsedMs(state, nowMs);
  const ev = createEvent("falta_sofrida", playerId, atMs, state.period, nowMs, zonaExtra(zona));
  return { ...state, events: [...state.events, ev], periodFoulsAdvers: state.periodFoulsAdvers + 1 };
}

export function startTreatment(state: LiveMatchState, playerId: string, nowMs: number): LiveMatchState {
  if (state.treatment) return state;
  const atMs = matchElapsedMs(state, nowMs);
  const ev = createEvent("lesao_inicio", playerId, atMs, state.period, nowMs, {});
  return { ...state, treatment: { playerId, startedAtMs: atMs }, events: [...state.events, ev] };
}

export function endTreatment(state: LiveMatchState, nowMs: number): LiveMatchState {
  if (!state.treatment) return state;
  const atMs = matchElapsedMs(state, nowMs);
  const durSec = Math.max(0, (atMs - state.treatment.startedAtMs) / 1000);
  const ev = createEvent("lesao_fim", state.treatment.playerId, atMs, state.period, nowMs, { durSec: Math.round(durSec) });
  return { ...state, treatment: null, events: [...state.events, ev] };
}

/** Entra em campo sem ninguém sair — só possível com menos de 5 em campo (ex.: depois de um vermelho, antes de repor o número). */
export function doEnter(state: LiveMatchState, inId: string, nowMs: number): LiveMatchState {
  if (state.onCourt.length >= 5 || state.onCourt.includes(inId)) return state;
  const atMs = matchElapsedMs(state, nowMs);
  const clockAcc = state.clock.running ? markOnSince(state.clockAcc, inId, atMs) : state.clockAcc;
  const ev = createEvent("substituicao", inId, atMs, state.period, nowMs, { outId: null });
  return { ...state, onCourt: [...state.onCourt, inId], clockAcc, events: [...state.events, ev] };
}

export function doSub(state: LiveMatchState, outId: string, inId: string, nowMs: number): LiveMatchState {
  const atMs = matchElapsedMs(state, nowMs);
  let clockAcc = state.clockAcc;
  if (state.clock.running) {
    clockAcc = settleOut(state, clockAcc, outId, atMs);
    // Defesa extra (a tela ao vivo já só oferece quem está no banco como
    // "quem entra", nunca alguém já em quadra) — mesmo princípio de
    // replay.ts: nunca reiniciar o relógio de alguém que já estava em
    // quadra, mesmo que esta função um dia seja chamada de outro lugar.
    if (!state.onCourt.includes(inId)) clockAcc = markOnSince(clockAcc, inId, atMs);
  }
  const onCourt = [...state.onCourt.filter((id) => id !== outId), inId];
  const ev = createEvent("substituicao", inId, atMs, state.period, nowMs, { outId });
  return { ...state, onCourt, clockAcc, events: [...state.events, ev] };
}

/**
 * Assenta o tempo e regista o fim da parte. Se esta é a última parte do
 * formato configurado (regulares + prolongamento), o jogo termina aqui —
 * `finished` fica true e o número da parte NÃO avança mais, em vez de
 * oferecer indefinidamente "mais uma parte". Formatos diferentes (ex.:
 * Sub-13 2×20min vs Sub-15 2×25min) têm cada um o seu próprio limite.
 */
export function endPeriod(state: LiveMatchState, format: MatchFormat, nowMs: number): LiveMatchState {
  // Fecha uma pausa esquecida em aberto antes de terminar a parte — nunca
  // deixa isso pendurado para a parte seguinte.
  if (state.activePause) state = endPause(state, nowMs);
  // Idem para um goleiro-linha ainda ativo: a duração é por parte.
  if (goleiroLinhaAtivo(state.events, state.period)) state = doGoleiroLinhaFim(state, nowMs);
  const atMs = matchElapsedMs(state, nowMs);
  const clockAcc = state.clock.running ? settleAll(state.clockAcc, state.onCourt, atMs) : state.clockAcc;
  const durSec = Math.round(atMs / 1000);
  const ev = createEvent("fim_periodo", null, atMs, state.period, nowMs, {
    label: `Fim da parte ${state.period}`,
    duracaoSec: durSec,
  });
  const finished = isLastPeriod(state.period, format);
  return {
    ...state,
    clockAcc,
    clock: { running: false, elapsedMs: 0, startTs: null },
    period: finished ? state.period : state.period + 1,
    periodFouls: 0,
    periodFoulsAdvers: 0,
    finished,
    events: [...state.events, ev],
  };
}

// ---------------------------------------------------------------------------
// Captura detalhada (specs/009-captura-detalhada/data-model.md). Mesma regra
// das ações acima: funções puras que só acrescentam um evento. Entrada
// inválida devolve o estado tal como está (como doEnter), nunca lança — um
// toque errado a meio do jogo não pode rebentar a tela.
// ---------------------------------------------------------------------------

/** `zona`: inteiro 1-12 (grelha de referência); qualquer outro valor fica sem zona. */
function zonaExtra(zona: number | null | undefined): Partial<MatchEvent> {
  return Number.isInteger(zona) && (zona as number) >= 1 && (zona as number) <= 12 ? { zona } : {};
}

const ZONAS3: readonly Zona3[] = ["defesa", "meio", "ataque"];
const DESFECHOS_REMATE: readonly Desfecho[] = ["defendido", "fora", "bloqueado"];

function addEvent(state: LiveMatchState, type: EventType, playerId: string | null, nowMs: number, extra: Partial<MatchEvent>): LiveMatchState {
  const atMs = matchElapsedMs(state, nowMs);
  const ev = createEvent(type, playerId, atMs, state.period, nowMs, extra);
  return { ...state, events: [...state.events, ev] };
}

/** Remate nosso sem golo (o golo continua a ser `doGoal`). Só de quem está em quadra. */
export function doRemate(state: LiveMatchState, playerId: string, desfecho: Desfecho, nowMs: number, zona?: number | null): LiveMatchState {
  if (!state.onCourt.includes(playerId) || !DESFECHOS_REMATE.includes(desfecho)) return state;
  return addEvent(state, "remate", playerId, nowMs, { desfecho, ...zonaExtra(zona) });
}

/** Remate do adversário fora ou bloqueado — sem jogador nosso. */
export function doRemateAdv(state: LiveMatchState, desfecho: "fora" | "bloqueado", nowMs: number, zona?: number | null): LiveMatchState {
  if (desfecho !== "fora" && desfecho !== "bloqueado") return state;
  return addEvent(state, "remate_adv", null, nowMs, { desfecho, ...zonaExtra(zona) });
}

/** Remate do adversário defendido — atribuído ao GR em campo. */
export function doDefesa(state: LiveMatchState, gkId: string, nowMs: number, zona?: number | null): LiveMatchState {
  if (!state.onCourt.includes(gkId)) return state;
  return addEvent(state, "defesa", gkId, nowMs, zonaExtra(zona));
}

/** Saída 1x1 do GR. */
export function doSaida(state: LiveMatchState, gkId: string, resultado: "ganha" | "perdida", nowMs: number, zona?: number | null): LiveMatchState {
  if (!state.onCourt.includes(gkId) || (resultado !== "ganha" && resultado !== "perdida")) return state;
  return addEvent(state, "saida", gkId, nowMs, { resultado, ...zonaExtra(zona) });
}

/**
 * Transição de equipa: `dir`, `resultado` (ganha = com finalização, perdida =
 * sem finalização) e `transicaoNumeros` obrigatórios; `playerId` sempre null
 * (FR-015). A superioridade tem de ser um dos presets de goalTypes.ts.
 */
export function doTransicao(
  state: LiveMatchState,
  dir: "ofensiva" | "defensiva",
  resultado: "ganha" | "perdida",
  transicaoNumeros: string,
  nowMs: number
): LiveMatchState {
  const presets = [...TRANSICAO_NUMEROS_VANTAGEM, ...TRANSICAO_NUMEROS_IGUALDADE_OU_DESVANTAGEM];
  if ((dir !== "ofensiva" && dir !== "defensiva") || (resultado !== "ganha" && resultado !== "perdida") || !presets.includes(transicaoNumeros)) {
    return state;
  }
  return addEvent(state, "transicao", null, nowMs, { dir, resultado, transicaoNumeros });
}

export function doPerda(state: LiveMatchState, zona3: Zona3, nowMs: number): LiveMatchState {
  if (!ZONAS3.includes(zona3)) return state;
  return addEvent(state, "perda", null, nowMs, { zona3 });
}

export function doRecuperacao(state: LiveMatchState, zona3: Zona3, nowMs: number): LiveMatchState {
  if (!ZONAS3.includes(zona3)) return state;
  return addEvent(state, "recuperacao", null, nowMs, { zona3 });
}

/**
 * Goleiro-linha ativo nesta parte (início sem fim depois dele), derivado só
 * dos eventos — como as faltas e os pedidos de tempo — para sobreviver a um
 * recarregar e ao replay sem campo novo no estado. Devolve o evento de início.
 */
export function goleiroLinhaAtivo(events: MatchEvent[], period: number): MatchEvent | null {
  const efetivos = eventosEfetivos(events);
  for (let i = efetivos.length - 1; i >= 0; i--) {
    const e = efetivos[i];
    if (e.period !== period) continue;
    if (e.type === "goleiro_linha_fim") return null;
    if (e.type === "goleiro_linha_inicio") return e;
  }
  return null;
}

export function doGoleiroLinhaInicio(state: LiveMatchState, nowMs: number): LiveMatchState {
  if (goleiroLinhaAtivo(state.events, state.period)) return state;
  return addEvent(state, "goleiro_linha_inicio", null, nowMs, {});
}

export function doGoleiroLinhaFim(state: LiveMatchState, nowMs: number): LiveMatchState {
  const inicio = goleiroLinhaAtivo(state.events, state.period);
  if (!inicio) return state;
  const atMs = matchElapsedMs(state, nowMs);
  return addEvent(state, "goleiro_linha_fim", null, nowMs, { durSec: Math.max(0, Math.round((atMs - inicio.ms) / 1000)) });
}

/**
 * "−" de uma categoria de equipa: regista uma anulação de `alvoId` (ver
 * annul.ts) — nunca apaga nem altera o evento anulado. Placar recalculado
 * porque o alvo pode ser um golo sofrido.
 */
export function doAnulacao(state: LiveMatchState, alvoId: string, nowMs: number): LiveMatchState {
  if (!podeAnular(state.events, alvoId)) return state;
  const next = addEvent(state, "anulacao", null, nowMs, { alvoId });
  return { ...next, score: recomputeScoreFor(next.events) };
}


export function playerCurrentSeconds(state: LiveMatchState, playerId: string, nowMs: number): number {
  return playerSeconds(state.clockAcc, playerId, matchElapsedMs(state, nowMs));
}

/**
 * Contagem de faltas cometidas/sofridas numa parte, direto da lista de
 * eventos — usada por quem só tem os eventos sincronizados (ex.: o modo
 * leitura de quem não segura a trava do jogo), sem um LiveMatchState local.
 */
export function foulsInPeriod(events: MatchEvent[], period: number): { nos: number; advers: number } {
  return {
    nos: events.filter((e) => e.period === period && e.type === "falta").length,
    advers: events.filter((e) => e.period === period && e.type === "falta_sofrida").length,
  };
}

/**
 * Se a equipa já pediu tempo (1 por parte, por regra do futsal) nesta
 * parte — reconstruído dos eventos "pausa", nunca um contador guardado à
 * parte. Reseta sozinho a cada parte nova porque o filtro já exige
 * `e.period === period`.
 */
export function timeoutUsedInPeriod(events: MatchEvent[], period: number, reasonId: "tempo_nos" | "tempo_advers"): boolean {
  return events.some((e) => e.type === "pausa" && e.period === period && e.reasonId === reasonId);
}

/**
 * Titulares da parte 1, reconstruídos a partir do primeiro evento "kickoff"
 * — para quem só tem os eventos sincronizados (sem LiveMatchState local),
 * ex.: o modo leitura, que precisa disto pra montar a timeline/minutos.
 */
export function titularIdsFromEvents(events: MatchEvent[]): string[] {
  const first = events
    .filter((e) => e.type === "kickoff" && e.period === 1)
    .sort((a, b) => (a.ms ?? 0) - (b.ms ?? 0))[0];
  return first?.lineup ?? [];
}
