import { execSync } from "node:child_process";
import preact from "@preact/preset-vite";
import { defineConfig, type Plugin } from "vite";
import { VitePWA } from "vite-plugin-pwa";

// Identificador da versão publicada (commit curto). No GitHub Actions vem de
// GITHUB_SHA; localmente do git; sem nenhum dos dois, "dev". Vai embutido na
// app (__APP_VERSION__) e num version.json servido ao lado — o aviso de
// "Nova versão" só aparece quando os dois diferem (ver useAppUpdate.ts).
function buildVersion(): string {
  const sha = process.env.GITHUB_SHA;
  if (sha) return sha.slice(0, 7);
  try {
    return execSync("git rev-parse --short HEAD", { stdio: ["ignore", "pipe", "ignore"] }).toString().trim() || "dev";
  } catch {
    return "dev";
  }
}
const APP_VERSION = buildVersion();

// version.json NÃO entra no precache do service worker (globPatterns abaixo
// não inclui .json): é sempre pedido à rede, para dizer a versão publicada de facto.
function versionJson(): Plugin {
  return {
    name: "teambench-version-json",
    apply: "build",
    generateBundle() {
      this.emitFile({ type: "asset", fileName: "version.json", source: JSON.stringify({ version: APP_VERSION }) });
    },
  };
}

export default defineConfig({
  define: { __APP_VERSION__: JSON.stringify(APP_VERSION) },
  plugins: [
    versionJson(),
    preact(),
    // Cobertura offline do "app shell" (HTML/JS/CSS) — sem isto, o teambench
    // não abre de todo sem rede, mesmo já tendo sido carregado antes: ao
    // contrário do banco.html original (um único index.html sem build), o
    // Vite gera ficheiros com hash a cada deploy, então o service worker
    // precisa de saber exatamente quais ficheiros cachear a cada build — é
    // isso que o generateSW faz (gera a lista automaticamente).
    //
    // Propositadamente NÃO cacheia chamadas ao Supabase: os dados do jogo já
    // são local-first via localStorage + fila de sincronização (ver
    // apps/web/src/sync/outbox.ts) — deixar o service worker também cachear
    // respostas da API só arriscaria servir dados/sessão desatualizados.
    VitePWA({
      // "prompt", não "autoUpdate": um tablet do clube pode ficar com o jogo
      // aberto o tempo todo — trocar a versão sozinho no meio de um jogo
      // (recarregando a página sem avisar) arriscaria perder o que estava a
      // meio de preencher. Em vez disso, useAppUpdate.ts mostra um aviso e só
      // troca quando o treinador tocar (ver App.tsx).
      registerType: "prompt",
      injectRegister: false,
      manifest: {
        name: "Teambench",
        short_name: "Teambench",
        description: "Registo de jogo ao vivo para futsal — Banco Sub-15",
        start_url: "/teambench/",
        scope: "/teambench/",
        display: "standalone",
        background_color: "#f3f6f2",
        theme_color: "#1f7a4d",
        icons: [
          { src: "icons/icon-192.png", sizes: "192x192", type: "image/png" },
          { src: "icons/icon-512.png", sizes: "512x512", type: "image/png" },
        ],
      },
      workbox: {
        // Só o build do próprio app — nunca origens externas (Supabase, Google Fonts).
        globPatterns: ["**/*.{js,css,html,png,svg,ico}"],
        navigateFallback: "index.html",
      },
    }),
  ],
  server: { port: 5173 },
  // GitHub Pages serve o site em antunhag.github.io/teambench/, não na raiz —
  // sem isto os assets seriam pedidos a partir de "/", dando 404.
  base: "/teambench/",
});
