BEGIN;

-- Bind this replacement to the audited chat dispatcher.
DO $predecessor$
BEGIN
 IF NOT EXISTS (
  SELECT FROM pg_catalog.pg_proc AS proc
  WHERE proc.oid=pg_catalog.to_regprocedure('public.erp_chat_v1(jsonb)')
    AND proc.prosecdef AND proc.provolatile='v'
    AND pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
      pg_catalog.replace(proc.prosrc,E'\r\n',E'\n'),'UTF8')),'hex')
      ='a83db19e02b67e66272710947719957c2ec68f0562b9ef7756cb9f2baae11caf'
 ) THEN
  RAISE EXCEPTION 'Unverified chat response envelope predecessor';
 END IF;
END $predecessor$;

CREATE OR REPLACE FUNCTION public.erp_chat_v1(p_request jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE p bigint:=erp_private.comms_actor_id(); a jsonb:=p_request->'args'; op text:=p_request->>'op'; result jsonb;
BEGIN
 IF jsonb_typeof(p_request) IS DISTINCT FROM 'object' OR p_request-ARRAY['op','args','_budgetPermitId']<>'{}' OR jsonb_typeof(a) IS DISTINCT FROM 'object' OR length(p_request::text)>160000 THEN RAISE EXCEPTION 'Invalid chat request' USING ERRCODE='22023'; END IF;
 IF op NOT IN('chat.actor','communications.profile') THEN
  PERFORM erp_private.chat_take_permit((p_request->>'_budgetPermitId')::uuid,CASE WHEN op IN('chat.pulse','chat.activity') THEN 'realtime' WHEN op IN('chat.uploadBegin','chat.uploadStatus') THEN 'media_upload' ELSE 'chat' END,p,p_request-'_budgetPermitId');
 END IF;
 PERFORM erp_private.chat_validate_args(op,a);

 -- An oversized result rolls back the operation and its mutation receipt.
 -- The admission was consumed outside this subtransaction.
 BEGIN
  IF op IN('chat.historyCapacity','chat.scopeReconcile') THEN
   result:=erp_private.chat_history_admin(op,a,(p_request->>'_budgetPermitId')::uuid);
  ELSIF op='chat.sync' THEN
   result:=erp_private.chat_sync(a,p);
  ELSIF op IN('communications.profile','chat.actor','chat.capabilities','chat.linkedIdentity','chat.avatarBinding','chat.directory','chat.resolveDmsReference','chat.conversation','chat.conversations','chat.members','chat.messages','chat.stars','chat.readers','chat.search','chat.media','chat.uploadStatus','chat.activity') THEN
   result:=erp_private.chat_read(op,a,p);
  ELSIF op IN('chat.direct','chat.groupCreate','chat.groupChange','chat.namedGrant','chat.send','chat.edit','chat.delete','chat.forward','chat.reaction','chat.pin','chat.star','chat.personal','chat.read','chat.uploadBegin','chat.pulse') THEN
   result:=erp_private.chat_mutate(op,a,p,(p_request->>'_budgetPermitId')::uuid);
  ELSE
   RAISE EXCEPTION 'Unknown chat operation' USING ERRCODE='22023';
  END IF;

  IF pg_catalog.octet_length(pg_catalog.convert_to(result::text,'UTF8'))>1966080 THEN
   RAISE SQLSTATE 'PZ413' USING MESSAGE='Chat response exceeds supported size';
  END IF;
 EXCEPTION WHEN SQLSTATE 'PZ413' THEN
  -- PostgREST returns the fixed error while permitting the outer debit to commit.
  PERFORM pg_catalog.set_config('response.status','413',true);
  RETURN '{"code":"PT413","message":"Chat response exceeds supported size","details":null,"hint":null}'::jsonb;
 END;
 RETURN result;
END $$;

NOTIFY pgrst,'reload schema';
-- New installations must explicitly retain the existing denial of anonymous execution.
REVOKE EXECUTE ON FUNCTION public.erp_chat_v1(jsonb) FROM PUBLIC, anon;
COMMIT;
