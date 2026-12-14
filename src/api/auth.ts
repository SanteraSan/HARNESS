import { createHash, timingSafeEqual } from "node:crypto";

import { ApiConfigError } from "./errors.js";

const BEARER_PREFIX = "Bearer ";
const DIGEST_BYTES = 32;
const LEGACY_TOKEN_NAME = "legacy";

/**
 * Оба аргумента — SHA-256 по 32 байта.
 * Вызов стоит на объекте, чтобы сравнение каждой строки было отдельным обращением:
 * ранний return из цикла скрыл бы остальные хеши.
 */
export const clientTokenDigest = {
  equal(left: Uint8Array, right: Uint8Array): boolean {
    return timingSafeEqual(left, right);
  },
};

export interface NamedClientDigest {
  readonly name: string;
  readonly sha256: Uint8Array;
}

/**
 * Админка сравнивает SHA-256 секрета и предъявленного bearer.
 * Пустой ожидаемый токен отвергается до хеша: иначе пустой секрет открыл бы API.
 */
export function bearerMatches(expected: string, headerValue: string | undefined): boolean {
  if (expected.length === 0) {
    return false;
  }
  const presented = presentedToken(headerValue);
  if (presented === null) {
    return false;
  }
  const expectedHash = createHash("sha256").update(expected, "utf8").digest();
  const presentedHash = createHash("sha256").update(presented, "utf8").digest();
  return clientTokenDigest.equal(expectedHash, presentedHash);
}

/**
 * SHA-256 предъявленного bearer сравнивается с каждым сохранённым хешем.
 * Совпадение не прерывает цикл: по времени не видно, какая строка совпала.
 * Нет bearer — отказ без сравнения.
 */
export function bearerMatchesAny(
  expectedHashes: readonly Uint8Array[],
  headerValue: string | undefined,
): boolean {
  const presented = presentedDigest(headerValue);
  if (presented === null) {
    return false;
  }
  let matched = false;
  for (const expected of expectedHashes) {
    if (expected.length !== presented.length) {
      continue;
    }
    const same = clientTokenDigest.equal(expected, presented);
    matched = matched || same;
  }
  return matched;
}

/**
 * Пустой legacy не подмешивает строки файла: файл сам API не открывает.
 * Непустой токен окружения лежит в памяти под именем legacy, дальше сравнивается только хеш.
 * Сырой токен в этот список не кладётся.
 * Повтор суммы, в том числе сумма legacy, список не собирает: иначе отзыв одной строки оставляет тот же секрет.
 */
export function assembleClientCredentials(
  legacyToken: string,
  named: readonly NamedClientDigest[],
): readonly NamedClientDigest[] {
  if (legacyToken.length === 0) {
    return [];
  }
  const stored: NamedClientDigest[] = [
    {
      name: LEGACY_TOKEN_NAME,
      sha256: createHash("sha256").update(legacyToken, "utf8").digest(),
    },
  ];
  const seen = new Set<string>([LEGACY_TOKEN_NAME]);
  for (const row of named) {
    if (
      row.name.length === 0 ||
      seen.has(row.name) ||
      row.sha256.length !== DIGEST_BYTES ||
      digestRepeats(stored, row.sha256)
    ) {
      throw new ApiConfigError("client token configuration is invalid");
    }
    seen.add(row.name);
    stored.push(row);
  }
  return stored;
}

function digestRepeats(stored: readonly NamedClientDigest[], digest: Uint8Array): boolean {
  for (const row of stored) {
    if (row.sha256.length === digest.length && timingSafeEqual(row.sha256, digest)) {
      return true;
    }
  }
  return false;
}

function presentedDigest(headerValue: string | undefined): Buffer | null {
  const presented = presentedToken(headerValue);
  if (presented === null) {
    return null;
  }
  return createHash("sha256").update(presented, "utf8").digest();
}

function presentedToken(headerValue: string | undefined): string | null {
  if (headerValue === undefined) {
    return null;
  }
  if (headerValue.length < BEARER_PREFIX.length || !headerValue.startsWith(BEARER_PREFIX)) {
    return null;
  }
  return headerValue.slice(BEARER_PREFIX.length);
}
