// Linha do tempo visual do jogo — porta de buildTimelineData/buildTimelineHtml
// do banco.html. Reconstrói, a partir só do registo cronológico (nunca de uma
// grelha manual de minutos), quem esteve em quadra minuto a minuto em cada
// parte, com golos/cartões/faltas marcados no segundo exato.
import { eventosEfetivos } from "./annul";
import { tipoGoloLabel } from "./goalTypes";
import { isTimeoutPause } from "./liveMatch";
import { periodLabel } from "./matchFormat";
import { fmtMinSec } from "./time";
import type { MatchEvent, Player } from "./types";

export interface TimelinePlayerBar {
  id: string;
  num: string;
  name: string;
  intervals: [number, number][];
  totalSec: number;
}

export interface TimelineGoal {
  sec: number;
  side: "nos" | "adv";
  scorerId: string | null;
  assistId: string | null;
  tipo: string | null;
  zona: number | null;
  transicaoNumeros: string | null;
  transicaoBalizaDeserta: boolean;
  marcha: [number, number];
}

export interface TimelineCard {
  sec: number;
  playerId: string;
  kind: "amarelo" | "vermelho";
}

export interface TimelineFoul {
  sec: number;
  playerId: string;
  /** "cometida" = o atleta cometeu a falta; "sofrida" = o atleta sofreu a falta. */
  kind: "cometida" | "sofrida";
  /** Contagem incremental dentro da PARTE (nunca do jogo todo — a acumulação de
   *  faltas de equipa, que conta pra dupla-penalidade, reinicia a cada parte). */
  count: number;
}

export interface TimelinePause {
  start: number;
  end: number;
  label: string | null;
  /** "tempo_nos"/"tempo_advers" = pedido de tempo de verdade; qualquer outro valor (ex.: "outro", ou "atendimento" — este sintetizado a partir de lesao_inicio/lesao_fim, nunca grava um evento "pausa" de verdade) é pausa por outro motivo — distingue o estilo visual da faixa, já que nem toda pausa é um pedido de tempo. */
  reasonId: string | null;
}

export interface TimelineHalf {
  label: string;
  durSec: number;
  players: TimelinePlayerBar[];
  goals: TimelineGoal[];
  cards: TimelineCard[];
  fouls: TimelineFoul[];
  pauses: TimelinePause[];
}

export function buildTimelineData(allEvents: MatchEvent[], playersList: Player[], titularIds: string[]): TimelineHalf[] {
  // Sem os lances anulados pelo "−" da Consola (ex.: um golo sofrido anulado
  // não aparece no marcador nem na barra) — ver annul.ts.
  const events = eventosEfetivos(allEvents);
  const byId = new Map(playersList.map((p) => [p.id, p]));
  const periods = new Map<number, MatchEvent[]>();
  events.forEach((e) => {
    const per = e.period || 1;
    if (!periods.has(per)) periods.set(per, []);
    periods.get(per)!.push(e);
  });
  const periodNums = [...periods.keys()].sort((a, b) => a - b);
  const periodDur = new Map<number, number>();
  events.forEach((e) => {
    // Pelo ms do próprio fim, não pelo `duracaoSec` gravado — esse fica velho
    // se a Registo corrigir a hora do fim (ver duracoesDerivadas em report.ts).
    if (e.type === "fim_periodo") periodDur.set(e.period || 1, e.ms ? Math.round(e.ms / 1000) : e.duracaoSec || 0);
  });

  const onCourtSet = new Set(titularIds);
  let runningNos = 0;
  let runningAdv = 0;
  const halves: TimelineHalf[] = [];

  periodNums.forEach((per) => {
    // Mesma ordem do replay (ms, depois ts) para lances no mesmo milissegundo.
    const evs = (periods.get(per) || []).slice().sort((a, b) => (a.ms || 0) - (b.ms || 0) || (a.ts || 0) - (b.ts || 0));
    const maxMs = evs.reduce((m, e) => Math.max(m, e.ms || 0), 0);
    const durSec = periodDur.get(per) || Math.ceil(maxMs / 1000) || 60;

    // O kickoff da parte pode trazer um cinco inicial diferente de quem terminou a
    // parte anterior em quadra (o treinador troca a equipa no intervalo, ou corrige
    // "Em quadra" do kickoff no corretor) — sem isto, onCourtSet ficava só herdado
    // da parte anterior e ignorava a troca, fazendo quem entrou de início na nova
    // parte perder o tempo todo até a primeira substituição que o "tocasse" (ver
    // replayEvents/describeEvents, que já tratavam o kickoff corretamente).
    const kickoff = evs.find((e) => e.type === "kickoff");
    if (kickoff?.lineup) {
      onCourtSet.clear();
      kickoff.lineup.forEach((id) => onCourtSet.add(id));
    }

    const openStart = new Map<string, number>();
    onCourtSet.forEach((id) => openStart.set(id, 0));
    const intervals = new Map<string, [number, number][]>();
    const goals: TimelineGoal[] = [];
    const cards: TimelineCard[] = [];
    const fouls: TimelineFoul[] = [];
    let foulsCometidas = 0;
    let foulsSofridas = 0;
    // Pedido de tempo NUNCA para o relógio de jogo de verdade (ver liveMatch.ts) —
    // é descontado depois do tempo em quadra de quem estava dentro. Aqui, na
    // timeline, o mesmo efeito é um corte no intervalo aberto: fecha tudo na
    // "pausa" e só reabre no "fim_pausa", criando o buraco na barra visual e
    // tirando esse trecho da soma de minutos — sem isto, a timeline mostrava
    // mais minutos do que o Resumo principal (que já descontava via clockAcc).
    // Isso só vale pra pedido de tempo de verdade (ver isTimeoutPause) — outro
    // motivo (atendimento, árbitro...) não corta a barra: quem ficou em
    // quadra continua contando os minutos, só a faixa de aviso é mostrada.
    let paused = false;
    let pauseStart = 0;
    let pauseLabel: string | null = null;
    let pauseReasonId: string | null = null;
    const pauses: TimelinePause[] = [];
    // Atendimento médico (lesao_inicio/lesao_fim) é um mecanismo separado da
    // "pausa" genérica (ver LiveMatch.tsx — botão próprio "Iniciar/Terminar
    // atendimento" por atleta, nunca passa por pause()/endPause()), mas pro
    // propósito da timeline é a mesma coisa visual: uma faixa de "jogo parado
    // por outro motivo" (reasonId "atendimento", mesmo estilo de "outro" —
    // ver isTimeoutPause). Nunca corta a barra de ninguém (ver liveMatch.ts
    // isTimeoutPause): quem fica em quadra continua contando os minutos.
    let treatmentStart: number | null = null;
    let treatmentPlayerId: string | null = null;

    evs.forEach((e) => {
      const sec = (e.ms || 0) / 1000;
      if (e.type === "pausa") {
        const isTimeout = isTimeoutPause(e.reasonId);
        paused = isTimeout;
        pauseStart = sec;
        pauseLabel = e.label ?? null;
        pauseReasonId = e.reasonId ?? null;
        if (isTimeout) {
          onCourtSet.forEach((id) => {
            if (openStart.has(id)) {
              const arr = intervals.get(id) || [];
              arr.push([openStart.get(id)!, sec]);
              intervals.set(id, arr);
              openStart.delete(id);
            }
          });
        }
      } else if (e.type === "fim_pausa") {
        const wasTimeout = paused;
        paused = false;
        pauses.push({ start: pauseStart, end: sec, label: pauseLabel, reasonId: pauseReasonId });
        if (wasTimeout) {
          onCourtSet.forEach((id) => {
            if (!openStart.has(id)) openStart.set(id, sec);
          });
        }
      } else if (e.type === "substituicao") {
        const inId = e.playerId!;
        const outId = e.outId ?? null;
        if (outId && openStart.has(outId)) {
          const arr = intervals.get(outId) || [];
          arr.push([openStart.get(outId)!, sec]);
          intervals.set(outId, arr);
          openStart.delete(outId);
        }
        if (outId) onCourtSet.delete(outId);
        onCourtSet.add(inId);
        // Se entrou durante um pedido de tempo em curso, o intervalo dele só abre
        // no fim_pausa (senão contaria o próprio tempo parado como jogado).
        // Uma entrada repetida de quem já está a contar não recomeça a contagem
        // (mesma regra do replay).
        if (!paused && !openStart.has(inId)) openStart.set(inId, sec);
      } else if (e.type === "cartao_vermelho") {
        cards.push({ sec, playerId: e.playerId!, kind: "vermelho" });
        if (e.playerId && openStart.has(e.playerId)) {
          const arr = intervals.get(e.playerId) || [];
          arr.push([openStart.get(e.playerId)!, sec]);
          intervals.set(e.playerId, arr);
          openStart.delete(e.playerId);
        }
        // Expulso durante um pedido de tempo (contagem já fechada): sai da quadra
        // na mesma, senão o fim_pausa reabria-lhe a contagem.
        if (e.playerId) onCourtSet.delete(e.playerId);
      } else if (e.type === "cartao_amarelo") {
        cards.push({ sec, playerId: e.playerId!, kind: "amarelo" });
      } else if (e.type === "falta") {
        foulsCometidas++;
        fouls.push({ sec, playerId: e.playerId!, kind: "cometida", count: foulsCometidas });
      } else if (e.type === "falta_sofrida") {
        foulsSofridas++;
        fouls.push({ sec, playerId: e.playerId!, kind: "sofrida", count: foulsSofridas });
      } else if (e.type === "lesao_inicio") {
        treatmentStart = sec;
        treatmentPlayerId = e.playerId ?? null;
      } else if (e.type === "lesao_fim") {
        if (treatmentStart != null) {
          const p = treatmentPlayerId ? byId.get(treatmentPlayerId) : undefined;
          pauses.push({
            start: treatmentStart,
            end: sec,
            label: p ? `Atendimento — #${p.num} ${p.name}` : "Atendimento",
            reasonId: "atendimento",
          });
        }
        treatmentStart = null;
        treatmentPlayerId = null;
      } else if (e.type === "golo" || e.type === "golo_sofrido") {
        if (e.type === "golo") runningNos++;
        else runningAdv++;
        goals.push({
          sec,
          side: e.type === "golo" ? "nos" : "adv",
          scorerId: e.type === "golo" ? e.playerId : null,
          assistId: e.type === "golo" ? e.assistId ?? null : null,
          tipo: e.tipo ?? null,
          zona: e.zona ?? null,
          transicaoNumeros: e.transicaoNumeros ?? null,
          transicaoBalizaDeserta: e.transicaoBalizaDeserta ?? false,
          marcha: [runningNos, runningAdv],
        });
      }
    });

    openStart.forEach((start, id) => {
      const arr = intervals.get(id) || [];
      arr.push([start, durSec]);
      intervals.set(id, arr);
    });

    const playersOut: TimelinePlayerBar[] = [...intervals.entries()]
      .map(([id, ivs]) => {
        const p = byId.get(id);
        const totalSec = ivs.reduce((acc, iv) => acc + Math.max(0, iv[1] - iv[0]), 0);
        return { id, num: p?.num ?? "?", name: p?.name ?? "?", intervals: ivs, totalSec };
      })
      .sort((a, b) => (parseInt(a.num, 10) || 999) - (parseInt(b.num, 10) || 999));

    halves.push({ label: periodLabel(per), durSec, players: playersOut, goals, cards, fouls, pauses });
  });

  return halves;
}

export interface TimelineMatchInfo {
  jornada?: string | null;
  date?: string | null;
  adversario?: string | null;
  local?: string | null;
  /** Nome/sigla do clube (ex.: "AAL") — este é um relatório estatístico que
   *  pode ser partilhado fora do app, então nunca deve mostrar "Nós" fixo. */
  ourLabel?: string | null;
}

function esc(s: unknown): string {
  return (s == null ? "" : String(s)).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

/** "Transição 3x1 (baliza deserta)" quando dá pra detalhar; senão só o rótulo normal do tipo. */
function goalTipoLabelComDetalhe(g: TimelineGoal): string | null {
  const lbl = tipoGoloLabel(g.tipo);
  if (!lbl || g.tipo !== "trs") return lbl;
  const numeros = g.transicaoNumeros ? ` ${g.transicaoNumeros}` : "";
  const deserta = g.transicaoBalizaDeserta ? " (baliza deserta)" : "";
  return `${lbl}${numeros}${deserta}`;
}

/** Página HTML autónoma (sem JS de runtime) com a timeline visual de todas as partes de um jogo. */
/**
 * Linha por baixo do título de cada parte: as pausas (duração; pedidos de
 * tempo acima de 1:00 em destaque) e o tempo efetivo da parte = duração
 * registada − pedidos de tempo (o que conta para os minutos dos atletas).
 */
function pausesSummaryHtml(half: TimelineHalf): string {
  if (!half.pauses.length) return "";
  const desconto = half.pauses.filter((p) => isTimeoutPause(p.reasonId)).reduce((a, p) => a + Math.max(0, p.end - p.start), 0);
  const itens = half.pauses
    .map((p) => {
      const dur = Math.max(0, p.end - p.start);
      const isTimeout = isTimeoutPause(p.reasonId);
      const acima = isTimeout ? Math.max(0, Math.round(dur) - 60) : 0;
      return (
        `<span class="pz${isTimeout ? "" : " other"}${acima > 0 ? " long" : ""}">${esc(p.label || "Pausa")} ${fmtMinSec(p.start * 1000)}–${fmtMinSec(p.end * 1000)} · ` +
        `<b>${fmtMinSec(dur * 1000)}</b>${acima > 0 ? ` <em>+${fmtMinSec(acima * 1000)}</em>` : ""}${isTimeout ? "" : " (não desconta)"}</span>`
      );
    })
    .join("");
  return (
    `<div class="half-pauses">${itens}` +
    `<span class="eff">Tempo efetivo: <b>${fmtMinSec(Math.max(0, half.durSec - desconto) * 1000)}</b></span></div>`
  );
}

export function buildTimelineHtml(
  matchInfo: TimelineMatchInfo,
  halves: TimelineHalf[],
  scoreNos: number,
  scoreAdv: number,
  playerById: (id: string) => Player | undefined,
  /** Total de segundos previstos por atleta (plannedSecondsByPlayer dos stints do plano de rotação) — opcional, só existe quando o jogo teve um plano montado em "Planear rotações". */
  plannedTotalByPlayer: Record<string, number> = {}
): string {
  function pct2(sec: number, dur: number): string {
    return `${((Math.min(sec, dur) / dur) * 100).toFixed(2)}%`;
  }
  /** "1ª Parte" -> "1ª", "Prolongamento 1" -> "Prol.1" — cabe no cabeçalho da tabela. */
  function halfShortLabel(label: string): string {
    if (label.endsWith(" Parte")) return label.replace(" Parte", "");
    return label.replace("Prolongamento ", "Prol.");
  }
  const ourLabel = matchInfo.ourLabel || "Nós";

  // Por parte, não só o total — dá pra ver de relance se o atleta jogou mais na
  // 1ª ou na 2ª, sem abrir a barra de cada parte lá em cima (mesma quebra já
  // usada no Resumo dentro do app).
  const totalsByPid = new Map<string, { id: string; num: string; name: string; perHalf: number[]; totalSec: number; golos: number }>();
  halves.forEach((half, i) => {
    half.players.forEach((p) => {
      const t = totalsByPid.get(p.id) || { id: p.id, num: p.num, name: p.name, perHalf: halves.map(() => 0), totalSec: 0, golos: 0 };
      t.perHalf[i] = p.totalSec || 0;
      t.totalSec += p.totalSec || 0;
      totalsByPid.set(p.id, t);
    });
    // Golos por atleta, somados de todas as partes — só existia o registo golo a
    // golo (ver goalsRows mais abaixo); junta aqui pra dar o total por atleta
    // de relance, igual à coluna "G" do Resumo dentro do app.
    half.goals.forEach((g) => {
      if (!g.scorerId) return;
      const t = totalsByPid.get(g.scorerId);
      if (t) t.golos += 1;
      else {
        const p = playerById(g.scorerId);
        totalsByPid.set(g.scorerId, {
          id: g.scorerId,
          num: p?.num ?? "?",
          name: p?.name ?? "?",
          perHalf: halves.map(() => 0),
          totalSec: 0,
          golos: 1,
        });
      }
    });
  });
  const totalsRows = [...totalsByPid.values()].sort((a, b) => b.totalSec - a.totalSec);

  // Guarda-redes nunca entra no plano de rotação (só as 4 vagas de linha —
  // ver ROTATION_SLOT_TYPES) — "planeado: 0" pra ele não é "sem plano ainda",
  // é categoricamente fora do que esta comparação mede, por isso fica fora
  // mesmo quando jogou o jogo inteiro (ver mesma exclusão no Resumo do app).
  // Sem NENHUM plano pra este jogo (nunca se montou "Planear rotações"), a secção
  // inteira fica fora — não só por atleta: sem isto, todo mundo aparecia com
  // "Planeado: 00:00" e uma diferença sem sentido, o mesmo problema que motivou
  // excluir o guarda-redes, só que pra todos (ver mesmo gate hasRotationPlan no Resumo do app).
  const hasPlan = Object.keys(plannedTotalByPlayer).length > 0;
  const plannedVsRealIds = hasPlan ? new Set([...Object.keys(plannedTotalByPlayer), ...totalsByPid.keys()]) : new Set<string>();
  const plannedVsRealRows = [...plannedVsRealIds]
    .filter((id) => playerById(id)?.pos !== "Guarda-Redes")
    .map((id) => {
      const p = playerById(id);
      const t = totalsByPid.get(id);
      const plannedSec = plannedTotalByPlayer[id] ?? 0;
      const realSec = t?.totalSec ?? 0;
      return { num: p?.num ?? t?.num ?? "?", name: p?.name ?? t?.name ?? "?", plannedSec, realSec, diffSec: realSec - plannedSec };
    })
    .filter((r) => r.plannedSec !== 0 || r.realSec !== 0)
    .sort((a, b) => b.realSec - a.realSec);
  const plannedVsRealHtml = plannedVsRealRows
    .map(
      (r) =>
        `<tr><td>#${esc(r.num)} ${esc(r.name)}</td>` +
        `<td class="num">${fmtMinSec(r.plannedSec * 1000)}</td>` +
        `<td class="num">${fmtMinSec(r.realSec * 1000)}</td>` +
        `<td class="num">${r.diffSec > 0 ? "+" : r.diffSec < 0 ? "−" : ""}${fmtMinSec(Math.abs(r.diffSec) * 1000)}</td></tr>`
    )
    .join("");
  const totalsHeadHtml = halves.map((h, i) => `<th class="num" title="${esc(h.label)}">${esc(halfShortLabel(h.label))}</th>`).join("");
  const totalsHtml = totalsRows
    .map(
      (t) =>
        `<tr><td>#${esc(t.num)} ${esc(t.name)}</td>` +
        // mm:ss, não minutos arredondados — arredondando parte a parte, a soma das
        // partes às vezes dava um minuto a mais ou a menos que o total (cada
        // arredondamento é independente). Em mm:ss a soma bate sempre, porque é a
        // mesma contagem de segundos, só formatada.
        t.perHalf.map((sec) => `<td class="num">${fmtMinSec(sec * 1000)}</td>`).join("") +
        `<td class="num">${fmtMinSec(t.totalSec * 1000)}</td>` +
        `<td class="num">${t.golos}</td></tr>`
    )
    .join("");

  const halvesHtml = halves
    .map((half) => {
      const foulsByPid = new Map<string, TimelineFoul[]>();
      half.fouls.forEach((f) => {
        (foulsByPid.get(f.playerId) || foulsByPid.set(f.playerId, []).get(f.playerId)!).push(f);
      });
      const cardsByPid = new Map<string, TimelineCard[]>();
      half.cards.forEach((c) => {
        (cardsByPid.get(c.playerId) || cardsByPid.set(c.playerId, []).get(c.playerId)!).push(c);
      });
      const goalsByScorerPid = new Map<string, TimelineGoal[]>();
      half.goals.forEach((g) => {
        if (g.scorerId) (goalsByScorerPid.get(g.scorerId) || goalsByScorerPid.set(g.scorerId, []).get(g.scorerId)!).push(g);
      });

      const marcha =
        '<div class="marcha-row">' +
        half.goals
          .map((g) => {
            const cls = g.side === "nos" ? "nos" : "adv";
            return `<span class="marcha-chip ${cls}">${g.marcha[0]}–${g.marcha[1]}<span class="t">· ${fmtMinSec(g.sec * 1000)}</span></span>`;
          })
          .join("") +
        "</div>";

      const step = half.durSec > 2400 ? 600 : half.durSec > 1200 ? 300 : 60;
      const ticks: number[] = [];
      for (let t = 0; t <= half.durSec; t += step) ticks.push(t);
      if (ticks[ticks.length - 1] !== half.durSec) ticks.push(half.durSec);
      const ruler = `<div class="ruler">${ticks
        .map((t) => `<span style="left:${pct2(t, half.durSec)}">${Math.round(t / 60)}′</span>`)
        .join("")}</div>`;

      // Linha própria com TODOS os golos (feitos e sofridos) juntos, entre a régua
      // e as linhas dos atletas — a bola no golo sofrido não tem atleta pra marcar,
      // e uma bola solta em cima da régua sobrepunha os números dos minutos. Usa o
      // mesmo pct2() do .track (não da régua), pra ficar alinhada com as marcas de
      // golo feito que continuam também na barra do marcador, mais abaixo.
      const goalsLaneHtml = half.goals
        .map((g) => {
          const isNos = g.side === "nos";
          const tipoLbl = isNos ? goalTipoLabelComDetalhe(g) : null;
          return `<div class="mk goal${isNos ? "" : " conceded"}" style="left:${pct2(g.sec, half.durSec)};" title="${
            isNos ? "Golo marcado" : "Golo sofrido"
          } — ${fmtMinSec(g.sec * 1000)}${tipoLbl ? ` · ${esc(tipoLbl)}` : ""}">⚽</div>`;
        })
        .join("");

      // Linha própria com todas as faltas (cometidas e sofridas) juntas, mostrando
      // a contagem ACUMULADA DENTRO DA PARTE (nunca do jogo todo) — é essa contagem
      // por parte que conta pra dupla-penalidade no futsal, então faz mais sentido
      // aqui do que o "F" que já marca cada falta na barra do próprio atleta.
      const foulsLaneHtml = half.fouls
        .map((f) => {
          const isSofrida = f.kind === "sofrida";
          return `<div class="mk foul ${isSofrida ? "sofrida" : "cometida"}" style="left:${pct2(
            f.sec,
            half.durSec
          )};" title="${isSofrida ? "Falta sofrida" : "Falta cometida"} — ${fmtMinSec(f.sec * 1000)} (${f.count}ª da parte)"><b>${
            f.count
          }</b></div>`;
        })
        .join("");

      // Mesmo pct2() das barras/marcas — nunca um calc() aproximado sobre a
      // linha inteira, que ficava desalinhado da faixa real do .track (esta
      // é mais estreita que a linha, já que reserva espaço pra coluna dos
      // minutos à direita).
      const pauseBandsHtml = half.pauses
        .map((p) => {
          const isTimeout = isTimeoutPause(p.reasonId);
          const title = p.label ? `${esc(p.label)} — ` : "Pausa — ";
          // Pedido de tempo acima de 1:00 (o que o árbitro acrescenta) em destaque:
          // é o que deixa quem jogou a parte toda abaixo da duração regulamentar.
          const acima = isTimeout ? Math.max(0, Math.round(p.end - p.start) - 60) : 0;
          return `<div class="pause-band${isTimeout ? "" : " other"}${acima > 0 ? " long" : ""}" style="left:${pct2(p.start, half.durSec)};width:${pct2(
            Math.max(0, p.end - p.start),
            half.durSec
          )};" title="${title}${fmtMinSec(p.start * 1000)} a ${fmtMinSec(p.end * 1000)} (${fmtMinSec(Math.max(0, p.end - p.start) * 1000)}${
            acima > 0 ? `, +${fmtMinSec(acima * 1000)} acima de 1:00` : ""
          })"></div>`;
        })
        .join("");

      const rows = half.players
        .map((p) => {
          const bars = p.intervals
            .map(
              (iv) =>
                `<div class="bar" style="left:${pct2(iv[0], half.durSec)};width:${pct2(iv[1] - iv[0], half.durSec)};" title="${esc(
                  p.name
                )} — ${fmtMinSec(iv[0] * 1000)} a ${fmtMinSec(iv[1] * 1000)}"></div>`
            )
            .join("");
          let marks = "";
          (goalsByScorerPid.get(p.id) || []).forEach((g) => {
            const tipoLbl = goalTipoLabelComDetalhe(g);
            marks += `<div class="mk goal" style="left:${pct2(g.sec, half.durSec)};" title="Golo — ${fmtMinSec(g.sec * 1000)}${
              tipoLbl ? ` · ${esc(tipoLbl)}` : ""
            }${g.zona ? ` · zona ${g.zona}` : ""}">⚽</div>`;
          });
          (cardsByPid.get(p.id) || []).forEach((c) => {
            const isRed = c.kind === "vermelho";
            marks += `<div class="mk card ${isRed ? "red" : "yellow"}" style="left:${pct2(c.sec, half.durSec)};" title="Cartão ${
              isRed ? "vermelho" : "amarelo"
            } — ${fmtMinSec(c.sec * 1000)}"></div>`;
          });
          (foulsByPid.get(p.id) || []).forEach((f) => {
            const isSofrida = f.kind === "sofrida";
            marks += `<div class="mk foul ${isSofrida ? "sofrida" : "cometida"}" style="left:${pct2(
              f.sec,
              half.durSec
            )};" title="${isSofrida ? "Falta sofrida" : "Falta cometida"} — ${fmtMinSec(f.sec * 1000)}"><b>F</b></div>`;
          });
          return (
            `<div class="row"><div class="label"><span class="num">${esc(p.num)}</span><span class="nm">${esc(p.name)}</span></div>` +
            `<div class="track">${pauseBandsHtml}${bars}${marks}</div>` +
            `<div class="mins" title="Minutos em quadra nesta parte">${Math.round((p.totalSec || 0) / 60)}'</div></div>`
          );
        })
        .join("");

      const goalsLaneRow = half.goals.length
        ? `<div class="row lane-row"><div class="label"><span class="nm">Golos</span></div>` +
          `<div class="track lane-track">${goalsLaneHtml}</div><div class="mins"></div></div>`
        : "";
      const foulsLaneRow = half.fouls.length
        ? `<div class="row lane-row"><div class="label"><span class="nm">Faltas</span></div>` +
          `<div class="track lane-track">${foulsLaneHtml}</div><div class="mins"></div></div>`
        : "";

      return (
        `<div class="half-block"><div class="half-title"><h2>${esc(half.label)}</h2>` +
        `<div class="dur">0′ – ${Math.round(half.durSec / 60)}′</div></div>` +
        pausesSummaryHtml(half) +
        marcha +
        ruler +
        goalsLaneRow +
        foulsLaneRow +
        `<div class="rows">${rows}</div></div>`
      );
    })
    .join("");

  let goalsRows = "";
  halves.forEach((half) => {
    half.goals.forEach((g) => {
      const isNos = g.side === "nos";
      const scorer = isNos && g.scorerId ? playerById(g.scorerId) : undefined;
      const assistente = isNos && g.assistId ? playerById(g.assistId) : undefined;
      goalsRows +=
        `<tr><td>${esc(half.label)}</td><td class="num">${fmtMinSec(g.sec * 1000)}</td>` +
        `<td class="${isNos ? "side-nos" : "side-adv"}">${isNos ? esc(ourLabel) : esc(matchInfo.adversario || "Adversário")}</td>` +
        `<td>${scorer ? `#${esc(scorer.num)} ${esc(scorer.name)}` : isNos && g.tipo === "ppb" ? "Autogolo do adversário" : "—"}</td>` +
        `<td>${assistente ? `#${esc(assistente.num)} ${esc(assistente.name)}` : "—"}</td>` +
        `<td>${esc(goalTipoLabelComDetalhe(g) ?? "—")}</td>` +
        `<td class="num">${g.zona || "—"}</td>` +
        `<td>${g.marcha[0]}–${g.marcha[1]}</td></tr>`;
    });
  });

  return (
    '<!doctype html><html lang="pt"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    `<title>Timeline — ${esc(matchInfo.adversario || "Jogo")}</title>` +
    "<style>" +
    ':root{color-scheme:light;--surface-1:#fcfcfb;--page:#f2f1ec;--text-primary:#0b0b0b;--text-secondary:#52514e;--muted:#898781;--grid:#e1e0d9;--border:rgba(11,11,11,.10);--series-1:#2a78d6;--good:#0ca30c;--critical:#d03b3b;--warning:#fab219;--pause:#fab219;--pause-other:#8a5fd1;--shadow:0 1px 2px rgba(11,11,11,.05),0 6px 20px rgba(11,11,11,.06);--label-w:132px;}' +
    '@media (prefers-color-scheme:dark){:root:not([data-theme="light"]){color-scheme:dark;--surface-1:#1a1a19;--page:#0d0d0d;--text-primary:#fff;--text-secondary:#c3c2b7;--muted:#898781;--grid:#2c2c2a;--border:rgba(255,255,255,.10);--series-1:#3987e5;--good:#0ca30c;--critical:#e66767;--warning:#c98500;--pause-other:#a07ee0;--shadow:0 1px 2px rgba(0,0,0,.35),0 8px 26px rgba(0,0,0,.4);}}' +
    ':root[data-theme="dark"]{color-scheme:dark;--surface-1:#1a1a19;--page:#0d0d0d;--text-primary:#fff;--text-secondary:#c3c2b7;--muted:#898781;--grid:#2c2c2a;--border:rgba(255,255,255,.10);--series-1:#3987e5;--good:#0ca30c;--critical:#e66767;--warning:#c98500;--pause-other:#a07ee0;--shadow:0 1px 2px rgba(0,0,0,.35),0 8px 26px rgba(0,0,0,.4);}' +
    "*{box-sizing:border-box;}body{margin:0;background:var(--page);color:var(--text-primary);font-family:system-ui,-apple-system,'Segoe UI',sans-serif;padding:20px 16px 40px;}" +
    ".wrap{max-width:920px;margin:0 auto;display:flex;flex-direction:column;gap:16px;}" +
    ".card{background:var(--surface-1);border:1px solid var(--border);border-radius:16px;box-shadow:var(--shadow);padding:18px;}" +
    ".hdr-top{display:flex;align-items:baseline;justify-content:space-between;gap:10px;flex-wrap:wrap;}" +
    ".hdr-top h1{font-size:15px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:var(--text-secondary);margin:0;}" +
    ".hdr-meta{font-size:12.5px;color:var(--muted);}" +
    ".scoreline{display:flex;align-items:center;justify-content:center;gap:18px;margin-top:14px;}" +
    ".team{flex:1;text-align:center;font-size:15px;font-weight:600;min-width:0;}.team.home{text-align:right;}.team.away{text-align:left;}" +
    ".score{font-size:34px;font-weight:800;font-variant-numeric:tabular-nums;letter-spacing:-.02em;white-space:nowrap;}.score .dash{color:var(--muted);font-weight:500;margin:0 6px;}" +
    ".subinfo{text-align:center;font-size:12px;color:var(--muted);margin-top:10px;line-height:1.5;}" +
    ".half-title{display:flex;align-items:center;justify-content:space-between;margin-bottom:10px;}" +
    ".half-title h2{font-size:13px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;margin:0;}" +
    ".half-title .dur{font-size:11.5px;color:var(--muted);font-variant-numeric:tabular-nums;}" +
    ".marcha-row{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:14px;}" +
    ".marcha-chip{font-size:11px;font-weight:700;font-variant-numeric:tabular-nums;padding:3px 8px;border-radius:20px;border:1px solid var(--border);display:flex;align-items:center;gap:4px;}" +
    ".marcha-chip.nos{color:var(--good);}.marcha-chip.adv{color:var(--critical);}.marcha-chip .t{color:var(--muted);font-weight:500;}" +
    ".ruler{display:flex;margin:0 0 4px var(--label-w);position:relative;height:16px;}" +
    ".ruler span{position:absolute;font-size:10px;color:var(--muted);transform:translateX(-50%);font-variant-numeric:tabular-nums;}" +
    ".row{display:flex;align-items:center;gap:8px;min-height:30px;}" +
    ".row .label{width:var(--label-w);flex:0 0 var(--label-w);display:flex;align-items:center;gap:6px;font-size:12px;overflow:hidden;}" +
    ".row .num{font-weight:800;font-size:10.5px;color:var(--surface-1);background:var(--text-secondary);width:18px;height:18px;border-radius:5px;display:flex;align-items:center;justify-content:center;flex:0 0 auto;}" +
    ".row .nm{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}" +
    ".row .mins{flex:0 0 30px;text-align:right;font-size:11px;font-weight:600;color:var(--text-secondary);font-variant-numeric:tabular-nums;}" +
    ".track{flex:1;position:relative;height:14px;border-radius:7px;background:var(--grid);}" +
    ".bar{position:absolute;top:0;height:14px;border-radius:7px;background:var(--series-1);}" +
    ".mk{position:absolute;top:50%;transform:translate(-50%,-50%);width:14px;height:14px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-size:8.5px;border:1.5px solid var(--surface-1);}" +
    ".mk.goal{background:var(--good);color:#fff;}" +
    ".mk.goal.conceded{background:var(--critical);}" +
    ".mk.card{width:5px;height:7px;border-radius:1px;border:none;}" +
    ".mk.card.yellow{background:var(--warning);}" +
    ".mk.card.red{background:var(--critical);}" +
    ".mk.foul{font-size:8px;font-weight:800;}" +
    ".mk.foul.cometida{background:var(--muted);color:#fff;}" +
    ".mk.foul.sofrida{background:var(--surface-1);color:var(--series-1);border-color:var(--series-1);}" +
    ".half-block{margin-top:18px;}.half-block:first-of-type{margin-top:4px;}.rows{display:flex;flex-direction:column;gap:6px;}" +
    ".pause-band{position:absolute;top:-6px;bottom:-6px;background:repeating-linear-gradient(45deg,var(--pause) 0,var(--pause) 4px,transparent 4px,transparent 9px);opacity:.4;border-left:1px dashed var(--pause);border-right:1px dashed var(--pause);}" +
    ".pause-band.other{background:repeating-linear-gradient(45deg,var(--pause-other) 0,var(--pause-other) 4px,transparent 4px,transparent 9px);border-left-color:var(--pause-other);border-right-color:var(--pause-other);}" +
    ".pause-band.long{background:repeating-linear-gradient(45deg,var(--warning) 0,var(--warning) 4px,transparent 4px,transparent 9px);opacity:.6;border-left-color:var(--warning);border-right-color:var(--warning);}" +
    ".half-pauses{display:flex;flex-wrap:wrap;gap:6px 10px;margin:4px 0 8px;font-size:11.5px;color:var(--text-secondary);}" +
    ".half-pauses .pz{padding:2px 6px;border-radius:6px;border:1px dashed var(--pause);}" +
    ".half-pauses .pz.other{border-color:var(--pause-other);}" +
    ".half-pauses .pz.long{border:1px solid var(--warning);background:color-mix(in srgb,var(--warning) 14%,transparent);}" +
    ".half-pauses .pz em{font-style:normal;font-weight:700;color:var(--warning);}" +
    ".half-pauses .eff{margin-left:auto;font-variant-numeric:tabular-nums;}" +
    ".lane-row{margin-bottom:2px;}" +
    ".lane-row .nm{color:var(--muted);font-size:11px;font-style:italic;}" +
    ".lane-track{background:transparent;}" +
    ".legend{display:flex;gap:16px;flex-wrap:wrap;margin-top:16px;padding-top:14px;border-top:1px solid var(--grid);font-size:11.5px;color:var(--text-secondary);}" +
    ".legend .it{display:flex;align-items:center;gap:6px;}.legend .sw{width:18px;height:8px;border-radius:4px;background:var(--series-1);}" +
    ".legend .sw.pause{background:repeating-linear-gradient(45deg,var(--pause) 0,var(--pause) 3px,transparent 3px,transparent 6px);border:1px dashed var(--pause);}" +
    ".legend .sw.pause.long{background:repeating-linear-gradient(45deg,var(--warning) 0,var(--warning) 3px,transparent 3px,transparent 6px);border-color:var(--warning);}" +
    ".legend .sw.pause.other{background:repeating-linear-gradient(45deg,var(--pause-other) 0,var(--pause-other) 3px,transparent 3px,transparent 6px);border-color:var(--pause-other);}" +
    ".legend .ball-sample{width:14px;height:14px;border-radius:50%;background:var(--critical);color:#fff;display:flex;align-items:center;justify-content:center;font-size:8.5px;flex:0 0 auto;}" +
    ".legend .mk-sample{width:14px;height:14px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-size:8px;font-weight:800;flex:0 0 auto;border:1.5px solid var(--surface-1);}" +
    ".legend .mk-sample.foul.cometida{background:var(--muted);color:#fff;}" +
    ".legend .mk-sample.foul.sofrida{background:var(--surface-1);color:var(--series-1);border-color:var(--series-1);}" +
    ".gtable{width:100%;border-collapse:collapse;font-size:12.5px;margin-top:4px;}" +
    ".gtable th,.gtable td{text-align:left;padding:7px 8px;border-bottom:1px solid var(--grid);}" +
    ".gtable th{color:var(--muted);font-weight:600;text-transform:uppercase;font-size:10px;letter-spacing:.04em;}" +
    ".gtable td.num,.gtable th.num{font-variant-numeric:tabular-nums;text-align:center;}" +
    ".gtable .side-nos{color:var(--good);font-weight:700;}.gtable .side-adv{color:var(--critical);font-weight:700;}" +
    ".tablewrap{overflow-x:auto;}.note{font-size:11.5px;color:var(--muted);line-height:1.5;margin-top:14px;}" +
    "@media (max-width:480px){:root{--label-w:96px;}.team{font-size:13px;}.score{font-size:26px;}}" +
    // Impressão/PDF: os navegadores por padrão descartam cor de fundo ao imprimir
    // (o utilizador teria de marcar "gráficos de fundo" no diálogo) — como as
    // barras azuis e a faixa de pausa só existem como background, sem isto ficam
    // invisíveis no PDF exportado. print-color-adjust força a impressão exata.
    "@media print{*{-webkit-print-color-adjust:exact!important;print-color-adjust:exact!important;color-adjust:exact!important;}body{background:#fff;}.card{box-shadow:none;border-color:#ddd;}}" +
    "</style></head><body><div class=\"wrap\">" +
    '<div class="card"><div class="hdr-top"><h1>Timeline de jogo</h1>' +
    `<div class="hdr-meta">${matchInfo.jornada ? `Jornada ${esc(matchInfo.jornada)} · ` : ""}${esc(matchInfo.date || "")}</div></div>` +
    `<div class="scoreline"><div class="team home">${esc(ourLabel)}</div>` +
    `<div class="score"><span>${scoreNos}</span><span class="dash">–</span><span>${scoreAdv}</span></div>` +
    `<div class="team away">${esc(matchInfo.adversario || "Adversário")}</div></div>` +
    (matchInfo.local ? `<div class="subinfo">${esc(matchInfo.local)}</div>` : "") +
    "</div>" +
    `<div class="card">${halvesHtml}` +
    '<div class="legend"><div class="it"><span class="sw"></span>Em quadra</div><div class="it">⚽ Golo marcado</div><div class="it">🟨/🟥 Cartão</div>' +
    '<div class="it"><span class="mk-sample foul cometida">F</span>Falta cometida</div><div class="it"><span class="mk-sample foul sofrida">F</span>Falta sofrida</div>' +
    '<div class="it"><span class="sw pause"></span>Pedido de tempo</div><div class="it"><span class="sw pause long"></span>Pedido de tempo acima de 1:00</div><div class="it"><span class="sw pause other"></span>Pausa (outro motivo)</div><div class="it"><span class="ball-sample">⚽</span>Golo sofrido</div></div>' +
    "</div>" +
    '<div class="card"><div class="half-title" style="margin-bottom:8px;"><h2>Minutos em quadra (total do jogo)</h2></div>' +
    `<div class="tablewrap"><table class="gtable"><thead><tr><th>Atleta</th>${totalsHeadHtml}<th class="num">Total</th><th class="num">Golos</th></tr></thead>` +
    `<tbody>${totalsHtml}</tbody></table></div></div>` +
    (plannedVsRealRows.length > 0
      ? '<div class="card"><div class="half-title" style="margin-bottom:8px;"><h2>Planeado vs. Real</h2></div>' +
        '<div class="tablewrap"><table class="gtable"><thead><tr><th>Atleta</th><th class="num">Planeado</th><th class="num">Real</th><th class="num">Diferença</th></tr></thead>' +
        `<tbody>${plannedVsRealHtml}</tbody></table></div></div>`
      : "") +
    '<div class="card"><div class="half-title" style="margin-bottom:8px;"><h2>Registo de golos</h2></div>' +
    '<div class="tablewrap"><table class="gtable"><thead><tr><th>Parte</th><th class="num">Tempo</th><th>Equipa</th><th>Marcador</th><th>Assist.</th><th>Tipo</th><th class="num">Zona</th><th>Marcha</th></tr></thead>' +
    `<tbody>${goalsRows}</tbody></table></div></div>` +
    '<div class="card"><div class="note" style="margin-top:0;">Gerado automaticamente pelo Teambench a partir do registo cronológico do jogo.</div></div>' +
    "</div></body></html>"
  );
}
