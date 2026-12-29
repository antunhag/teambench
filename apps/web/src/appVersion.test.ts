import { describe, expect, it } from "vitest";
import { APP_VERSION, haVersaoNova } from "./appVersion";

describe("haVersaoNova", () => {
  it("só com a versão publicada conhecida e diferente", () => {
    expect(haVersaoNova("bab7b78", "c0ffee1")).toBe(true);
    expect(haVersaoNova("bab7b78", "bab7b78")).toBe(false);
    expect(haVersaoNova("bab7b78", null)).toBe(false);
    expect(haVersaoNova("dev", "c0ffee1")).toBe(false);
  });
  it("sem build (testes) a versão é 'dev'", () => {
    expect(APP_VERSION).toBe("dev");
  });
});
