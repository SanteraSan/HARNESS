/** Длиннее этого маска не применяется: ни префикса, ни хвоста. */
const MAX_PERSONAL_MASK_CHARS = 8000;

/**
 * Выражения mask_chunk, дословно и в том же порядке: почта, телефон, число.
 * Квантификаторы с верхней границей. Флаг g — замена всех вхождений, как sub.
 */
const EMAIL =
  // eslint-disable-next-line security/detect-unsafe-regex -- дословное выражение пакета, квантификаторы с верхней границей
  /(?<![\w.+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,4}\.[A-Za-z]{2,24}(?![\w-])/g;

const PHONE =
  // eslint-disable-next-line security/detect-unsafe-regex -- дословное выражение пакета, квантификаторы с верхней границей
  /(?<!\d)(?:\+(?:[\s\-()]{0,3}\d){11,15}|8(?:[\s\-()]{0,3}\d){10})(?!\d)/g;

const NUMBER = /(?<!\d)\d{12,200}(?!\d)/g;

/** Отказ маски. В сообщении нет исходного текста. */
export class PersonalMaskRefusal extends Error {
  readonly code = "personal_mask_refused";

  constructor() {
    super("Строка длиннее 8000 символов.");
    this.name = "PersonalMaskRefusal";
  }
}

/**
 * Снимает почту, телефон и длинный номер до модели и до черновика.
 * Имя человека не трогает. Обратной замены нет.
 */
export function maskPersonal(text: string): string {
  if (text.length > MAX_PERSONAL_MASK_CHARS) {
    throw new PersonalMaskRefusal();
  }
  return text.replace(EMAIL, "[EMAIL]").replace(PHONE, "[PHONE]").replace(NUMBER, "[NUMBER]");
}
