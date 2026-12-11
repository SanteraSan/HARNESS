import { describe, expect, it } from "vitest";

import { maskPersonal } from "../../src/telegram/personal-mask.js";

const SAMPLE =
  "Позвоните +7 (999) 123-45-67, почта ivan.petrov@example.com, счёт 998877665544, код 12345678901.";

const MASKED_SAMPLE =
  "Позвоните [PHONE], почта [EMAIL], счёт [NUMBER], код 12345678901.";

describe("personal mask", () => {
  it("должен на образце «Позвоните +7 (999) 123-45-67, почта ivan.petrov@example.com, счёт 998877665544, код 12345678901.» поставить [PHONE], [EMAIL] и [NUMBER] и оставить код из 11 цифр", () => {
    const masked = maskPersonal(SAMPLE);

    expect(masked).toBe(MASKED_SAMPLE);
    expect(masked).toContain("[PHONE]");
    expect(masked).toContain("[EMAIL]");
    expect(masked).toContain("[NUMBER]");
    expect(masked).toContain("12345678901");
    expect(masked).not.toContain("+7 (999) 123-45-67");
    expect(masked).not.toContain("ivan.petrov@example.com");
    expect(masked).not.toContain("998877665544");
  });

  it("должен оставить год и имя во фразе «В 2024 году Иван позвонит сам.»", () => {
    const phrase = "В 2024 году Иван позвонит сам.";
    const masked = maskPersonal(phrase);

    expect(masked).toBe(phrase);
    expect(masked).toContain("2024");
    expect(masked).toContain("Иван");
  });

  it("должен отказать строке длиннее 8000 символов и не вернуть ни префикс, ни хвост", () => {
    const head = "HEADTOKEN";
    const mid = "MIDTOKEN";
    const tail = "TAILTOKEN";
    const text = `${head}${"а".repeat(4000)}${mid}${"б".repeat(4000)}${tail}`;
    expect(text.length).toBeGreaterThan(8000);

    let returned: unknown;
    let thrown: unknown;
    try {
      returned = maskPersonal(text);
    } catch (error) {
      thrown = error;
    }

    const refused = thrown !== undefined || returned === null || returned === undefined;
    expect(refused).toBe(true);
    expect(leaks(returned, head, mid, tail)).toBe(false);
    expect(leaks(thrown, head, mid, tail)).toBe(false);
  });
});

function leaks(value: unknown, head: string, mid: string, tail: string): boolean {
  const visible = visibleText(value);
  return visible.includes(head) || visible.includes(mid) || visible.includes(tail);
}

function visibleText(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (value instanceof Error) {
    const fields: Record<string, unknown> = {};
    for (const key of Object.getOwnPropertyNames(value)) {
      if (key === "stack") {
        continue;
      }
      fields[key] = (value as unknown as Record<string, unknown>)[key];
    }
    return JSON.stringify(fields) ?? "";
  }
  if (value === null || value === undefined) {
    return "";
  }
  return JSON.stringify(value) ?? "";
}
