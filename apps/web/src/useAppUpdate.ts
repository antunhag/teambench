import { useEffect, useRef, useState } from "preact/hooks";
import { registerSW } from "virtual:pwa-register";
import { APP_VERSION, haVersaoNova } from "./appVersion";
import { useLiveActive } from "./liveActivity";

// Confere se há uma versão nova a cada 30 min enquanto a aba fica aberta —
// sem isto, o service worker só checaria ao recarregar a página, e um
// tablet do clube pode ficar com o mesmo jogo aberto a tarde toda.
const CHECK_INTERVAL_MS = 30 * 60 * 1000;

async function versaoPublicada(): Promise<string | null> {
  try {
    const r = await fetch(`${import.meta.env.BASE_URL}version.json?t=${Date.now()}`, { cache: "no-store" });
    if (!r.ok) return null;
    const j = (await r.json()) as { version?: unknown };
    return typeof j.version === "string" ? j.version : null;
  } catch {
    return null; // sem rede: sem aviso
  }
}

/**
 * Nunca troca de versão sozinho a meio de um jogo: registerType "prompt" (ver
 * vite.config.ts). O aviso só aparece quando a versão publicada (version.json)
 * é mesmo diferente da que está a correr — um service worker "à espera" com a
 * MESMA versão (achado real no iPhone: o aviso voltava sempre, sem publicação
 * nova) é aplicado em silêncio, sem recarregar. E nunca aparece com um jogo ao
 * vivo a decorrer (liveActivity.ts).
 */
export function useAppUpdate() {
  const [novaVersao, setNovaVersao] = useState(false);
  const liveActive = useLiveActive();
  const updateSWRef = useRef<((reloadPage?: boolean) => Promise<void>) | null>(null);
  const registrationRef = useRef<ServiceWorkerRegistration | null>(null);

  useEffect(() => {
    let intervalId: ReturnType<typeof setInterval> | undefined;
    let cancelled = false;

    async function verificar() {
      const publicada = await versaoPublicada();
      if (cancelled) return;
      if (haVersaoNova(APP_VERSION, publicada)) {
        setNovaVersao(true);
        return;
      }
      setNovaVersao(false);
      // Mesma versão, mas uma cópia "à espera": aplica-a sem recarregar (é igual).
      if (publicada && publicada === APP_VERSION && registrationRef.current?.waiting) {
        updateSWRef.current?.(false).catch(() => {});
      }
    }

    updateSWRef.current = registerSW({
      immediate: true,
      onNeedRefresh() {
        verificar();
      },
      onRegisteredSW(_url, registration) {
        if (!registration) return;
        registrationRef.current = registration;
        intervalId = setInterval(() => {
          registration
            .update()
            .catch(() => {
              // Sem rede nesse instante — tenta de novo no próximo ciclo, sem alarde nenhum.
            })
            .finally(verificar);
        }, CHECK_INTERVAL_MS);
      },
    });
    verificar();
    return () => {
      cancelled = true;
      if (intervalId != null) clearInterval(intervalId);
    };
  }, []);

  return {
    needRefresh: novaVersao && !liveActive,
    applyUpdate: async () => {
      const reg = registrationRef.current;
      try {
        await reg?.update();
      } catch {
        // sem rede: segue para recarregar na mesma
      }
      if (reg?.waiting) {
        // Se a cópia nova não chegar a assumir (iPhone), recarrega na mesma.
        setTimeout(() => window.location.reload(), 4000);
        await updateSWRef.current?.(true);
      } else window.location.reload();
    },
  };
}
