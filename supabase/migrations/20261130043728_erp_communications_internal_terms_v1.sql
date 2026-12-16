-- The owner approved this employee terms text for internal ALGT ERP use.
-- This migration publishes the terms only. User acceptance uses policy.accept.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '90s';

LOCK TABLE erp_private.comms_policy_versions IN SHARE ROW EXCLUSIVE MODE;

DO $publication$
DECLARE
 approved_text constant text := $terms$Use ALGT ERP System company communications for authorized work. Harassment, threats, hate or discrimination, sexual or exploitative material, impersonation, spam, and unauthorized disclosure of sensitive information are prohibited. Use the relevant message, profile or Walkie-Talkie menu to report a concern. A personal block prevents new direct communication across chat and private Walkie-Talkie and suppresses targeted alerts between the two people in shared threads. Shared and Required channels and channel-wide SOS continue according to channel and availability rules. The company may restrict communications or hide policy-violating content from ordinary views while retaining the evidence for authorized review.

Named company reviewers can review private and group records within approved company and branch scopes covering every participant. Global System administrators can review across companies and branches. Existing permission rules govern ordinary-chat exports and attachment access. Walkie-Talkie participants and authorized reviewers use in-app playback. Complete transmissions and SOS notices, including an available permitted one-time location, form part of the authorized history. The microphone operates for deliberate voice-note recording or holding Talk while authorized. An active Walkie-Talkie session can receive audio in the background and can be stopped through the app's active controls.

Use the applicable approved privacy policy and supported contact process for questions about company retention and privacy.$terms$;
BEGIN
 IF to_regprocedure('public.erp_communications_policy_v1(jsonb)') IS NULL
 OR NOT EXISTS (
  SELECT FROM pg_catalog.pg_trigger
  WHERE tgrelid = 'erp_private.comms_policy_versions'::regclass
   AND tgname = 'comms_policy_immutable' AND tgenabled IN ('O', 'A')
 ) THEN
  RAISE EXCEPTION 'Communications policy predecessor requires review' USING ERRCODE = 'PT409';
 END IF;
 IF EXISTS (SELECT FROM erp_private.comms_policy_versions) THEN
  RAISE EXCEPTION 'Existing communications policy requires review' USING ERRCODE = 'PT409';
 END IF;
 IF encode(sha256(convert_to(approved_text, 'UTF8')), 'hex')
 <> '3ee9ebe8820977a46f32e6b2fb42971de3a8a979c3feb0562e9d47d46e5326c3' THEN
  RAISE EXCEPTION 'Communications terms differ from the reviewed text';
 END IF;
 INSERT INTO erp_private.comms_policy_versions(version, is_current, terms_text)
 VALUES ('terms-v1', true, approved_text);
END $publication$;

COMMIT;
