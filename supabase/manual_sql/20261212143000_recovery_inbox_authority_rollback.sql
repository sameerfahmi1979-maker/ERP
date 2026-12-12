-- Restore the previous inbox reader first. No T13 command or business row changed.
BEGIN;
SET LOCAL lock_timeout='5s';
DROP FUNCTION public.global_recovery_inbox_authority(bigint,bigint,bigint,text,text);
COMMIT;
