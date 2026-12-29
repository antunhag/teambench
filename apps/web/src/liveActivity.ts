// "Há um jogo ao vivo a decorrer neste ecrã?" — partilhado entre o
// useLiveMatch (que o liga/desliga) e o aviso de versão nova (que se esconde
// enquanto estiver ligado: nada de avisos nem recarregamentos a meio do jogo).
import { useEffect, useState } from "preact/hooks";

let ativo = false;
const ouvintes = new Set<(v: boolean) => void>();

export function setLiveActive(v: boolean): void {
  if (ativo === v) return;
  ativo = v;
  ouvintes.forEach((f) => f(v));
}

export function isLiveActive(): boolean {
  return ativo;
}

export function useLiveActive(): boolean {
  const [v, setV] = useState(ativo);
  useEffect(() => {
    ouvintes.add(setV);
    setV(ativo);
    return () => {
      ouvintes.delete(setV);
    };
  }, []);
  return v;
}
