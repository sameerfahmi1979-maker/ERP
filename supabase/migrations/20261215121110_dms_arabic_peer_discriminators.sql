-- Extend the existing source-bound CICPA discriminator only. Names are a
-- veto, never positive proof. Require two separately quoted employer numbers
-- from the same printed register. Keep ambiguous, mixed and alias cases held.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='4s';
SET LOCAL statement_timeout='30s';

CREATE FUNCTION erp_private.dms_r4_arabic_parties_separate(lhs text,rhs text)
RETURNS boolean LANGUAGE sql IMMUTABLE STRICT SECURITY INVOKER SET search_path='' AS $arabic$
  WITH raw AS (
    SELECT side,regexp_replace(translate(regexp_replace(normalize(label),'[ـً-ْٰ]','','g'),
      'أإآٱؤئىة','ااااوييه'),'[[:space:]]+',' ','g') value_text
    FROM (VALUES (1,lhs),(2,rhs)) vals(side,label)
  ), words AS (
    SELECT DISTINCT side,regexp_replace(t,'^(وال|ال|لل)','') word
    FROM raw CROSS JOIN LATERAL regexp_split_to_table(value_text,'[^ء-غف-ي]+') t
  ), terms AS (
    SELECT * FROM words WHERE length(word)>=3
    AND word NOT IN ('شركه','شركات','موسسه','محدوده','ذمم','ذمه','مسووليه','شخص','واحد',
      'خدمات','تجاره','مقاولات','نقل','نقليات','عامه','دوليه','متحده','عالميه','بناء','منشاه','للمقاولات','تجاريه',
      'اعمال','هندسيه','صيانه','خليج','امارات','ابو','ظبي','دبي','وطنيه','مجموعه','تدريب','مركز','لخدمات',
      'عبد','محمد','احمد','علي','حسن','حسين','الله','ابن','صلاحيات','تصريح','مواقع','مناطق','دخول')
  )
  SELECT (lhs ~ '^[ء-غف-يٱ ً-ْـٰ./()،&-]+$' AND rhs ~ '^[ء-غف-يٱ ً-ْـٰ./()،&-]+$'
    AND (SELECT count(*) FROM terms WHERE side=1)>=2 AND (SELECT count(*) FROM terms WHERE side=2)>=2
    AND NOT EXISTS (SELECT FROM terms a JOIN terms b ON a.side=1 AND b.side=2
      WHERE left(a.word,3)=left(b.word,3) OR right(a.word,3)=right(b.word,3)
        OR position(a.word IN b.word)>0 OR position(b.word IN a.word)>0)
    AND NOT EXISTS (SELECT FROM raw l JOIN raw r ON l.side<>r.side
      WHERE position(erp_private.dms_comparison_spelling(l.value_text)
        IN erp_private.dms_comparison_spelling(r.value_text))>0)
  ) IS TRUE
$arabic$;
REVOKE ALL ON FUNCTION erp_private.dms_r4_arabic_parties_separate(text,text) FROM PUBLIC,anon,authenticated,service_role;

DO $patch$
DECLARE
  target constant regprocedure:='erp_private.dms_r4_distinct_rendered_peer(text,bigint,bigint,bigint,bigint,bigint,jsonb,jsonb)'::regprocedure;
  edit record; body text;
BEGIN
  FOR edit IN SELECT * FROM (VALUES
    ('holder_key text;', $new$arabic boolean:=false; registration text; prior_registration text;
  prior_transcript text; printed text;
  holder_key text;$new$),
    ($old$holder_key:='holder_name';$old$, $new$arabic:=erp_private.dms_r4_arabic_parties_separate(a->>'holder',b->>'holder') IS TRUE
      AND erp_private.dms_r4_arabic_parties_separate(a->>'issuer',b->>'issuer') IS TRUE;
    IF arabic AND (SELECT count(*) FROM public.dms_metadata_definitions m
        WHERE m.document_type_id=p_type AND m.field_code='company_registration_number'
          AND m.is_active AND m.deleted_at IS NULL)<>1 THEN RETURN false; END IF;
    holder_key:='holder_name';$new$),
    ($old$AND erp_private.dms_r4_distinct_parties(a->>'holder',b->>'holder',true)
    AND erp_private.dms_r4_distinct_parties(a->>'issuer',b->>'issuer',false)$old$,
     $new$AND (arabic OR (erp_private.dms_r4_distinct_parties(a->>'holder',b->>'holder',true)
      AND erp_private.dms_r4_distinct_parties(a->>'issuer',b->>'issuer',false)))$new$),
    ('compared:=compared+1;', $new$IF arabic THEN
      -- Do not mix employer registers or infer a missing number. Require
      -- the full printed label and only one numeric token in the quotation.
      printed:=item.fields->>'company_registration_number';
      IF (jsonb_typeof(item.fields->'company_registration_number')='string'
        AND printed ~ '^([0-9]{5,16}|[٠-٩]{5,16})$'
        AND item.confidence#>>'{company_registration_number,source_snippet}'
          ~ '^رقم تسجيل الشركة[ ]*:?[ ]*([0-9]{5,16}|[٠-٩]{5,16})$'
        AND erp_private.dms_comparison_quote(printed,item.confidence->'company_registration_number',transcript)
        AND substring(item.confidence#>>'{company_registration_number,source_snippet}' FROM '[0-9٠-٩]+$')=printed
      ) IS NOT TRUE THEN RETURN false; END IF;
      registration:=erp_private.dms_comparison_spelling(printed);
      IF registration ~ '^([0-9])\1+$' OR registration IN ('123456','1234567','12345678','123456789','1234567890')
        OR registration=erp_private.dms_comparison_spelling(coalesce(a->>'ref',b->>'ref')) THEN RETURN false; END IF;
      IF prior_registration IS NOT NULL THEN
        IF (length(registration)=length(prior_registration)
          AND (SELECT count(*) FROM generate_series(1,length(registration)) i
            WHERE substr(registration,i,1)<>substr(prior_registration,i,1))>=3
          AND position(registration IN erp_private.dms_comparison_spelling(prior_transcript))=0
          AND position(prior_registration IN erp_private.dms_comparison_spelling(transcript))=0)
          IS NOT TRUE THEN RETURN false; END IF;
      END IF;
      prior_registration:=registration;
      prior_transcript:=transcript;
    END IF;
    compared:=compared+1;$new$)
  ) AS edits(anchor,replacement)
  LOOP
    body:=pg_get_functiondef(target);
    IF array_length(string_to_array(body,edit.anchor),1) IS DISTINCT FROM 2 THEN
      RAISE EXCEPTION 'Unexpected source-bound comparison dependency %',left(edit.anchor,40);
    END IF;
    EXECUTE replace(body,edit.anchor,edit.replacement);
  END LOOP;
END
$patch$;
COMMIT;
