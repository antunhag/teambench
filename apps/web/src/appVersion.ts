// Versão desta cópia da app (commit curto), embutida no build por vite.config.ts.
// Nos testes (vitest) a constante não existe: fica "dev".
declare const __APP_VERSION__: string | undefined;

export const APP_VERSION: string = typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "dev";

/**
 * Há mesmo uma versão nova? Só quando a versão publicada (version.json) é
 * conhecida e diferente da que está a correr. Em "dev" (sem build) nunca.
 * Achado real (jogos de novembro): no iPhone uma cópia do service worker
 * ficava "à espera" para sempre e o aviso voltava mesmo sem publicação nova.
 */
export function haVersaoNova(aCorrer: string, publicada: string | null): boolean {
  if (aCorrer === "dev" || !publicada) return false;
  return publicada !== aCorrer;
}
