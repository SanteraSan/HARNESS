-- STUCK-1. Момент, когда приняли отмену хода на живом слоте.
-- Без значения по умолчанию: старые строки не помечены.

alter table runs add column cancel_requested_at timestamptz;
