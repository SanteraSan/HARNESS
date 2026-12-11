import { z } from "zod";

/** Значение вне списка постановку отклоняет, а не превращает в обычный запуск. */
const RUN_PURPOSES = ["span", "cloud"] as const;

/**
 * Тело постановки. Неизвестные поля отбрасываются, message не длиннее 8000 символов.
 * purpose нет в POST /v1/runs: туда попадает только message.
 */
export const runPayloadSchema = z.object({
  message: z.string().max(8000),
  purpose: z.enum(RUN_PURPOSES).optional(),
});

export type RunPayload = z.infer<typeof runPayloadSchema>;
