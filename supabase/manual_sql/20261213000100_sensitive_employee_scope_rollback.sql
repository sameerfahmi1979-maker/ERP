-- Isolated rehearsal or separately approved rollback only. Restores the two
-- prior bodies, including their less restrictive sensitive access behavior.
BEGIN;
SET LOCAL search_path = pg_catalog;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '15s';
DO $restore$
DECLARE item record; src text;
BEGIN
 IF (SELECT md5(replace(prosrc,chr(13),'')) FROM pg_proc
     WHERE oid='erp_private.sensitive_employee_subjects(bigint,text)'::regprocedure)
      IS DISTINCT FROM '166e2ec06b165bca91114ec37096690a'
 THEN RAISE EXCEPTION 'Unexpected sensitive employee helper'; END IF;
 FOR item IN SELECT * FROM (VALUES
  ('erp_private.employee_permission(bigint,text)'::regprocedure,
    '08a5c763559181356cca9084d54d50e3','28ac4d85af7fe061cb137bb7182b178c',$gate$
   (CASE WHEN $2 IN ('hr.payroll.view','hr.payroll.manage','hr.banking.view','hr.banking.manage',
     'hr.confidential.view','hr.confidential.manage','hr.medical.manage')
    THEN EXISTS (SELECT 1 FROM erp_private.sensitive_employee_subjects($1,$2)) ELSE true END) AND
$gate$),
  ('erp_private.payroll_subject_ids(text)'::regprocedure,
    'a387a54346b62869f7cc2426680322a1','b4d44157967d9812239b7e499b270449',$gate$
   AND e.id IN (SELECT erp_private.sensitive_employee_subjects(NULL,$1))
$gate$)
 ) reviewed(fn,after_hash,before_hash,gate)
 LOOP
  SELECT replace(prosrc,chr(13),'') INTO STRICT src FROM pg_proc
   WHERE oid=item.fn AND prosecdef AND provolatile='s';
  IF md5(src)<>item.after_hash THEN RAISE EXCEPTION 'Unexpected % authority contract',item.fn; END IF;
  EXECUTE replace(replace(pg_get_functiondef(item.fn),chr(13),''),replace(item.gate,chr(13),''),'');
  IF (SELECT md5(replace(prosrc,chr(13),'')) FROM pg_proc WHERE oid=item.fn)<>item.before_hash
    THEN RAISE EXCEPTION 'Restoration failed for %',item.fn; END IF;
 END LOOP;
END $restore$;
DROP FUNCTION erp_private.sensitive_employee_subjects(bigint,text);
COMMIT;
