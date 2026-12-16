BEGIN;

-- An interactive probe may only draw from its own host-funded command envelope.
-- Bind this replacement to the currently deployed reservation function.
DO $pilot_refresh_budget$
DECLARE
 predecessor constant regprocedure := 'erp_comm_cost.command(text,jsonb)'::regprocedure;
 source text := pg_get_functiondef(predecessor);
 expected constant text := 'cbf8fc6cbf4767fa693ceaa50f81fb328c8cf228b0ca5519cbf69aaf8203b99f';
 marker constant text := 'if not erp_comm_cost.host_operation_covered(source_op,';
 guard constant text := $guard$if p_payload#>>'{binding,command,op}'='chat.refresh' AND (
      NOT from_envelope OR NOT EXISTS(
        SELECT FROM erp_comm_cost.command_envelope envelope
        JOIN erp_comm_cost.host_proof_link host ON host.operation_id=envelope.template_id
        WHERE envelope.scope=sc AND envelope.feature='chat' AND f='chat'
          AND envelope.command_op='chat.refresh' AND envelope.enabled
          AND envelope.template_id=source_op
      )
    ) THEN
      RETURN jsonb_build_object('ok',false,'reason','command_profile_unavailable');
    END IF;
    $guard$;
 position_of_guard integer := strpos(source,marker);
BEGIN
 IF NOT EXISTS (
  SELECT FROM pg_catalog.pg_proc p WHERE p.oid=predecessor AND p.prosecdef
   AND pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
      pg_catalog.replace(p.prosrc,E'\r\n',E'\n'),'UTF8')),'hex')=expected
 ) OR position_of_guard=0 OR strpos(substr(source,position_of_guard+length(marker)),marker)<>0 THEN
  RAISE EXCEPTION 'Unverified chat refresh reservation predecessor';
 END IF;
 EXECUTE replace(source,marker,guard || marker);
END $pilot_refresh_budget$;

CREATE FUNCTION public.erp_chat_refresh_v1(p_request jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $refresh$
DECLARE
 actor bigint := erp_private.comms_actor_id();
 args jsonb := p_request->'args';
 conversation uuid;
 known_revision bigint;
 current_revision bigint;
 result jsonb;
 response_code text;
 response_message text;
BEGIN
 IF jsonb_typeof(p_request) IS DISTINCT FROM 'object'
   OR p_request-ARRAY['op','args','_budgetPermitId']<>'{}'::jsonb
   OR p_request->>'op' IS DISTINCT FROM 'chat.refresh'
   OR jsonb_typeof(args) IS DISTINCT FROM 'object'
   OR args-ARRAY['version','conversationId','afterChangeSeq']<>'{}'::jsonb
   OR args->'version' IS DISTINCT FROM '1'::jsonb
   OR jsonb_typeof(args->'conversationId') IS DISTINCT FROM 'string'
   OR coalesce(args->>'conversationId','') !~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
   OR jsonb_typeof(args->'afterChangeSeq') IS DISTINCT FROM 'string'
   OR coalesce(args->>'afterChangeSeq','') !~ '^(0|[1-9][0-9]{0,18})$'
   OR octet_length(p_request::text)>512 THEN
  RAISE EXCEPTION 'Invalid chat refresh request' USING ERRCODE='22023';
 END IF;
 IF (args->>'afterChangeSeq')::numeric>9223372036854775807 THEN
  RAISE EXCEPTION 'Invalid chat refresh revision' USING ERRCODE='22023';
 END IF;
 conversation := (args->>'conversationId')::uuid;
 known_revision := (args->>'afterChangeSeq')::bigint;

 PERFORM erp_private.chat_take_permit((p_request->>'_budgetPermitId')::uuid,
  'chat',actor,p_request-'_budgetPermitId');

 BEGIN
  SELECT c.change_seq INTO current_revision
    FROM erp_private.chat_conversations c
   WHERE c.id=conversation AND erp_private.chat_member(c.id,actor);
  IF NOT FOUND THEN
   RAISE SQLSTATE 'PT404';
  END IF;
  IF known_revision>current_revision THEN
   RAISE SQLSTATE 'PT409';
  END IF;

  result := jsonb_build_object('version',1,'conversationId',conversation,
    'changeSeq',current_revision::text,'changed',known_revision<>current_revision);
  IF known_revision<current_revision THEN
   result := result || jsonb_build_object('messages',erp_private.chat_read('chat.messages',
     jsonb_build_object('conversationId',conversation,'mode','participant','limit',12),actor));
   IF NOT erp_private.chat_member(conversation,erp_private.comms_actor_id()) THEN
    RAISE SQLSTATE 'PT404';
   END IF;
  END IF;

  IF pg_catalog.octet_length(pg_catalog.convert_to(result::text,'UTF8'))>1966080 THEN
   RAISE SQLSTATE 'PT413';
  END IF;
  RETURN result;
 EXCEPTION
  WHEN SQLSTATE 'PT404' THEN response_code := 'PT404'; response_message := 'Conversation unavailable';
  WHEN SQLSTATE 'PT409' THEN response_code := 'PT409'; response_message := 'Chat refresh revision changed';
  WHEN SQLSTATE 'PT413' THEN response_code := 'PT413'; response_message := 'Chat response exceeds supported size';
 END;
 -- Return the bounded error after consuming the permit, including denied scope.
 PERFORM pg_catalog.set_config('response.status',right(response_code,3),true);
 RETURN jsonb_build_object('code',response_code,'message',response_message,'details',NULL,'hint',NULL);
END $refresh$;

REVOKE ALL ON FUNCTION public.erp_chat_refresh_v1(jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.erp_chat_refresh_v1(jsonb) TO authenticated;
NOTIFY pgrst,'reload schema';
COMMIT;
