import { describe, expect, it } from "vitest";
import {
  createLiveMatchState,
  deriveConvocadoIds,
  deriveTitularIds,
  doCard,
  doDefesa,
  doEnter,
  doFoul,
  doFoulSuffered,
  doGoal,
  doGoleiroLinhaFim,
  doGoleiroLinhaInicio,
  doOppGoal,
  doPerda,
  doRecuperacao,
  doRemate,
  doRemateAdv,
  doSaida,
  doSub,
  doTransicao,
  endPause,
  endPeriod,
  endTreatment,
  foulsInPeriod,
  goLive,
  goleiroLinhaAtivo,
  pause,
  playerCurrentSeconds,
  resumeOrStart,
  startTreatment,
  timeoutUsedInPeriod,
  titularIdsFromEvents,
  toggleConvocado,
  toggleTitular,
} from "../src/liveMatch";
import { replayEvents } from "../src/replay";
import type { MatchEvent, MatchFormat } from "../src/types";

// Mesmos dois atletas do incidente real (rows.test.ts), usados aqui para
// confirmar que a orquestração completa do jogo também os mantém separados.
const salvador = "athlete-salvador";
const joao = "athlete-joao";
const guarda = "athlete-gr";
const suplente = "athlete-suplente";

const SUB15: MatchFormat = { periodCount: 2, periodMinutes: 25, overtimePeriodCount: 0, overtimeMinutes: 0 };
const SUB13: MatchFormat = { periodCount: 2, periodMinutes: 20, overtimePeriodCount: 0, overtimeMinutes: 0 };
const COM_PROLONGAMENTO: MatchFormat = { periodCount: 2, periodMinutes: 25, overtimePeriodCount: 2, overtimeMinutes: 5 };

describe("liveMatch — fluxo pré-jogo", () => {
  it("toggleConvocado adiciona e remove", () => {
    let s = createLiveMatchState();
    s = toggleConvocado(s, salvador, 0);
    expect(s.convocadoIds).toEqual([salvador]);
    s = toggleConvocado(s, salvador, 0);
    expect(s.convocadoIds).toEqual([]);
  });

  it("toggleTitular respeita o limite de 5 em quadra", () => {
    let s = createLiveMatchState(["p1", "p2", "p3", "p4", "p5", "p6"]);
    ["p1", "p2", "p3", "p4", "p5"].forEach((id) => (s = toggleTitular(s, id, 0)));
    expect(s.onCourt).toHaveLength(5);
    s = toggleTitular(s, "p6", 0); // sexto não entra
    expect(s.onCourt).toHaveLength(5);
  });

  it("depois de started=true, toggleTitular não faz nada (usa-se substituição)", () => {
    let s = createLiveMatchState([salvador]);
    s = toggleTitular(s, salvador, 0);
    s = goLive(s);
    s = resumeOrStart(s, 0);
    const before = s.onCourt;
    s = toggleTitular(s, joao, 0);
    expect(s.onCourt).toBe(before);
  });

  it("toggleConvocado funciona com state.started tanto false quanto true — nunca teve essa guarda", () => {
    let s = createLiveMatchState([salvador]);
    s = toggleTitular(s, salvador, 0);
    s = goLive(s);
    s = resumeOrStart(s, 0);
    expect(s.started).toBe(true);
    s = toggleConvocado(s, joao, 1_000); // specs/007-convocados-sync/ US2 — chamar atleta depois do apito
    expect(s.convocadoIds).toContain(joao);
  });

  it("toggleConvocado/toggleTitular acrescentam exatamente 1 evento do tipo certo a squadEvents, nunca a events", () => {
    let s = createLiveMatchState();
    s = toggleConvocado(s, salvador, 100);
    expect(s.squadEvents.map((e) => e.type)).toEqual(["convocado_add"]);
    expect(s.events).toEqual([]); // nunca polui a lista de ações em quadra (ver research.md Decisão 3)
    s = toggleConvocado(s, salvador, 200);
    expect(s.squadEvents.map((e) => e.type)).toEqual(["convocado_add", "convocado_remove"]);
    s = toggleTitular(s, salvador, 300);
    expect(s.squadEvents.at(-1)?.type).toBe("titular_add");
    expect(s.events).toEqual([]);
  });
});

describe("liveMatch — deriveConvocadoIds/deriveTitularIds (specs/007-convocados-sync/ research.md Decisão 2)", () => {
  function ev(type: MatchEvent["type"], playerId: string, ts: number): MatchEvent {
    return { id: `${type}-${playerId}-${ts}`, type, playerId, ms: 0, min: 0, sec: 0, period: 1, ts };
  }

  it("lista vazia devolve []", () => {
    expect(deriveConvocadoIds([])).toEqual([]);
    expect(deriveTitularIds([])).toEqual([]);
  });

  it("add seguido de remove do mesmo atleta remove", () => {
    const events = [ev("convocado_add", salvador, 1), ev("convocado_remove", salvador, 2)];
    expect(deriveConvocadoIds(events)).toEqual([]);
  });

  it("remove seguido de add do mesmo atleta adiciona", () => {
    const events = [ev("convocado_remove", salvador, 1), ev("convocado_add", salvador, 2)];
    expect(deriveConvocadoIds(events)).toEqual([salvador]);
  });

  it("eventos de outros tipos (inclusive titular) são ignorados por deriveConvocadoIds", () => {
    const events = [ev("convocado_add", salvador, 1), ev("titular_add", joao, 2), ev("golo", salvador, 3)];
    expect(deriveConvocadoIds(events)).toEqual([salvador]);
  });

  it("a ordem no ARRAY não importa — só o ts mais recente vence, mesmo fora de ordem (merge entre aparelhos)", () => {
    // Simula 2 aparelhos: um adicionou salvador (ts=10) e depois outro removeu (ts=5, só chegou depois
    // via sincronização, mas é cronologicamente ANTERIOR) — o merge tem de obedecer ao ts, não à ordem de chegada.
    const foraDeOrdem = [ev("convocado_remove", salvador, 5), ev("convocado_add", salvador, 10)];
    expect(deriveConvocadoIds(foraDeOrdem)).toEqual([salvador]); // o add (ts=10) é o mais recente, vence

    const foraDeOrdem2 = [ev("convocado_add", salvador, 10), ev("convocado_remove", salvador, 5)];
    expect(deriveConvocadoIds(foraDeOrdem2)).toEqual([salvador]); // mesmo resultado, independente da ordem no array
  });

  it("ts empatado: o evento mais tarde no array vence (mesmo aparelho, mesma sequência local)", () => {
    const events = [ev("convocado_add", salvador, 0), ev("convocado_remove", salvador, 0)];
    expect(deriveConvocadoIds(events)).toEqual([]);
  });

  it("deriveTitularIds segue a mesma regra, independente de deriveConvocadoIds", () => {
    const events = [ev("titular_add", salvador, 1), ev("convocado_remove", salvador, 2)];
    expect(deriveTitularIds(events)).toEqual([salvador]); // convocado_remove não afeta titularIds
  });
});

describe("liveMatch — relógio, golos, cartões", () => {
  it("resumeOrStart regista kickoff e começa a contar tempo para quem está em campo", () => {
    let s = createLiveMatchState([salvador, guarda]);
    s = toggleTitular(s, salvador, 0);
    s = toggleTitular(s, guarda, 0);
    s = goLive(s);
    s = resumeOrStart(s, 1_000);
    expect(s.clock.running).toBe(true);
    expect(s.started).toBe(true);
    expect(playerCurrentSeconds(s, salvador, 11_000)).toBe(10);
  });

  it("titularIdsFromEvents reconstrói os titulares do kickoff da parte 1, mesmo sem golos", () => {
    let s = createLiveMatchState([salvador, guarda]);
    s = toggleTitular(s, salvador, 0);
    s = toggleTitular(s, guarda, 0);
    s = goLive(s);
    s = resumeOrStart(s, 0); // kickoff da parte 1 — sem nenhum golo no jogo
    s = pause(s, 10_000, "Pedido de Tempo — Nós", "tempo_nos");
    s = endPause(s, 20_000); // fecha a pausa — o relógio nunca chegou a parar
    expect(titularIdsFromEvents(s.events).sort()).toEqual([guarda, salvador].sort());
  });

  it("timeoutUsedInPeriod reconhece o pedido de tempo já feito na parte, e reseta na parte seguinte", () => {
    let s = createLiveMatchState([salvador]);
    s = toggleTitular(s, salvador, 0);
    s = goLive(s);
    s = resumeOrStart(s, 0);
    expect(timeoutUsedInPeriod(s.events, 1, "tempo_nos")).toBe(false);
    expect(timeoutUsedInPeriod(s.events, 1, "tempo_advers")).toBe(false);

    s = pause(s, 10_000, "Pedido de Tempo — Nós", "tempo_nos");
    expect(timeoutUsedInPeriod(s.events, 1, "tempo_nos")).toBe(true);
    expect(timeoutUsedInPeriod(s.events, 1, "tempo_advers")).toBe(false); // times independentes

    s = endPause(s, 20_000);
    s = endPeriod(s, SUB15, 30_000);
    expect(timeoutUsedInPeriod(s.events, 2, "tempo_nos")).toBe(false); // parte nova, pedido zerado
    expect(timeoutUsedInPeriod(s.events, 1, "tempo_nos")).toBe(true); // histórico da parte 1 continua lá
  });

  it("pause NÃO para o relógio — só marca o início; endPause desconta o tempo em quadra", () => {
    let s = createLiveMatchState([salvador]);
    s = toggleTitular(s, salvador, 0);
    s = goLive(s);
    s = resumeOrStart(s, 0);
    s = pause(s, 30_000, "Pedido de Tempo — Nós", "tempo_nos");
    expect(s.clock.running).toBe(true); // relógio nunca para
    expect(s.activePause).toEqual({ startedAtMs: 30_000, label: "Pedido de Tempo — Nós", reasonId: "tempo_nos" });
    expect(playerCurrentSeconds(s, salvador, 60_000)).toBe(60); // continua contando durante a pausa
    expect(s.events.at(-1)?.type).toBe("pausa");

    s = endPause(s, 90_000); // pausa durou 60s (30_000 -> 90_000)
    expect(s.activePause).toBeNull();
    expect(s.events.at(-1)?.type).toBe("fim_pausa");
    // 90s decorridos no total, menos os 60s da pausa descontados = 30s jogados de verdade
    expect(playerCurrentSeconds(s, salvador, 90_000)).toBe(30);
  });

  it("pausa por outro motivo (atendimento, árbitro...) NÃO desconta o tempo em quadra — só o pedido de tempo desconta", () => {
    let s = createLiveMatchState([salvador]);
    s = toggleTitular(s, salvador, 0);
    s = goLive(s);
    s = resumeOrStart(s, 0);
    s = pause(s, 30_000, "Outro motivo (lesão, árbitro, etc.)", "outro");
    expect(playerCurrentSeconds(s, salvador, 60_000)).toBe(60); // continua contando durante a pausa

    s = endPause(s, 90_000); // pausa "durou" 60s, mas não é pedido de tempo — ninguém perde minutos
    expect(s.activePause).toBeNull();
    expect(s.events.at(-1)?.type).toBe("fim_pausa");
    // 90s decorridos, SEM desconto (ao contrário do pedido de tempo) — continua contando os 90s inteiros.
    expect(playerCurrentSeconds(s, salvador, 90_000)).toBe(90);
  });

  it("endPause é idempotente sem pausa em curso, e endPeriod fecha sozinho uma pausa esquecida aberta", () => {
    let s = createLiveMatchState([salvador]);
    s = toggleTitular(s, salvador, 0);
    s = goLive(s);
    s = resumeOrStart(s, 0);
    const before = s;
    s = endPause(s, 5_000); // nada para fechar — no-op
    expect(s).toBe(before);

    s = pause(s, 10_000, "Pedido de Tempo — Nós", "tempo_nos");
    s = endPeriod(s, SUB15, 40_000); // esqueceu de fechar a pausa antes de terminar a parte
    expect(s.activePause).toBeNull();
    expect(s.events.some((e) => e.type === "fim_pausa")).toBe(true);
    // 30s de pausa (10_000 -> 40_000) descontados do tempo em quadra da parte 1
    expect(playerCurrentSeconds(s, salvador, 999_000)).toBe(10);
  });

  it("doGoal e doOppGoal recalculam o placar a partir dos eventos", () => {
    let s = createLiveMatchState([salvador]);
    s = toggleTitular(s, salvador, 0);
    s = goLive(s);
    s = resumeOrStart(s, 0);
    s = doGoal(s, salvador, null, 5_000);
    s = doOppGoal(s, 8_000);
    s = doGoal(s, salvador, null, 12_000);
    expect(s.score).toEqual({ nos: 2, advers: 1 });
  });

  it(
    "REGRESSÃO — dois atletas com o mesmo número de camisola marcam golos e são creditados " +
      "corretamente cada um ao seu próprio id, mesmo com o mesmo número de exibição",
    () => {
      let s = createLiveMatchState([salvador, joao]);
      s = toggleTitular(s, salvador, 0);
      s = toggleTitular(s, joao, 0);
      s = goLive(s);
      s = resumeOrStart(s, 0);
      s = doGoal(s, salvador, joao, 10_000); // Salvador marca, João assiste
      s = doGoal(s, joao, salvador, 20_000); // João marca, Salvador assiste
      const golosSalvador = s.events.filter((e) => e.type === "golo" && e.playerId === salvador);
      const golosJoao = s.events.filter((e) => e.type === "golo" && e.playerId === joao);
      expect(golosSalvador).toHaveLength(1);
      expect(golosJoao).toHaveLength(1);
      expect(s.score).toEqual({ nos: 2, advers: 0 });
    }
  );

  it("cartão vermelho tira o atleta de campo e assenta o tempo dele; amarelo não tira", () => {
    let s = createLiveMatchState([salvador, joao]);
    s = toggleTitular(s, salvador, 0);
    s = toggleTitular(s, joao, 0);
    s = goLive(s);
    s = resumeOrStart(s, 0);
    s = doCard(s, joao, "amarelo", 5_000);
    expect(s.onCourt).toContain(joao);

    s = doCard(s, joao, "vermelho", 10_000);
    expect(s.onCourt).not.toContain(joao);
    expect(playerCurrentSeconds(s, joao, 999_000)).toBe(10); // parou de contar aos 10s
    expect(playerCurrentSeconds(s, salvador, 999_000)).toBe(999); // salvador continua em campo
  });

  it("doFoul incrementa periodFouls e regista o evento", () => {
    let s = createLiveMatchState([salvador]);
    s = toggleTitular(s, salvador, 0);
    s = goLive(s);
    s = resumeOrStart(s, 0);
    s = doFoul(s, salvador, 1_000);
    s = doFoul(s, salvador, 2_000);
    expect(s.periodFouls).toBe(2);
  });

  it("doFoulSuffered incrementa periodFoulsAdvers, separado de periodFouls", () => {
    let s = createLiveMatchState([salvador]);
    s = toggleTitular(s, salvador, 0);
    s = goLive(s);
    s = resumeOrStart(s, 0);
    s = doFoul(s, salvador, 1_000);
    s = doFoulSuffered(s, salvador, 2_000);
    s = doFoulSuffered(s, salvador, 3_000);
    expect(s.periodFouls).toBe(1);
    expect(s.periodFoulsAdvers).toBe(2);
    expect(foulsInPeriod(s.events, 1)).toEqual({ nos: 1, advers: 2 });
  });

  it("endPeriod reinicia periodFouls e periodFoulsAdvers para a parte seguinte", () => {
    let s = createLiveMatchState([salvador]);
    s = toggleTitular(s, salvador, 0);
    s = goLive(s);
    s = resumeOrStart(s, 0);
    s = doFoul(s, salvador, 1_000);
    s = doFoulSuffered(s, salvador, 2_000);
    s = endPeriod(s, SUB15, 3_000);
    expect(s.periodFouls).toBe(0);
    expect(s.periodFoulsAdvers).toBe(0);
    // Os eventos da parte 1 continuam contáveis por período — não desaparecem.
    expect(foulsInPeriod(s.events, 1)).toEqual({ nos: 1, advers: 1 });
    expect(foulsInPeriod(s.events, 2)).toEqual({ nos: 0, advers: 0 });
  });

  it("doEnter põe um jogador em campo sem ninguém sair, só se houver vaga (<5)", () => {
    let s = createLiveMatchState([salvador, joao]);
    s = toggleTitular(s, salvador, 0);
    s = goLive(s);
    s = resumeOrStart(s, 0);
    s = doEnter(s, joao, 10_000);
    expect(s.onCourt).toEqual([salvador, joao]);
    expect(playerCurrentSeconds(s, joao, 20_000)).toBe(10);

    // com 5 em campo, doEnter não faz nada
    let full = createLiveMatchState(["p1", "p2", "p3", "p4", "p5", "p6"]);
    ["p1", "p2", "p3", "p4", "p5"].forEach((id) => (full = toggleTitular(full, id, 0)));
    full = goLive(full);
    full = resumeOrStart(full, 0);
    const before = full.onCourt;
    full = doEnter(full, "p6", 5_000);
    expect(full.onCourt).toBe(before);
  });

  it("substituição assenta o tempo de quem sai e começa a contar para quem entra", () => {
    let s = createLiveMatchState([salvador, suplente]);
    s = toggleTitular(s, salvador, 0);
    s = goLive(s);
    s = resumeOrStart(s, 0);
    s = doSub(s, salvador, suplente, 15_000);
    expect(s.onCourt).toEqual([suplente]);
    expect(playerCurrentSeconds(s, salvador, 999_000)).toBe(15);
    expect(playerCurrentSeconds(s, suplente, 25_000)).toBe(10);
  });

  it(
    "REGRESSÃO — futsal permite entrar e sair várias vezes: o tempo de um " +
      "atleta soma TODAS as suas passagens em campo, nunca reinicia quando ele " +
      "volta a entrar depois de já ter saído.",
    () => {
      let s = createLiveMatchState([salvador, suplente]);
      s = toggleTitular(s, salvador, 0);
      s = goLive(s);
      s = resumeOrStart(s, 0);
      s = doSub(s, salvador, suplente, 15_000); // salvador joga 15s, sai; suplente entra
      s = doSub(s, suplente, salvador, 40_000); // suplente joga 25s, sai; salvador volta a entrar
      s = doSub(s, salvador, suplente, 70_000); // salvador joga mais 30s (2ª passagem), sai de novo

      expect(s.onCourt).toEqual([suplente]);
      expect(playerCurrentSeconds(s, salvador, 999_000)).toBe(15 + 30); // duas passagens somadas, já fora
      expect(playerCurrentSeconds(s, suplente, 70_000)).toBe(25); // 1ª passagem assentada, 2ª ainda não rendeu tempo
    }
  );

  it("atendimento (lesão) regista início e fim com a duração certa (tempo de jogo, relógio a correr)", () => {
    let s = createLiveMatchState([salvador]);
    s = toggleTitular(s, salvador, 0);
    s = goLive(s);
    s = resumeOrStart(s, 0); // relógio de jogo começa a correr a partir de nowMs=0
    s = startTreatment(s, salvador, 5_000);
    expect(s.treatment?.playerId).toBe(salvador);
    s = endTreatment(s, 20_000);
    expect(s.treatment).toBeNull();
    expect(s.events.at(-1)?.durSec).toBe(15);
  });
});

describe("liveMatch — fim de parte", () => {
  it("endPeriod assenta o tempo, zera o relógio e avança a parte (ainda não é a última)", () => {
    let s = createLiveMatchState([salvador]);
    s = toggleTitular(s, salvador, 0);
    s = goLive(s);
    s = resumeOrStart(s, 0);
    s = endPeriod(s, SUB15, 600_000); // 10 min de parte, formato de 2 partes
    expect(s.period).toBe(2);
    expect(s.finished).toBe(false);
    expect(s.clock.elapsedMs).toBe(0);
    expect(s.clock.running).toBe(false);
    expect(playerCurrentSeconds(s, salvador, 999_999_999)).toBe(600); // assentado, não continua contando
  });

  it("cinco em quadra o tempo todo: soma dos minutos bate com 5× a duração da parte", () => {
    const ids = ["p1", "p2", "p3", "p4", "p5"];
    let s = createLiveMatchState(ids);
    ids.forEach((id) => (s = toggleTitular(s, id, 0)));
    s = goLive(s);
    s = resumeOrStart(s, 0);
    const durMs = 300_000; // 5 minutos
    s = endPeriod(s, SUB15, durMs);
    const total = ids.reduce((acc, id) => acc + playerCurrentSeconds(s, id, durMs), 0);
    expect(total).toBe((durMs / 1000) * 5);
  });

  it(
    "REGRESSÃO (bug relatado) — terminar a 2ª parte de um formato de 2 partes termina o jogo, " +
      "não avança para uma 3ª parte indefinidamente. Cada escalão/equipa respeita o seu próprio period_count.",
    () => {
      let s = createLiveMatchState([salvador]);
      s = toggleTitular(s, salvador, 0);
      s = goLive(s);
      s = resumeOrStart(s, 0);
      s = endPeriod(s, SUB15, 1_500_000); // fim da 1ª parte (25 min)
      expect(s.finished).toBe(false);
      expect(s.period).toBe(2);

      s = resumeOrStart(s, 1_500_000);
      s = endPeriod(s, SUB15, 3_000_000); // fim da 2ª parte
      expect(s.finished).toBe(true);
      expect(s.period).toBe(2); // não vira 3 — o jogo simplesmente terminou

      // Sub-13 com partes mais curtas também respeita o SEU period_count (2), não um valor global fixo.
      let s13 = createLiveMatchState([salvador]);
      s13 = toggleTitular(s13, salvador, 0);
      s13 = goLive(s13);
      s13 = resumeOrStart(s13, 0);
      s13 = endPeriod(s13, SUB13, 1_200_000);
      s13 = resumeOrStart(s13, 1_200_000);
      s13 = endPeriod(s13, SUB13, 2_400_000);
      expect(s13.finished).toBe(true);
    }
  );

  it("com prolongamento configurado, terminar a 2ª parte NÃO termina o jogo — só a última parte do prolongamento termina", () => {
    let s = createLiveMatchState([salvador]);
    s = toggleTitular(s, salvador, 0);
    s = goLive(s);
    s = resumeOrStart(s, 0);
    s = endPeriod(s, COM_PROLONGAMENTO, 1_500_000); // fim da 1ª parte
    expect(s.finished).toBe(false);
    s = resumeOrStart(s, 1_500_000);
    s = endPeriod(s, COM_PROLONGAMENTO, 3_000_000); // fim da 2ª parte — ainda não é a última (há prolongamento)
    expect(s.finished).toBe(false);
    expect(s.period).toBe(3);

    s = resumeOrStart(s, 3_000_000);
    s = endPeriod(s, COM_PROLONGAMENTO, 3_300_000); // fim do prolongamento 1
    expect(s.finished).toBe(false);
    expect(s.period).toBe(4);

    s = resumeOrStart(s, 3_300_000);
    s = endPeriod(s, COM_PROLONGAMENTO, 3_600_000); // fim do prolongamento 2 — agora sim termina
    expect(s.finished).toBe(true);
    expect(s.period).toBe(4);
  });
});

describe("liveMatch — captura detalhada (spec 009)", () => {
  const F: MatchFormat = { periodCount: 2, periodMinutes: 25, overtimePeriodCount: 0, overtimeMinutes: 0 };
  function started() {
    let s = createLiveMatchState([salvador, joao, guarda, "x", "y", suplente]);
    for (const id of [salvador, joao, guarda, "x", "y"]) s = toggleTitular(s, id, 1);
    return resumeOrStart(goLive(s), 1000);
  }

  it("remate: desfecho e zona, só de quem está em quadra", () => {
    let s = doRemate(started(), joao, "fora", 61000, 7);
    expect(s.events.at(-1)).toMatchObject({ type: "remate", playerId: joao, desfecho: "fora", zona: 7, min: 1 });
    const n = s.events.length;
    expect(doRemate(s, suplente, "fora", 62000).events).toHaveLength(n);
    expect(doRemate(s, joao, "golo" as never, 62000).events).toHaveLength(n);
    s = doRemate(s, joao, "bloqueado", 63000, 13);
    expect(s.events.at(-1)!.zona).toBeUndefined();
  });

  it("remate do adversário (sem jogador) e defesa do GR", () => {
    let s = doRemateAdv(started(), "bloqueado", 2000, 3);
    expect(s.events.at(-1)).toMatchObject({ type: "remate_adv", playerId: null, desfecho: "bloqueado", zona: 3 });
    expect(doRemateAdv(s, "defendido" as never, 2000).events).toHaveLength(s.events.length);
    s = doDefesa(s, guarda, 3000);
    expect(s.events.at(-1)).toMatchObject({ type: "defesa", playerId: guarda });
    expect(doDefesa(s, suplente, 3000).events).toHaveLength(s.events.length);
  });

  it("saída 1x1 do GR", () => {
    const s = doSaida(started(), guarda, "ganha", 2000, 2);
    expect(s.events.at(-1)).toMatchObject({ type: "saida", playerId: guarda, resultado: "ganha", zona: 2 });
  });

  it("transição: campos obrigatórios e nunca de um jogador", () => {
    const s0 = started();
    const s = doTransicao(s0, "ofensiva", "perdida", "3x1", 2000);
    expect(s.events.at(-1)).toMatchObject({ type: "transicao", playerId: null, dir: "ofensiva", resultado: "perdida", transicaoNumeros: "3x1" });
    expect(doTransicao(s0, "ofensiva", "perdida", "", 2000)).toBe(s0);
    expect(doTransicao(s0, "ofensiva", "perdida", "9x0", 2000)).toBe(s0);
    expect(doTransicao(s0, "lateral" as never, "ganha", "2x1", 2000)).toBe(s0);
  });

  it("perda/recuperação por terço, sem jogador", () => {
    const s0 = started();
    const s = doRecuperacao(doPerda(s0, "defesa", 2000), "ataque", 3000);
    expect(s.events.slice(-2).map((e) => [e.type, e.zona3, e.playerId])).toEqual([
      ["perda", "defesa", null],
      ["recuperacao", "ataque", null],
    ]);
    expect(doPerda(s0, "lateral" as never, 2000)).toBe(s0);
  });

  it("zona opcional em faltas e cartões", () => {
    let s = doFoul(started(), joao, 2000, 9);
    s = doFoulSuffered(s, joao, 3000, 4);
    s = doCard(s, joao, "amarelo", 4000, 12);
    expect(s.events.slice(-3).map((e) => e.zona)).toEqual([9, 4, 12]);
    expect(doFoul(s, joao, 5000).events.at(-1)!.zona).toBeUndefined();
  });

  it("goleiro-linha: duração; não abre dois; fecha sozinho no fim da parte", () => {
    let s = doGoleiroLinhaInicio(started(), 11000); // ms 10000
    expect(goleiroLinhaAtivo(s.events, 1)).not.toBeNull();
    expect(doGoleiroLinhaInicio(s, 12000)).toBe(s);
    s = doGoleiroLinhaFim(s, 41000);
    expect(s.events.at(-1)).toMatchObject({ type: "goleiro_linha_fim", durSec: 30 });
    expect(goleiroLinhaAtivo(s.events, 1)).toBeNull();
    s = doGoleiroLinhaInicio(s, 51000);
    s = endPeriod(s, F, 61000);
    expect(s.events.slice(-2).map((e) => e.type)).toEqual(["goleiro_linha_fim", "fim_periodo"]);
    expect(s.events.at(-2)!.durSec).toBe(10);
  });
});

describe("liveMatch — trocas durante o pedido de tempo (jogo do Caxinas)", () => {
  const F: MatchFormat = { periodCount: 2, periodMinutes: 25, overtimePeriodCount: 0, overtimeMinutes: 0 };
  // Relógio a partir de t=1000 (resumeOrStart); ms de jogo = nowMs − 1000.
  function jogo(trocaEmMs: number) {
    let s = createLiveMatchState(["a", "b", "c", "d", "e", "f", "g"]);
    for (const id of ["a", "b", "c", "d", "e"]) s = toggleTitular(s, id, 1);
    s = resumeOrStart(goLive(s), 1000);
    s = pause(s, 1000 + 60_000, "Pedido de Tempo — Adversário", "tempo_advers");
    s = doSub(s, "a", "f", 1000 + trocaEmMs); // sai a, entra f — durante a pausa
    s = endPause(s, 1000 + 130_000);
    s = endPeriod(s, F, 1000 + 300_000);
    return s;
  }
  for (const [nome, t] of [["a meio da pausa", 100_000], ["no próprio fim da pausa", 130_000]] as const) {
    it(`troca ${nome}: quem sai fica com o tempo até ao início da pausa; quem entra só desde o recomeço; replay igual`, () => {
      const s = jogo(t);
      const sec = (st: typeof s, id: string) => Math.round(playerCurrentSeconds(st, id, 0));
      expect(sec(s, "a")).toBe(60);
      expect(sec(s, "f")).toBe(170);
      expect(sec(s, "b")).toBe(230);
      const r = replayEvents(s.convocadoIds, s.events, F);
      expect(Math.round(r.clockAcc.secondsPlayed["a"])).toBe(60);
      expect(Math.round(r.clockAcc.secondsPlayed["f"])).toBe(170);
      expect(Math.round(r.clockAcc.secondsPlayed["b"])).toBe(230);
    });
  }
});

describe("autogolo do adversário (golo nosso de 'Própria baliza')", () => {
  it("conta no placar, sem marcador nem assistência, e não conta para nenhum atleta", async () => {
    const { createLiveMatchState, resumeOrStart, doGoal } = await import("../src/liveMatch");
    const { buildRows } = await import("../src/rows");
    let s = createLiveMatchState(["a", "b"]);
    s = { ...s, onCourt: ["a", "b"] };
    s = resumeOrStart(s, 0);
    s = doGoal(s, "a", "b", 10_000, "ppb");
    const ev = s.events.at(-1)!;
    expect(s.score.nos).toBe(1);
    expect(ev.type).toBe("golo");
    expect(ev.playerId).toBeNull();
    expect(ev.assistId).toBeNull();
    expect(typeof buildRows).toBe("function");
  });

  it("golo nosso sem marcador e sem 'Própria baliza' não é registado", async () => {
    const { createLiveMatchState, resumeOrStart, doGoal } = await import("../src/liveMatch");
    let s = createLiveMatchState(["a"]);
    s = { ...s, onCourt: ["a"] };
    s = resumeOrStart(s, 0);
    const antes = s.events.length;
    s = doGoal(s, null, null, 10_000, "org");
    expect(s.events.length).toBe(antes);
    expect(s.score.nos).toBe(0);
  });

  it("descrição: 'GOLO — autogolo do adversário'", async () => {
    const { createEvent } = await import("../src/events");
    const { describeEvents } = await import("../src/report");
    const ev = createEvent("golo", null, 10_000, 1, 0, { tipo: "ppb" });
    const d = describeEvents([ev], () => undefined);
    expect([...d.values()].join(" ")).toContain("GOLO — autogolo do adversário");
  });
});
