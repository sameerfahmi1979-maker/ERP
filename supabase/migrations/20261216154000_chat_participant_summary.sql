-- Mobile V3. Add bounded participant-only metadata to the already authorized conversation read.
-- No additional RPC or grant. Old clients ignore these optional response keys.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '15s';

DO $check$
BEGIN
  IF NOT EXISTS (
    SELECT FROM pg_catalog.pg_proc p
    WHERE p.oid='erp_private.chat_conversation_json(erp_private.chat_conversations,bigint,text)'::regprocedure
      AND NOT p.prosecdef AND p.provolatile='s'
      AND md5(replace(p.prosrc,E'\r',''))='de237dcf758a7949eafeb092c4489e33'
  ) THEN
    RAISE EXCEPTION 'Chat projection changed. Reconcile V3 with the current permission and display logic.';
  END IF;
END $check$;

CREATE OR REPLACE FUNCTION erp_private.chat_conversation_json(c erp_private.chat_conversations,p bigint,mode text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path='' AS $fn$
DECLARE
 direct_peer bigint;
 ps erp_private.chat_personal;
 admin boolean;
 addition jsonb:='{}';
 peer jsonb;
 last_message erp_private.chat_messages;
 read_through bigint;
BEGIN
 IF c.owner_id IS NOT NULL AND NOT erp_private.chat_member(c.id,c.owner_id) THEN c.owner_id:=NULL; END IF;
 direct_peer:=CASE WHEN c.direct_low=p THEN c.direct_high ELSE c.direct_low END;
 SELECT * INTO ps FROM erp_private.chat_personal WHERE conversation=c.id AND profile_id=p;
 admin:=mode='participant' AND (c.owner_id=p OR EXISTS(SELECT FROM erp_private.chat_current_memberships WHERE conversation=c.id AND profile_id=p AND left_at IS NULL AND appointed));
 IF c.kind='direct' AND mode='participant' THEN peer:=erp_private.chat_work(direct_peer); END IF;

 IF mode='participant' AND p=erp_private.comms_actor_id() AND erp_private.chat_member(c.id,p) THEN
   IF c.kind='group' OR (p IN(c.direct_low,c.direct_high) AND erp_private.chat_active(direct_peer)
       AND erp_private.chat_member(c.id,direct_peer) AND NOT erp_private.comms_pair_blocked(p,direct_peer)) THEN
     SELECT * INTO last_message FROM erp_private.chat_messages m WHERE m.conversation=c.id AND m.seq=c.latest_seq;
     IF FOUND THEN
       addition:=jsonb_build_object('lastSentAt',last_message.sent_at,'lastPreview',
         CASE WHEN last_message.deleted_at IS NOT NULL THEN 'Message deleted'
           WHEN last_message.dms_ref IS NOT NULL OR last_message.body ~* '(/api/mobile/dms/shared#|algt-erp://dms/share/)' THEN 'Protected document'
           WHEN nullif(btrim(last_message.body),'') IS NOT NULL THEN left(btrim(last_message.body),100)
           WHEN EXISTS(SELECT FROM erp_private.chat_attachments a WHERE a.message=last_message.id) THEN 'Attachment'
           ELSE 'Message' END);
     END IF;
     IF c.kind='direct' THEN
       -- Same sender/reader direction as chat.readers. No member list, other readers, or timestamps.
       SELECT m.seq INTO read_through FROM erp_private.chat_messages m
       WHERE m.conversation=c.id AND m.sender=p AND m.deleted_at IS NULL
         AND m.seq <= (SELECT max(r.through_seq) FROM erp_private.chat_read_ranges r
                       WHERE r.conversation=c.id AND r.profile_id=direct_peer)
       ORDER BY m.seq DESC LIMIT 1;
       addition:=addition||jsonb_build_object('peerPhoto',peer?'photoRef','peerReadThrough',read_through::text);
     END IF;
   ELSE
     addition:=jsonb_build_object('summaryRestricted',true);
   END IF;
 END IF;

 RETURN jsonb_strip_nulls(jsonb_build_object('id',c.id,'kind',c.kind,'title',CASE WHEN c.kind='group' THEN c.name WHEN mode='review' THEN (erp_private.chat_work(c.direct_low)->>'name')||' / '||(erp_private.chat_work(c.direct_high)->>'name') ELSE peer->>'name' END,
 'peerProfileId',CASE WHEN c.kind='direct' AND mode='participant' THEN direct_peer::text END,'ownerProfileId',c.owner_id::text,'revision',c.revision::text,'changeSeq',c.change_seq::text,'latestSeq',c.latest_seq::text,
 'unreadCount',CASE WHEN mode='participant' THEN (SELECT count(*) FROM erp_private.chat_messages m WHERE m.conversation=c.id AND m.sender<>p AND m.seq>coalesce((SELECT max(r.through_seq) FROM erp_private.chat_read_ranges r WHERE r.conversation=c.id AND r.profile_id=p),0)) ELSE 0 END,
 'muted',coalesce(ps.muted,false),'archived',coalesce(ps.archive_seq>=c.latest_seq,false),'canManageMembers',coalesce(admin,false),'canPin',coalesce(admin,false),
 'canManageAdmins',c.kind='group' AND (c.owner_id=p OR erp_private.comms_is_system_admin()))||addition);
END $fn$;

REVOKE ALL ON FUNCTION erp_private.chat_conversation_json(erp_private.chat_conversations,bigint,text)
 FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
