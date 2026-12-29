import type { Session } from "@supabase/supabase-js";
import { useEffect, useState } from "preact/hooks";
import { AcceptInvite } from "./team/AcceptInvite";
import { Login } from "./auth/Login";
import { isSupabaseConfigured, supabase } from "./supabaseClient";
import { MatchHub } from "./match/MatchHub";
import { Calendar } from "./team/Calendar";
import { ClubSettings } from "./team/ClubSettings";
import { CreateClub } from "./team/CreateClub";
import { CreateTeam } from "./team/CreateTeam";
import { MatchFormats } from "./team/MatchFormats";
import { Roster } from "./team/Roster";
import { TeamMembers } from "./team/TeamMembers";
import { useClubLabel } from "./team/useClubLabel";
import { useCurrentClub } from "./team/useCurrentClub";
import { useUserTeams } from "./team/useUserTeams";
import { APP_VERSION } from "./appVersion";
import { RejectedNotice } from "./sync/RejectedNotice";
import { useOutboxSync } from "./sync/useOutboxSync";
import { useAppUpdate } from "./useAppUpdate";
import { Nav } from "./Nav";
import { useActiveScreen } from "./useActiveScreen";

const ROLE_LABELS: Record<string, string> = {
  team_admin: "Admin da Equipa",
  data_entry: "Lançador de dados",
  viewer: "Visualizador",
};

export function App() {
  const [session, setSession] = useState<Session | null | undefined>(undefined); // undefined = ainda a carregar
  // Fica fora do "if" de baixo de propósito — o aviso precisa aparecer em
  // qualquer tela (login, painel, ou a meio de um jogo ao vivo), já que o
  // cenário que isto resolve é justamente um tablet do clube que fica com o
  // mesmo jogo aberto a tarde toda.
  const { needRefresh, applyUpdate } = useAppUpdate();

  useEffect(() => {
    if (!isSupabaseConfigured) return;
    supabase.auth.getSession().then(({ data }) => setSession(data.session));
    const { data: sub } = supabase.auth.onAuthStateChange((_event, newSession) => {
      setSession(newSession);
    });
    return () => sub.subscription.unsubscribe();
  }, []);

  return (
    <>
      {needRefresh && (
        <div
          className="banner warn"
          style={{ position: "sticky", top: 0, zIndex: 60, display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}
        >
          <span>🔄 Nova versão disponível.</span>
          <button type="button" className="btn sm primary" onClick={applyUpdate}>
            Atualizar agora
          </button>
        </div>
      )}
      <AppBody session={session} />
      <p className="hint" style={{ textAlign: "center", opacity: 0.6, margin: "24px 0 12px" }}>Teambench · versão {APP_VERSION}</p>
    </>
  );
}

function AppBody({ session }: { session: Session | null | undefined }) {
  if (!isSupabaseConfigured) {
    return (
      <div className="page">
        <h1 style={{ fontSize: 20 }}>Teambench</h1>
        <p>
          Falta configurar a ligação ao Supabase. Copie <code>apps/web/.env.example</code> para{" "}
          <code>apps/web/.env.local</code> e preencha <code>VITE_SUPABASE_URL</code> e{" "}
          <code>VITE_SUPABASE_ANON_KEY</code> com os valores de Project Settings → API, depois recarregue esta página.
        </p>
      </div>
    );
  }

  if (session === undefined) {
    return <p className="empty">A carregar...</p>;
  }

  if (!session) {
    return <Login />;
  }

  return <AuthenticatedApp session={session} />;
}

function getInviteTokenFromUrl(): string | null {
  return new URLSearchParams(window.location.search).get("invite");
}

function clearInviteFromUrl() {
  const url = new URL(window.location.href);
  url.searchParams.delete("invite");
  window.history.replaceState({}, "", url.toString());
}

function AuthenticatedApp({ session }: { session: Session }) {
  const [inviteToken, setInviteToken] = useState<string | null>(getInviteTokenFromUrl);
  const club = useCurrentClub(session);
  const userTeams = useUserTeams(session);
  // Roda em segundo plano assim que há sessão — independente de qual tela
  // está aberta, e sobrevive a trocar de tela/clube/equipa. Isolado por
  // session.user.id (ver outbox.ts/useOutboxSync.ts): uma troca de conta
  // neste aparelho nunca vê nem sincroniza a fila da conta anterior.
  const sync = useOutboxSync(session.user.id);

  function dismissInvite() {
    clearInviteFromUrl();
    setInviteToken(null);
  }

  // O convite é resolvido antes de qualquer outra tela — quem aceita um
  // convite pode não ter clube nenhum (um Lançador de dados só pertence à
  // equipa, nunca precisa criar/administrar um clube).
  if (inviteToken) {
    return (
      <AcceptInvite
        session={session}
        token={inviteToken}
        onAccepted={() => {
          dismissInvite();
          userTeams.refresh();
          club.refresh();
        }}
        onDismiss={dismissInvite}
      />
    );
  }

  if (club.status === "loading" || userTeams.status === "loading") {
    return <p className="empty">A carregar...</p>;
  }
  if (userTeams.status === "error") {
    return <p className="banner error">Erro: {userTeams.errorMessage}</p>;
  }

  if (userTeams.status === "has-team") {
    return <TeamApp session={session} userTeams={userTeams} club={club} sync={sync} />;
  }

  // Sem equipa ainda — onboarding normal: clube primeiro, depois equipa.
  if (club.status === "error") {
    return <p className="banner error">Erro: {club.errorMessage}</p>;
  }
  if (club.status === "no-club") {
    return <CreateClub session={session} onCreated={club.refresh} />;
  }
  return <CreateTeam session={session} clubId={club.club!.clubId} clubName={club.club!.clubName} onCreated={userTeams.refresh} />;
}

function TeamApp({
  session,
  userTeams,
  club,
  sync,
}: {
  session: Session;
  userTeams: ReturnType<typeof useUserTeams>;
  club: ReturnType<typeof useCurrentClub>;
  sync: ReturnType<typeof useOutboxSync>;
}) {
  const team = userTeams.selectedTeam!;
  // Ponto de entrada único por jogo (MatchHub — abas Jogo/Rotações/Registo),
  // no lugar dos 3 estados separados que existiam antes (um por tela:
  // ativo/correção/planeamento) — ver MatchHub.tsx.
  const [openMatch, setOpenMatch] = useState<{ id: string; opponent: string | null; formatId: string | null; status: string } | null>(
    null
  );
  const canTrackLive = team.role === "team_admin" || team.role === "data_entry";
  const canManage = team.role === "team_admin";
  const ourLabel = useClubLabel(team.teamId);
  const { activeScreen, setActiveScreen } = useActiveScreen("calendar");

  // Calendário e Plantel têm tabelas com várias colunas/texto longo que
  // quebram em linhas de mais mesmo em ecrã grande, com a coluna estreita
  // (.page, 520px) a sobrar espaço nas laterais sem necessidade — mesma
  // classe .page.wide já usada no jogo ao vivo/corretor/planeador,
  // reaproveitada aqui em vez de criar uma largura nova. Acesso à Equipa e
  // Formato de Jogo ficam estreitos de propósito: são listas/formulários
  // curtos, alargar só pioraria a leitura sem ganho nenhum.
  const isWideScreen = openMatch || activeScreen === "calendar" || activeScreen === "roster";

  return (
    <div className={isWideScreen ? "page wide" : "page"}>
      {openMatch ? (
        <MatchHub
          teamId={team.teamId}
          matchId={openMatch.id}
          opponent={openMatch.opponent}
          formatId={openMatch.formatId}
          status={openMatch.status}
          canManage={canManage}
          canTrackLive={canTrackLive}
          ourLabel={ourLabel}
          sync={sync}
          ownerId={session.user.id}
          onExit={() => setOpenMatch(null)}
        />
      ) : (
        <>
          <div className="topbar">
            <div className="brand" style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 8, width: "100%" }}>
              <h1 style={{ display: "flex", alignItems: "flex-start", gap: 8 }}>
                <img
                  src="/teambench/brand/crest.png"
                  alt=""
                  width={22}
                  height={22}
                  style={{ display: "block", flexShrink: 0, marginTop: 2 }}
                />
                {team.teamName}
              </h1>
              <button type="button" className="btn sm ghost" onClick={() => supabase.auth.signOut()}>
                Sair
              </button>
            </div>
            <span className="tag">
              {session.user.email} · {ROLE_LABELS[team.role] ?? team.role}
            </span>
            {/* Só aparece pra quem pertence a 2+ equipas — sem ruído pra quem só
                tem uma (FR-003, Acceptance Scenario 3). */}
            {userTeams.teams.length > 1 && (
              <select
                className="team-switcher"
                value={team.teamId}
                onChange={(e) => userTeams.selectTeam((e.target as HTMLSelectElement).value)}
              >
                {userTeams.teams.map((t) => (
                  <option key={t.teamId} value={t.teamId}>
                    {t.teamName}
                  </option>
                ))}
              </select>
            )}
          </div>

          {userTeams.lostAccessWarning && (
            <div className="banner warn" style={{ marginBottom: 12 }}>
              Deixaste de ter acesso à equipa anterior — foste levado para outra equipa a que ainda pertences.{" "}
              <button type="button" className="btn sm ghost" onClick={userTeams.dismissLostAccessWarning}>
                Entendi
              </button>
            </div>
          )}

          {sync.pending > 0 && (
            <p className="hint">{sync.syncing ? "A sincronizar..." : `${sync.pending} lance(s) por sincronizar`}</p>
          )}
          <RejectedNotice sync={sync} />
          {sync.corrupted && (
            <div className="banner error" style={{ marginBottom: 12 }}>
              A fila de sincronização deste aparelho ficou corrompida e não pode ser lida. Eventos novos estão a ser
              guardados à parte (ver aviso de quarentena, se aparecer) — contacte o suporte antes de limpar os dados
              deste aparelho.
            </div>
          )}
          {sync.quarantinedCount > 0 && (
            <div className="banner warn" style={{ marginBottom: 12 }}>
              {sync.quarantinedCount} evento(s) deste aparelho não puderam entrar na fila normal de sincronização e
              estão guardados à parte, sem envio automático. Contacte o suporte para os recuperar.
            </div>
          )}
          {sync.hasLegacyData && (
            <div className="banner warn" style={{ marginBottom: 12 }}>
              Há dados de sincronização antigos neste aparelho, de antes desta atualização, sem proprietário
              identificado. Não foram apagados nem atribuídos a esta conta — contacte o suporte se precisar deles.
            </div>
          )}

          <Nav role={team.role} activeScreen={activeScreen} onSelect={setActiveScreen} />

          {activeScreen === "calendar" && (
            <Calendar
              teamId={team.teamId}
              canManage={canManage}
              canTrackLive={canTrackLive}
              onOpenMatch={(id, opponent, formatId, status) => setOpenMatch({ id, opponent, formatId, status })}
            />
          )}
          {activeScreen === "roster" && <Roster teamId={team.teamId} canManage={team.role === "team_admin"} />}
          {activeScreen === "match-formats" && <MatchFormats teamId={team.teamId} canManage={team.role === "team_admin"} />}
          {activeScreen === "team-members" && team.role === "team_admin" && (
            <>
              {/* Configurações de clube só fazem sentido para quem administra o clube — um
                  membro convidado só para esta equipa (ex.: Lançador de dados) nunca terá
                  club.status === "has-club", já que não faz parte de club_members. Fica
                  aqui (junto de Acesso à Equipa) por serem ambas telas de administração —
                  não tem tab própria nesta feature, ver docs/ROADMAP.md (hierarquia Club
                  Admin, adiada). */}
              {club.status === "has-club" && (
                <ClubSettings
                  clubId={club.club!.clubId}
                  clubName={club.club!.clubName}
                  clubShortName={club.club!.clubShortName}
                  onUpdated={club.refresh}
                />
              )}
              <TeamMembers teamId={team.teamId} />
            </>
          )}
        </>
      )}
    </div>
  );
}
