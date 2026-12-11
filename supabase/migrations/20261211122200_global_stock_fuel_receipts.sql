BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '90s';

-- Native T11 remains the only writer. A vote is not posting authority.
-- Legacy completed votes have no decision_digest and cannot be posted again.
ALTER TABLE erp_private.t11_reviews
 ADD COLUMN decision_digest text,
 ADD COLUMN decision_operation uuid,
 ADD COLUMN posted_by bigint REFERENCES public.user_profiles(id),
 ADD COLUMN posted_at timestamptz,
 ADD COLUMN post_operation uuid,
 ADD CONSTRAINT t22_review_post_shape CHECK (
   (posted_at IS NULL AND posted_by IS NULL AND post_operation IS NULL)
   OR (posted_at IS NOT NULL AND posted_by IS NOT NULL AND post_operation IS NOT NULL
       AND outcome IS NOT DISTINCT FROM 'approved' AND decided_by IS NOT NULL
       AND decision_digest IS NOT NULL AND decision_operation IS NOT NULL));
ALTER TABLE erp_private.t11_quarantine_decisions ADD COLUMN inspection_ref text;
CREATE UNIQUE INDEX t22_one_inspection ON erp_private.t11_quarantine_decisions(receipt_id,inspection_ref)
 WHERE inspection_ref IS NOT NULL;
ALTER TABLE erp_private.t11_fuel_vouchers
 ADD COLUMN acceptance_reason text,
 ADD COLUMN acceptance_operation uuid;

-- Recheck the independent voter's live ordinary T11 assignment under lock.
-- This complements the shared eligibility check with native assignment expiry.
CREATE FUNCTION erp_private.t22_reviewer_current(p_profile bigint,p_company bigint,p_branch bigint)
RETURNS boolean LANGUAGE plpgsql SET search_path='' AS $$
DECLARE assignment record;
BEGIN
 FOR assignment IN
  SELECT a.id, a.role_id FROM public.user_profiles u
  JOIN auth.users account ON account.id=u.auth_user_id AND account.deleted_at IS NULL
   AND (account.banned_until IS NULL OR account.banned_until<=clock_timestamp())
  JOIN public.user_roles a ON a.user_profile_id=u.id
  JOIN public.roles r ON r.id=a.role_id
  JOIN public.role_permissions rp ON rp.role_id=r.id
  JOIN public.permissions p ON p.id=rp.permission_id
  WHERE u.id=p_profile AND u.status='active' AND NOT u.must_change_password
   AND a.is_active AND r.is_active AND p.is_active AND p.permission_code='supply.approve'
   AND a.owner_company_id=p_company AND (a.branch_id IS NULL OR a.branch_id=p_branch)
   AND r.role_code NOT IN ('system_admin','group_admin','company_admin','branch_admin')
  ORDER BY a.id FOR SHARE OF u,account,a,r,rp,p
 LOOP
  IF NOT EXISTS(SELECT FROM erp_private.t02_role_validity v
     WHERE v.assignment_id=assignment.id AND v.valid_until<=clock_timestamp())
   AND erp_private.approval_assignment_permits(p_profile,assignment.role_id,p_company,p_branch,ARRAY['supply.approve'])
  THEN RETURN true; END IF;
 END LOOP;
 RETURN false;
END $$;
REVOKE ALL ON FUNCTION erp_private.t22_reviewer_current(bigint,bigint,bigint)
 FROM PUBLIC,anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION public.t11_stock_command(p_operation uuid,p_branch bigint,p_action text,p_data jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE branch public.branches; bin erp_private.t11_bins; dest erp_private.t11_bins; item erp_private.t11_items; unit erp_private.t11_units;
 layer erp_private.t11_layers; owner erp_private.t11_owners; demand erp_private.t11_demands; reservation erp_private.t11_reservations;
 move erp_private.t11_movements; review erp_private.t11_reviews; job erp_private.t10_job_cycles; fuel erp_private.t11_fuel_vouchers;
 actor bigint:=public.current_user_profile_id(); keys text[]; cap text; note text; decision text; stamp text;
 digest text; saved jsonb; result jsonb; qty numeric; sent numeric; left_qty numeric; counted record; portion numeric; identity bigint; move_id bigint; to_id bigint;
 material text; booking boolean; destination_layer erp_private.t11_layers;
 layer_key bigint; item_key bigint; request_key bigint; is_part boolean; requested_currency text; lot_code text; serial_code text;
BEGIN
 keys:=CASE p_action
 WHEN 'demand' THEN ARRAY['job','fuel','source_line','item','owner','uom','quantity']
 WHEN 'opening' THEN ARRAY['item','owner','bin','uom','quantity','lot','serial']
 WHEN 'count' THEN ARRAY['layer','revision','uom','quantity']
 WHEN 'correction' THEN ARRAY['movement','mode','uom','quantity']
 WHEN 'decide' THEN ARRAY['review','outcome','post'] WHEN 'post' THEN ARRAY['review']
 WHEN 'reserve' THEN ARRAY['layer','demand','destination','reference','uom','quantity']
 WHEN 'send' THEN ARRAY['reservation'] WHEN 'complete' THEN ARRAY['reservation'] WHEN 'cancel' THEN ARRAY['reservation']
 WHEN 'value' THEN ARRAY['layer','currency','unit_cost','finance_ref']
 END;
 IF keys IS NULL OR NOT erp_private.t05_fields(p_data,keys||ARRAY['reason']) THEN
  RAISE EXCEPTION 'Choose a valid stock action' USING ERRCODE='22023'; END IF;
 SELECT * INTO branch FROM public.branches WHERE id=p_branch;
 cap:=CASE p_action WHEN 'demand' THEN 'supply.request' WHEN 'decide' THEN 'supply.approve' WHEN 'value' THEN 'supply.value' ELSE 'supply.stock' END;
 PERFORM erp_private.t11_scope(cap,branch.owner_company_id,branch.id);
 IF p_action='decide' AND p_data?'post' AND
    (jsonb_typeof(p_data->'post') IS DISTINCT FROM 'boolean'
     OR (p_data->'post'='true'::jsonb AND p_data->>'outcome' IS DISTINCT FROM 'approved')) THEN
  RAISE EXCEPTION 'Only an approved adjustment can be posted' USING ERRCODE='22023'; END IF;
 booking:=p_action='post' OR (p_action='decide' AND coalesce(p_data->'post'='true'::jsonb,false));
 IF p_action='decide' AND booking THEN PERFORM erp_private.t11_scope('supply.stock',branch.owner_company_id,branch.id); END IF;
 note:=erp_private.t10_text(p_data,'reason',1000);
 IF p_action IN('reserve','complete','send','opening','count','correction','decide','post') THEN
  PERFORM erp_private.t11_pilot(branch.owner_company_id,branch.id,'stock');
 END IF;

 IF p_action IN('decide','post') THEN
  SELECT * INTO review FROM erp_private.t11_reviews WHERE id=(p_data->>'review')::bigint;
  layer_key:=review.layer_id;
  SELECT * INTO move FROM erp_private.t11_movements WHERE id=review.original_id;
 ELSIF p_action='correction' THEN
  SELECT * INTO move FROM erp_private.t11_movements WHERE id=(p_data->>'movement')::bigint AND kind IN('issue','transfer');
  layer_key:=move.from_layer;
 ELSIF p_action IN('send','complete','cancel') THEN
  SELECT * INTO reservation FROM erp_private.t11_reservations WHERE id=(p_data->>'reservation')::bigint;
  layer_key:=reservation.layer_id;
 ELSE
  layer_key:=(p_data->>'layer')::bigint;
 END IF;
 IF layer_key IS NOT NULL THEN
  SELECT * INTO layer FROM erp_private.t11_layers WHERE id=layer_key;
  SELECT * INTO bin FROM erp_private.t11_bins WHERE id=layer.bin_id AND branch_id=branch.id;
  IF bin.id IS NULL THEN RAISE EXCEPTION 'Stock record unavailable in this branch' USING ERRCODE='42501'; END IF;
  item_key:=layer.item_id;
 ELSIF p_action IN('demand','opening') THEN
  item_key:=(p_data->>'item')::bigint;
  IF p_action='opening' THEN
   SELECT * INTO bin FROM erp_private.t11_bins WHERE id=(p_data->>'bin')::bigint AND branch_id=branch.id AND kind='available';
   IF bin.id IS NULL THEN RAISE EXCEPTION 'Choose an available bin in this branch' USING ERRCODE='42501'; END IF;
  END IF;
 ELSE RAISE EXCEPTION 'Stock record unavailable in this branch' USING ERRCODE='42501';
 END IF;
 SELECT * INTO item FROM erp_private.t11_items WHERE id=item_key FOR UPDATE;
 IF item.id IS NULL OR (p_action='opening' AND item.company_id<>branch.owner_company_id) THEN
  RAISE EXCEPTION 'Stock item unavailable' USING ERRCODE='42501'; END IF;

 SELECT * INTO unit FROM erp_private.t11_units WHERE id=item.unit_id;
 IF p_action IN('demand','opening','count','reserve','correction') THEN
  IF unit.id IS DISTINCT FROM (p_data->>'uom')::bigint THEN RAISE EXCEPTION 'Use the exact item unit' USING ERRCODE='22023'; END IF;
  qty:=erp_private.t11_quantity(p_data,'quantity',unit.decimal_places,p_action='count');
  IF item.trace='serial' AND qty>1 AND p_action<>'demand' THEN
   RAISE EXCEPTION 'A serialised layer holds a single unit' USING ERRCODE='22023'; END IF;
 END IF;
 IF layer_key IS NOT NULL THEN SELECT * INTO layer FROM erp_private.t11_layers WHERE id=layer_key FOR UPDATE; END IF;
 IF reservation.id IS NOT NULL THEN SELECT * INTO reservation FROM erp_private.t11_reservations WHERE id=reservation.id FOR UPDATE; END IF;
 IF review.id IS NOT NULL THEN SELECT * INTO review FROM erp_private.t11_reviews WHERE id=review.id FOR UPDATE; END IF;
 IF p_action='reserve' AND p_data->>'destination' IS NOT NULL THEN
  dest:=erp_private.t11_bin_access(cap,(p_data->>'destination')::bigint);
 ELSIF reservation.destination_bin IS NOT NULL THEN
  dest:=erp_private.t11_bin_access(cap,reservation.destination_bin,p_action<>'cancel');
 ELSIF move.kind='transfer' THEN
  SELECT * INTO destination_layer FROM erp_private.t11_layers WHERE id=move.to_layer FOR UPDATE;
  dest:=erp_private.t11_bin_access(cap,destination_layer.bin_id);
  IF p_action='decide' AND booking THEN PERFORM erp_private.t11_scope('supply.stock',dest.company_id,dest.branch_id); END IF;
 END IF;
 IF bin.id IS NOT NULL AND p_action IN('reserve','send','complete','opening','count','correction','decide','post')
   AND NOT erp_private.t06_site_allowed(bin.site_id,bin.company_id,bin.branch_id,
     (now() AT TIME ZONE 'Asia/Dubai')::date,(now() AT TIME ZONE 'Asia/Dubai')::date) THEN
  RAISE EXCEPTION 'Stock site is unavailable in its assigned branch' USING ERRCODE='42501';
 END IF;
 IF dest.id IS NOT NULL AND (dest.id=bin.id OR dest.kind<>'available' OR bin.kind<>'available') THEN
  RAISE EXCEPTION 'Use different available source and destination bins' USING ERRCODE='PT409'; END IF;

 IF p_action='value' THEN
  SELECT * INTO owner FROM erp_private.t11_owners WHERE id=layer.owner_id;
  PERFORM erp_private.t11_scope('supply.value',owner.company_id,owner.branch_id);
 END IF;
 digest:=erp_private.t02_digest(jsonb_build_array(branch.id,p_action,p_data));
 saved:=erp_private.t02_replay('t11-stock',p_operation,digest);
 IF saved IS NOT NULL THEN
  -- A pre-migration combined vote may include a stock receipt.
  IF p_action='decide' AND saved->>'movement' IS NOT NULL AND NOT booking THEN
   PERFORM erp_private.t11_scope('supply.stock',branch.owner_company_id,branch.id);
   IF dest.id IS NOT NULL THEN PERFORM erp_private.t11_scope('supply.stock',dest.company_id,dest.branch_id); END IF;
  END IF;
  RETURN saved;
 END IF;
 IF p_action='demand' THEN
  SELECT * INTO owner FROM erp_private.t11_owners WHERE id=(p_data->>'owner')::bigint;
  IF owner.id IS NULL OR (owner.branch_id<>branch.id AND NOT EXISTS(SELECT 1 FROM erp_private.t11_layers l
   JOIN erp_private.t11_bins b ON b.id=l.bin_id WHERE l.owner_id=owner.id AND l.item_id=item.id AND b.branch_id=branch.id))
  OR (item.company_id<>branch.owner_company_id AND NOT EXISTS(SELECT 1 FROM erp_private.t11_layers l JOIN erp_private.t11_bins b ON b.id=l.bin_id
     WHERE l.item_id=item.id AND l.owner_id=owner.id AND b.branch_id=branch.id)) THEN
   RAISE EXCEPTION 'Choose a stock owner and item available in this branch' USING ERRCODE='42501'; END IF;
  SELECT j.* INTO job FROM erp_private.t10_job_cycles j JOIN erp_private.t10_assessments a ON a.id=j.assessment_id
  WHERE j.id=(p_data->>'job')::bigint AND a.branch_id=branch.id AND j.state IN('planned','in-progress') FOR SHARE OF j;
  SELECT * INTO fuel FROM erp_private.t11_fuel_vouchers WHERE id=(p_data->>'fuel')::bigint AND branch_id=branch.id;
  is_part:=item.kind='part'; stamp:=erp_private.t11_key(p_data,'source_line',100);
  IF (is_part AND (job.id IS NULL OR p_data->>'fuel' IS NOT NULL)) OR
     (NOT is_part AND (fuel.accepted_at IS NULL OR fuel.source_kind NOT IN('tank','tanker') OR qty<>fuel.litres
        OR fuel.source_item IS DISTINCT FROM item.id OR fuel.source_owner IS DISTINCT FROM owner.id OR p_data->>'job' IS NOT NULL)) THEN
   RAISE EXCEPTION 'Use a current Workshop job or the exact verified internal fuel voucher' USING ERRCODE='PT409'; END IF;
  INSERT INTO erp_private.t11_demands(company_id,branch_id,item_id,owner_id,job_id,fuel_id,source_revision,source_line,quantity,actor_id,reason)
  VALUES(branch.owner_company_id,branch.id,item.id,owner.id,job.id,fuel.id,job.revision,stamp,qty,actor,note)
  ON CONFLICT DO NOTHING RETURNING id INTO identity;
  IF identity IS NULL THEN RAISE EXCEPTION 'This demand source is already recorded' USING ERRCODE='PT409'; END IF;
 ELSIF p_action='opening' THEN
  SELECT * INTO owner FROM erp_private.t11_owners WHERE id=(p_data->>'owner')::bigint AND branch_id=branch.id;
  IF owner.id IS NULL THEN RAISE EXCEPTION 'Choose a local legal stock owner group' USING ERRCODE='42501'; END IF;
  lot_code:=nullif(upper(btrim(p_data->>'lot')),''); serial_code:=nullif(upper(btrim(p_data->>'serial')),'');
  SELECT l.* INTO layer FROM erp_private.t11_layers l LEFT JOIN erp_private.t11_serials s ON s.id=l.serial_id
  WHERE l.is_opening AND l.item_id=item.id AND l.owner_id=owner.id AND l.bin_id=bin.id
   AND l.lot IS NOT DISTINCT FROM lot_code AND s.serial IS NOT DISTINCT FROM serial_code FOR UPDATE OF l;
  IF layer.id IS NULL THEN
   layer_key:=erp_private.t11_new_layer(item.id,owner.id,bin.id,lot_code,serial_code,true);
  ELSIF NOT EXISTS(SELECT 1 FROM erp_private.t11_reviews r WHERE r.layer_id=layer.id AND r.kind='opening' AND r.outcome IS DISTINCT FROM 'rejected') THEN
   layer_key:=layer.id;
  ELSE RAISE EXCEPTION 'This opening identity is already recorded or awaiting review' USING ERRCODE='PT409'; END IF;
  INSERT INTO erp_private.t11_reviews(kind,layer_id,expected_revision,quantity,proposed_by,reason)
  VALUES('opening',layer_key,coalesce(layer.revision,1),qty,actor,note) RETURNING id INTO identity;
 ELSIF p_action IN('count','correction') THEN
  IF p_action='count' THEN
   IF layer.revision IS DISTINCT FROM (p_data->>'revision')::bigint OR bin.kind<>'available' OR layer.count_root IS NOT NULL THEN
    RAISE EXCEPTION 'Recount the current available layer revision' USING ERRCODE='PT409'; END IF;
   decision:='count';
  ELSE
   decision:=p_data->>'mode';
   IF coalesce(decision,'') NOT IN('unused-return','reverse') OR (decision='unused-return' AND move.kind<>'issue') THEN
    RAISE EXCEPTION 'Choose an existing issue or completed transfer and correction kind' USING ERRCODE='PT409'; END IF;
  END IF;
  INSERT INTO erp_private.t11_reviews(kind,layer_id,original_id,expected_revision,quantity,proposed_by,reason)
  VALUES(decision,layer.id,move.id,layer.revision,qty,actor,note) RETURNING id INTO identity;
 ELSIF p_action IN('decide','post') THEN
  decision:=CASE WHEN p_action='post' THEN review.outcome ELSE p_data->>'outcome' END;
  qty:=review.quantity;
  IF p_action='decide' AND (NOT erp_private.t22_reviewer_current(actor,branch.owner_company_id,branch.id)
    OR (dest.id IS NOT NULL AND NOT erp_private.t22_reviewer_current(actor,dest.company_id,dest.branch_id))) THEN
   RAISE EXCEPTION 'Current adjustment reviewer authority required' USING ERRCODE='42501'; END IF;
  IF p_action='decide' AND (review.proposed_by=actor OR review.decided_at IS NOT NULL
    OR coalesce(decision,'') NOT IN('approved','rejected')) THEN
   RAISE EXCEPTION 'An independent current stock decision is required' USING ERRCODE='PT409'; END IF;
  IF p_action='post' AND (decision IS DISTINCT FROM 'approved' OR review.decided_by IS NULL
      OR review.decided_by=review.proposed_by OR review.decision_digest IS NULL
      OR review.posted_at IS NOT NULL OR review.movement_id IS NOT NULL) THEN
   RAISE EXCEPTION 'Select an authorized unposted adjustment' USING ERRCODE='PT409'; END IF;
  IF decision='approved' THEN
   IF layer.revision<>review.expected_revision OR bin.kind<>'available'
    OR (review.original_id IS NOT NULL AND (move.from_layer IS DISTINCT FROM layer.id
        OR move.kind NOT IN('issue','transfer') OR (review.kind='unused-return' AND move.kind<>'issue'))) THEN
    RAISE EXCEPTION 'Stock changed since the adjustment was prepared' USING ERRCODE='PT409'; END IF;
   IF review.original_id IS NOT NULL THEN
    SELECT coalesce(sum(m.quantity),0) INTO sent FROM erp_private.t11_movements m
    WHERE m.linked_movement=move.id AND m.kind IN('unused-return','reverse');
    IF qty>move.quantity-sent THEN RAISE EXCEPTION 'Correction exceeds the unreturned original quantity' USING ERRCODE='PT409'; END IF;
   END IF;
   -- Bind the exact physical source, movement, destination and current pilot versions.
   material:=erp_private.t02_digest(jsonb_build_array(review.id,review.kind,review.proposed_by,review.reason,
    review.quantity,review.original_id,review.expected_revision,layer.id,layer.item_id,layer.owner_id,layer.bin_id,
    layer.lot,layer.serial_id,layer.revision,move.kind,move.quantity,move.to_layer,destination_layer.revision,
    destination_layer.bin_id,branch.owner_company_id,branch.id,dest.company_id,dest.branch_id,
    (SELECT max(p.id) FROM erp_private.t11_policies p WHERE p.branch_id=branch.id AND p.domain='stock' AND p.decided_at IS NOT NULL),
    (SELECT max(p.id) FROM erp_private.t11_policies p WHERE p.branch_id=dest.branch_id AND p.domain='stock' AND p.decided_at IS NOT NULL)));
   IF p_action='post' AND (material IS DISTINCT FROM review.decision_digest
     OR NOT erp_private.t22_reviewer_current(review.decided_by,branch.owner_company_id,branch.id)
     OR (dest.id IS NOT NULL AND NOT erp_private.t22_reviewer_current(review.decided_by,dest.company_id,dest.branch_id))) THEN
    RAISE EXCEPTION 'The approved adjustment or reviewer authority changed' USING ERRCODE='PT409'; END IF;
  END IF;
  IF p_action='decide' THEN
   UPDATE erp_private.t11_reviews SET outcome=decision,decided_by=actor,decided_at=clock_timestamp(),
     decision_reason=note,decision_digest=material,decision_operation=p_operation WHERE id=review.id;
  END IF;
  IF booking THEN
   IF review.kind='opening' THEN
    move_id:=erp_private.t11_move('opening',NULL,layer.id,qty,actor,note,NULL,NULL,review.id);
   ELSIF review.kind='count' THEN
    SELECT sum(l.on_hand) INTO sent FROM erp_private.t11_layers l WHERE l.id=layer.id OR l.count_root=layer.id;
    IF qty<sent THEN
     left_qty:=sent-qty;
     FOR counted IN SELECT l.id,l.on_hand-l.reserved AS available FROM erp_private.t11_layers l
       WHERE (l.id=layer.id OR l.count_root=layer.id) AND l.on_hand>l.reserved ORDER BY (l.id=layer.id),l.id
     LOOP
      portion:=least(counted.available,left_qty);
      move_id:=erp_private.t11_move('count-down',counted.id,NULL,portion,actor,note,NULL,NULL,review.id);
      left_qty:=left_qty-portion;
      EXIT WHEN left_qty=0;
     END LOOP;
     IF left_qty>0 THEN RAISE EXCEPTION 'The count cannot remove reserved quantities' USING ERRCODE='PT409'; END IF;
    ELSIF qty>sent THEN
     IF layer.serial_id IS NOT NULL THEN
      RAISE EXCEPTION 'Restore an issued serial through its linked correction' USING ERRCODE='PT409'; END IF;
     to_id:=erp_private.t11_matching_layer(layer,bin.id,false);
     UPDATE erp_private.t11_layers SET count_root=layer.id WHERE id=to_id;
     move_id:=erp_private.t11_move('count-up',NULL,to_id,qty-sent,actor,note,NULL,NULL,review.id);
    ELSE
     UPDATE erp_private.t11_layers SET revision=revision+1 WHERE id=layer.id;
    END IF;
   ELSE
    move_id:=erp_private.t11_move(review.kind,move.to_layer,layer.id,qty,actor,note,NULL,move.id,review.id);
   END IF;
   UPDATE erp_private.t11_reviews SET movement_id=move_id,posted_by=actor,posted_at=clock_timestamp(),
    post_operation=p_operation WHERE id=review.id;
  END IF;
  identity:=review.id;
 ELSIF p_action='reserve' THEN
  request_key:=(p_data->>'demand')::bigint;
  IF bin.kind<>'available' OR num_nonnulls(request_key,dest.id)<>1 OR layer.on_hand-layer.reserved<qty THEN
   RAISE EXCEPTION 'The selected available stock cannot satisfy this reservation' USING ERRCODE='PT409'; END IF;
  IF request_key IS NOT NULL THEN
   SELECT * INTO demand FROM erp_private.t11_demands d WHERE d.id=request_key AND d.branch_id=branch.id
    AND d.item_id=layer.item_id AND d.owner_id=layer.owner_id FOR UPDATE;
   SELECT coalesce(sum(r.quantity),0)-coalesce((SELECT sum(m.quantity) FROM erp_private.t11_movements m
     JOIN erp_private.t11_movements original ON original.id=m.linked_movement JOIN erp_private.t11_reservations r0 ON r0.id=original.reservation_id
     WHERE r0.demand_id=request_key AND m.kind IN('unused-return','reverse')),0)
   INTO sent FROM erp_private.t11_reservations r WHERE r.demand_id=request_key AND r.state<>'cancelled';
   IF demand.id IS NULL OR NOT erp_private.t11_workshop_demand_current(demand) OR qty+sent>demand.quantity
     OR (demand.fuel_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM erp_private.t11_fuel_vouchers f
        WHERE f.id=demand.fuel_id AND f.source_bin=bin.id AND f.source_item=item.id AND f.source_owner=layer.owner_id)) THEN
    RAISE EXCEPTION 'Demand scope, source or remaining quantity changed' USING ERRCODE='PT409'; END IF;
  END IF;
  stamp:=erp_private.t11_key(p_data,'reference',100);
  INSERT INTO erp_private.t11_reservations(layer_id,demand_id,destination_bin,reference,quantity,state,opened_by)
  VALUES(layer.id,demand.id,dest.id,stamp,qty,'reserved',actor)
  ON CONFLICT DO NOTHING RETURNING id INTO identity;
  IF identity IS NULL THEN RAISE EXCEPTION 'This reservation reference is retained' USING ERRCODE='PT409'; END IF;
  UPDATE erp_private.t11_layers SET reserved=reserved+qty,revision=revision+1 WHERE id=layer.id;
 ELSIF p_action IN('send','complete','cancel') THEN
  IF (p_action='send' AND (reservation.state<>'reserved' OR dest.id IS NULL))
   OR (p_action='complete' AND ((dest.id IS NOT NULL AND (reservation.state<>'in-transit' OR reservation.sent_by=actor))
      OR (dest.id IS NULL AND reservation.state<>'reserved')))
   OR (p_action='cancel' AND reservation.state NOT IN('reserved','in-transit')) THEN
   RAISE EXCEPTION 'Choose an active reservation and an independent receiver for an in-transit transfer' USING ERRCODE='PT409'; END IF;
  IF p_action='send' THEN
   UPDATE erp_private.t11_reservations SET state='in-transit',sent_by=actor,sent_at=clock_timestamp() WHERE id=reservation.id;
  ELSE
   qty:=reservation.quantity;
   IF p_action='complete' AND reservation.demand_id IS NOT NULL THEN
    SELECT * INTO demand FROM erp_private.t11_demands WHERE id=reservation.demand_id FOR UPDATE;
    IF NOT erp_private.t11_workshop_demand_current(demand) THEN
     RAISE EXCEPTION 'Workshop job is no longer open for issue' USING ERRCODE='PT409'; END IF;
    IF demand.fuel_id IS NOT NULL THEN
     SELECT * INTO fuel FROM erp_private.t11_fuel_vouchers WHERE id=demand.fuel_id FOR SHARE;
     IF fuel.accepted_at IS NULL OR fuel.accepted_by IS NULL OR fuel.reported_by=fuel.accepted_by
      OR NOT erp_private.t22_reviewer_current(fuel.accepted_by,branch.owner_company_id,branch.id)
      OR fuel.source_kind NOT IN('tank','tanker') OR fuel.litres<>demand.quantity OR qty>demand.quantity
      OR ROW(fuel.company_id,fuel.branch_id,fuel.source_bin,fuel.source_item,fuel.source_owner)
        IS DISTINCT FROM ROW(branch.owner_company_id,branch.id,bin.id,layer.item_id,layer.owner_id) THEN
      RAISE EXCEPTION 'Reconcile the exact accepted fuel voucher before issue' USING ERRCODE='PT409'; END IF;
    END IF;
    IF demand.job_id IS NOT NULL THEN
     PERFORM 1 FROM erp_private.t10_job_cycles WHERE id=demand.job_id FOR SHARE;
     IF NOT erp_private.t11_workshop_demand_current(demand) THEN RAISE EXCEPTION 'Workshop job changed before issue' USING ERRCODE='PT409'; END IF;
    END IF;
   END IF;
   UPDATE erp_private.t11_layers SET reserved=reserved-qty,revision=revision+1 WHERE id=layer.id;
   IF p_action='complete' THEN
    IF dest.id IS NOT NULL THEN to_id:=erp_private.t11_matching_layer(layer,dest.id,true); END IF;
    move_id:=erp_private.t11_move(CASE WHEN dest.id IS NULL THEN 'issue' ELSE 'transfer' END,
      layer.id,to_id,qty,actor,note,reservation.id);
   END IF;
   UPDATE erp_private.t11_reservations SET state=CASE WHEN p_action='complete' THEN 'completed' ELSE 'cancelled' END,
    closed_by=actor,closed_at=clock_timestamp(),close_reason=note WHERE id=reservation.id;
  END IF;
  identity:=reservation.id;
 ELSE
  IF layer.finance_root IS NOT NULL OR NOT EXISTS(SELECT 1 FROM erp_private.t11_movements m WHERE m.to_layer=layer.id) THEN
   RAISE EXCEPTION 'Verify valuation at its received origin after quantity is booked' USING ERRCODE='PT409'; END IF;
  requested_currency:=erp_private.t11_key(p_data,'currency',3);
  IF NOT EXISTS(SELECT 1 FROM public.currencies c WHERE c.currency_code=requested_currency AND c.is_active) THEN
   RAISE EXCEPTION 'Use an active currency' USING ERRCODE='22023'; END IF;
  INSERT INTO erp_private.t11_values(layer_id,unit_cost,currency,finance_ref,verified_by)
  VALUES(layer.id,erp_private.t11_quantity(p_data,'unit_cost',4,true),requested_currency,erp_private.t11_key(p_data,'finance_ref',150),actor)
  ON CONFLICT DO NOTHING RETURNING layer_id INTO identity;
  IF identity IS NULL THEN RAISE EXCEPTION 'This origin already has a retained Finance valuation' USING ERRCODE='PT409'; END IF;
 END IF;
 result:=jsonb_build_object('id',identity,'movement',move_id,'layer',coalesce(layer.id,layer_key));
 IF p_action IN('decide','post') THEN
  result:=result||jsonb_build_object('decision',decision,'posted',booking);
 END IF;
 IF move_id IS NOT NULL THEN
  SELECT result||jsonb_build_object('quantity',m.quantity,'owner',layer.owner_id,'revision',m.id,'recorded_at',m.occurred_at,
   'valuation',CASE WHEN m.verified_amount IS NULL THEN 'pending-finance' ELSE 'verified' END)
  INTO result FROM erp_private.t11_movements m WHERE m.id=move_id;
 END IF;
 RETURN erp_private.t02_save_receipt('t11-stock',p_operation,digest,result);
END $$;

CREATE OR REPLACE FUNCTION public.t11_purchase_command(p_operation uuid,p_branch bigint,p_action text,p_data jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE branch public.branches; order_line erp_private.t11_purchase_lines; receipt erp_private.t11_goods_receipts;
 item erp_private.t11_items; unit erp_private.t11_units; owner erp_private.t11_owners; demand erp_private.t11_demands;
 bin erp_private.t11_bins; quarantine erp_private.t11_bins; source erp_private.t11_layers; original erp_private.t11_movements;
 actor bigint:=public.current_user_profile_id(); keys text[]; cap text; digest text; replay jsonb;
 note text; ref text; comparison text; decision text; trace_lot text; trace_serial text; ref_line numeric;
 qty numeric; previous_qty numeric; admitted numeric; rejected_qty numeric; quarantine_qty numeric;
 identity bigint; layer_id bigint; accepted_move bigint; quarantine_move bigint; movement bigint; item_key bigint; order_key bigint;
BEGIN
 keys:=CASE p_action
 WHEN 'prepare' THEN ARRAY['supplier','item','owner','demand','reference','line','uom','quantity','comparison']
 WHEN 'approve' THEN ARRAY['purchase']
 WHEN 'receive' THEN ARRAY['purchase','delivery_note','uom','quantity','accepted','rejected','quarantined','bin','quarantine_bin','lot','serial']
 WHEN 'quarantine' THEN ARRAY['receipt','outcome','uom','quantity','bin','inspection_ref']
 WHEN 'supplier-return' THEN ARRAY['receipt','movement','reference','uom','quantity']
 END;
 IF keys IS NULL OR NOT erp_private.t05_fields(p_data,keys||ARRAY['reason']) THEN
  RAISE EXCEPTION 'Choose a valid purchasing action' USING ERRCODE='22023'; END IF;
 SELECT * INTO branch FROM public.branches WHERE id=p_branch;
 cap:=CASE WHEN p_action IN('approve','quarantine') THEN 'supply.purchase.approve' ELSE 'supply.purchase' END;
 PERFORM erp_private.t11_scope(cap,branch.owner_company_id,branch.id);
 PERFORM erp_private.t11_pilot(branch.owner_company_id,branch.id,'purchasing');
 IF p_action IN('receive','quarantine','supplier-return') THEN PERFORM erp_private.t11_pilot(branch.owner_company_id,branch.id,'stock'); END IF;
 note:=erp_private.t10_text(p_data,'reason',1000);
 IF p_action IN('quarantine','supplier-return') THEN
  SELECT r.* INTO receipt FROM erp_private.t11_goods_receipts r JOIN erp_private.t11_purchase_lines l ON l.id=r.purchase_id
  WHERE r.id=(p_data->>'receipt')::bigint AND l.branch_id=branch.id;
  order_key:=receipt.purchase_id;
 ELSE order_key:=(p_data->>'purchase')::bigint;
 END IF;
 IF p_action<>'prepare' THEN
  SELECT * INTO order_line FROM erp_private.t11_purchase_lines WHERE id=order_key AND branch_id=branch.id;
  IF order_line.id IS NULL THEN RAISE EXCEPTION 'Purchase receipt unavailable in this branch' USING ERRCODE='42501'; END IF;
  item_key:=order_line.item_id;
 ELSE item_key:=(p_data->>'item')::bigint; END IF;
 SELECT * INTO item FROM erp_private.t11_items WHERE id=item_key AND company_id=branch.owner_company_id FOR UPDATE;
 IF item.id IS NULL THEN RAISE EXCEPTION 'Use an item from this company catalogue' USING ERRCODE='42501'; END IF;
 IF order_key IS NOT NULL THEN SELECT * INTO order_line FROM erp_private.t11_purchase_lines WHERE id=order_key FOR UPDATE; END IF;
 SELECT * INTO unit FROM erp_private.t11_units WHERE id=item.unit_id;
 IF p_action<>'approve' THEN
  IF unit.id IS DISTINCT FROM (p_data->>'uom')::bigint THEN RAISE EXCEPTION 'Use the exact purchase item unit' USING ERRCODE='22023'; END IF;
  qty:=erp_private.t11_quantity(p_data,'quantity',unit.decimal_places);
 END IF;

 -- Replay is subject to the same bin authority as first-time booking.
 IF (p_action='receive' AND (p_data->>'accepted')::numeric>0) OR (p_action='quarantine' AND p_data->>'outcome'='accepted') THEN
  bin:=erp_private.t11_bin_access('supply.stock',(p_data->>'bin')::bigint);
  IF bin.branch_id<>branch.id OR bin.kind<>'available' THEN RAISE EXCEPTION 'Use an available bin in this receiving branch' USING ERRCODE='42501'; END IF;
 END IF;
 IF p_action='receive' AND (p_data->>'quarantined')::numeric>0 THEN
  quarantine:=erp_private.t11_bin_access('supply.stock',(p_data->>'quarantine_bin')::bigint);
  IF quarantine.branch_id<>branch.id OR quarantine.kind<>'quarantine' THEN RAISE EXCEPTION 'Use the receiving branch quarantine bin' USING ERRCODE='42501'; END IF;
 END IF;
 IF p_action='quarantine' THEN
  SELECT l.* INTO source FROM erp_private.t11_movements m JOIN erp_private.t11_layers l ON l.id=m.to_layer
   WHERE m.id=receipt.quarantine_movement AND m.kind='goods-quarantined' FOR UPDATE OF l;
  IF source.id IS NULL THEN RAISE EXCEPTION 'Quarantine layer unavailable' USING ERRCODE='PT409'; END IF;
  quarantine:=erp_private.t11_bin_access(cap,source.bin_id);
  IF quarantine.branch_id<>branch.id OR quarantine.kind<>'quarantine'
     OR source.item_id<>item.id OR source.owner_id<>order_line.owner_id THEN
   RAISE EXCEPTION 'Quarantine source changed' USING ERRCODE='42501'; END IF;
 END IF;
 IF p_action='supplier-return' THEN
  SELECT m.* INTO original FROM erp_private.t11_movements m WHERE m.id=(p_data->>'movement')::bigint
   AND (m.id IN(receipt.accepted_movement,receipt.quarantine_movement)
    OR EXISTS(SELECT 1 FROM erp_private.t11_quarantine_decisions d WHERE d.receipt_id=receipt.id AND d.movement_id=m.id));
  IF original.id IS NULL THEN RAISE EXCEPTION 'Select the exact stock movement admitted by this goods receipt' USING ERRCODE='PT409'; END IF;
  SELECT * INTO source FROM erp_private.t11_layers WHERE id=original.to_layer FOR UPDATE;
  bin:=erp_private.t11_bin_access('supply.stock',source.bin_id);
  IF bin.branch_id<>branch.id THEN RAISE EXCEPTION 'Exact receiving branch authority is required' USING ERRCODE='42501'; END IF;
 END IF;
 digest:=erp_private.t02_digest(jsonb_build_array(branch.id,p_action,p_data));
 replay:=erp_private.t02_replay('t11-purchase',p_operation,digest);
 IF replay IS NOT NULL THEN RETURN replay; END IF;
 IF p_action='prepare' THEN
  comparison:=nullif(btrim(p_data->>'comparison'),'');
  IF length(comparison)>150 OR NOT erp_private.t11_supplier_ready((p_data->>'supplier')::bigint,branch.owner_company_id,branch.id,comparison) THEN
   RAISE EXCEPTION 'Select a currently approved Party Master vendor and its required comparison' USING ERRCODE='PT409'; END IF;
  SELECT * INTO owner FROM erp_private.t11_owners WHERE id=(p_data->>'owner')::bigint AND branch_id=branch.id;
  IF owner.id IS NULL THEN RAISE EXCEPTION 'Choose a stock owner for this branch' USING ERRCODE='42501'; END IF;
  IF p_data->>'demand' IS NOT NULL THEN
   SELECT * INTO demand FROM erp_private.t11_demands d WHERE d.id=(p_data->>'demand')::bigint AND d.branch_id=branch.id
    AND d.item_id=item.id AND d.owner_id=owner.id;
   IF demand.id IS NULL OR NOT erp_private.t11_workshop_demand_current(demand) THEN
    RAISE EXCEPTION 'Choose an open demand for this item and owner' USING ERRCODE='PT409'; END IF;
  END IF;
  ref:=erp_private.t11_key(p_data,'reference',100);
  ref_line:=erp_private.t11_quantity(p_data,'line',0);
  IF ref_line>2147483647 THEN RAISE EXCEPTION 'Enter a valid purchase line number' USING ERRCODE='22023'; END IF;
  INSERT INTO erp_private.t11_purchase_lines(company_id,branch_id,supplier_id,item_id,owner_id,demand_id,reference,line_no,
    quantity,comparison_ref,prepared_by,reason)
  VALUES(branch.owner_company_id,branch.id,(p_data->>'supplier')::bigint,item.id,owner.id,demand.id,ref,ref_line,qty,comparison,actor,note)
  ON CONFLICT DO NOTHING RETURNING id INTO identity;
  IF identity IS NULL THEN RAISE EXCEPTION 'This purchase line is already recorded' USING ERRCODE='PT409'; END IF;
 ELSIF p_action='approve' THEN
  IF order_line.approved_at IS NOT NULL OR order_line.prepared_by=actor OR
   NOT erp_private.t11_supplier_ready(order_line.supplier_id,branch.owner_company_id,branch.id,order_line.comparison_ref) THEN
   RAISE EXCEPTION 'Independent current purchasing approval is required' USING ERRCODE='PT409'; END IF;
  IF order_line.demand_id IS NOT NULL THEN
   SELECT * INTO demand FROM erp_private.t11_demands WHERE id=order_line.demand_id FOR UPDATE;
   SELECT coalesce(sum(l.quantity),0) INTO previous_qty FROM erp_private.t11_purchase_lines l
    WHERE l.demand_id=demand.id AND l.approved_at IS NOT NULL;
   IF NOT erp_private.t11_workshop_demand_current(demand) OR order_line.quantity+previous_qty>demand.quantity THEN
    RAISE EXCEPTION 'Proposed commitment exceeds the remaining demand or belongs to a closed job' USING ERRCODE='PT409'; END IF;
   IF demand.job_id IS NOT NULL THEN
    PERFORM 1 FROM erp_private.t10_job_cycles WHERE id=demand.job_id FOR SHARE;
    IF NOT erp_private.t11_workshop_demand_current(demand) THEN RAISE EXCEPTION 'Workshop job changed before purchase approval' USING ERRCODE='PT409'; END IF;
   END IF;
  END IF;
  UPDATE erp_private.t11_purchase_lines SET approved_at=clock_timestamp(),approved_by=actor,approval_reason=note WHERE id=order_line.id;
  identity:=order_line.id;
 ELSIF p_action='receive' THEN
  IF order_line.approved_at IS NULL OR order_line.approved_by IS NULL OR order_line.approved_by=order_line.prepared_by OR order_line.company_id<>branch.owner_company_id THEN RAISE EXCEPTION 'Approve the exact purchase line before receiving' USING ERRCODE='PT409'; END IF;
  ref:=erp_private.t11_key(p_data,'delivery_note',100);
  admitted:=erp_private.t11_quantity(p_data,'accepted',unit.decimal_places,true);
  rejected_qty:=erp_private.t11_quantity(p_data,'rejected',unit.decimal_places,true);
  quarantine_qty:=erp_private.t11_quantity(p_data,'quarantined',unit.decimal_places,true);
  SELECT coalesce(sum(r.delivered),0) INTO previous_qty FROM erp_private.t11_goods_receipts r WHERE r.purchase_id=order_line.id;
  IF qty<>admitted+rejected_qty+quarantine_qty OR qty+previous_qty>order_line.quantity OR (item.trace='serial' AND qty<>1)
   OR EXISTS(SELECT 1 FROM erp_private.t11_goods_receipts r WHERE r.purchase_id=order_line.id AND r.delivery_note=ref) THEN
   RAISE EXCEPTION 'Reconcile the delivery split, remaining order or serial and use a new delivery note' USING ERRCODE='PT409'; END IF;
  trace_lot:=nullif(upper(btrim(p_data->>'lot')),''); trace_serial:=nullif(upper(btrim(p_data->>'serial')),'');
  IF (item.trace='lot')<>(trace_lot IS NOT NULL) OR (item.trace='serial')<>(trace_serial IS NOT NULL)
    OR coalesce(length(trace_lot),0)>150 OR coalesce(length(trace_serial),0)>150 THEN
   RAISE EXCEPTION 'Record the exact delivered lot or serial' USING ERRCODE='22023'; END IF;
  IF admitted>0 THEN
   layer_id:=erp_private.t11_new_layer(item.id,order_line.owner_id,bin.id,trace_lot,trace_serial,false);
   accepted_move:=erp_private.t11_move('goods-accepted',NULL,layer_id,admitted,actor,note);
  END IF;
  IF quarantine_qty>0 THEN
   layer_id:=erp_private.t11_new_layer(item.id,order_line.owner_id,quarantine.id,trace_lot,trace_serial,false);
   quarantine_move:=erp_private.t11_move('goods-quarantined',NULL,layer_id,quarantine_qty,actor,note);
  END IF;
  INSERT INTO erp_private.t11_goods_receipts(purchase_id,delivery_note,lot,serial,delivered,accepted,rejected,quarantined,
    accepted_movement,quarantine_movement,actor_id,reason)
  VALUES(order_line.id,ref,trace_lot,trace_serial,qty,admitted,rejected_qty,quarantine_qty,accepted_move,quarantine_move,actor,note) RETURNING id INTO identity;
 ELSIF p_action='quarantine' THEN
  decision:=p_data->>'outcome';
  SELECT coalesce(sum(d.quantity),0) INTO previous_qty FROM erp_private.t11_quarantine_decisions d WHERE d.receipt_id=receipt.id;
  IF receipt.actor_id=actor OR coalesce(decision,'') NOT IN('accepted','rejected') OR qty+previous_qty>receipt.quarantined THEN
   RAISE EXCEPTION 'Independent inspection must cover the remaining quarantined quantity' USING ERRCODE='PT409'; END IF;
  ref:=erp_private.t11_key(p_data,'inspection_ref',100);
  IF EXISTS(SELECT FROM erp_private.t11_quarantine_decisions d WHERE d.receipt_id=receipt.id AND d.inspection_ref=ref) THEN
   RAISE EXCEPTION 'Inspection already recorded for this receipt' USING ERRCODE='PT409'; END IF;
  IF decision='accepted' THEN
   layer_id:=erp_private.t11_matching_layer(source,bin.id,true);
   movement:=erp_private.t11_move('quarantine-accepted',source.id,layer_id,qty,actor,note,NULL,receipt.quarantine_movement);
  END IF;
  INSERT INTO erp_private.t11_quarantine_decisions(receipt_id,outcome,quantity,movement_id,actor_id,reason,inspection_ref)
  VALUES(receipt.id,decision,qty,movement,actor,note,ref) RETURNING id INTO identity;
 ELSE
  ref:=erp_private.t11_key(p_data,'reference',100);
  SELECT coalesce(sum(m.quantity),0) INTO previous_qty FROM erp_private.t11_movements m
  WHERE m.linked_movement=original.id AND m.kind='supplier-return';
  admitted:=original.quantity;
  IF original.id=receipt.quarantine_movement THEN
   SELECT coalesce(sum(d.quantity),0) INTO admitted FROM erp_private.t11_quarantine_decisions d
   WHERE d.receipt_id=receipt.id AND d.outcome='rejected';
  END IF;
  IF previous_qty+qty>admitted OR EXISTS(SELECT 1 FROM erp_private.t11_supplier_returns s WHERE s.receipt_id=receipt.id AND s.reference=ref) THEN
   RAISE EXCEPTION 'Return only the remaining quantity of this exact receipt and use a new reference' USING ERRCODE='PT409'; END IF;
  movement:=erp_private.t11_move('supplier-return',source.id,NULL,qty,actor,note,NULL,original.id);
  INSERT INTO erp_private.t11_supplier_returns(receipt_id,original_id,movement_id,reference,actor_id,reason)
  VALUES(receipt.id,original.id,movement,ref,actor,note) RETURNING id INTO identity;
 END IF;
 RETURN erp_private.t02_save_receipt('t11-purchase',p_operation,digest,jsonb_build_object('id',identity,
  'purchase',coalesce(order_line.id,identity),'movement',movement,'accepted_movement',accepted_move,'quarantine_movement',quarantine_move));
END $$;

CREATE OR REPLACE FUNCTION public.t11_fuel_command(p_operation uuid,p_asset bigint,p_action text,p_data jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE asset erp_private.fleet_assets; scope record; fuel erp_private.t11_fuel_vouchers;
 actor bigint:=public.current_user_profile_id(); keys text[]; digest text; saved jsonb; at_time timestamptz; evidence jsonb;
 note text; ref text; mode text; merchant bigint; fuel_bin bigint; fuel_item bigint; fuel_owner bigint;
BEGIN
 keys:=CASE p_action WHEN 'record' THEN ARRAY['source','source_ref','source_bin','source_item','source_owner','supplier','reference','occurred','litres','meter_unit','meter_value','evidence']
  WHEN 'verify' THEN ARRAY['voucher'] END;
 IF keys IS NULL OR NOT erp_private.t05_fields(p_data,keys||ARRAY['reason']) THEN
  RAISE EXCEPTION 'Choose a valid manual fuel action' USING ERRCODE='22023'; END IF;
 SELECT * INTO asset FROM erp_private.fleet_assets WHERE id=p_asset FOR UPDATE;
 IF asset.id IS NULL THEN RAISE EXCEPTION 'Fuel asset unavailable' USING ERRCODE='42501'; END IF;
 IF p_action='verify' THEN
  SELECT * INTO fuel FROM erp_private.t11_fuel_vouchers WHERE id=(p_data->>'voucher')::bigint AND asset_id=p_asset FOR UPDATE;
  SELECT fuel.company_id AS company_id,fuel.branch_id AS branch_id INTO scope;
 ELSE SELECT * INTO scope FROM erp_private.t06_operation_scope(asset.id);
 END IF;
 PERFORM erp_private.t11_scope(CASE WHEN p_action='verify' THEN 'supply.approve' ELSE 'supply.fuel' END,scope.company_id,scope.branch_id);
 -- A changed custody scope or lost DMS access invalidates even a receipt replay.
 IF p_action='verify' THEN
  IF NOT erp_private.t22_reviewer_current(actor,scope.company_id,scope.branch_id)
   OR NOT EXISTS(SELECT FROM erp_private.t06_operation_scope(asset.id) s WHERE s.company_id=fuel.company_id AND s.branch_id=fuel.branch_id) THEN
   RAISE EXCEPTION 'Fuel asset scope changed' USING ERRCODE='42501'; END IF;
  evidence:=jsonb_build_object('document',fuel.document_id,'version',fuel.version_id,'file',fuel.file_id);
 ELSE evidence:=p_data->'evidence'; END IF;
 IF erp_private.t10_original(asset.id,evidence,ARRAY['FLEET_FUEL_VOUCHER']) IS NOT TRUE THEN
  RAISE EXCEPTION 'Current voucher evidence unavailable' USING ERRCODE='42501'; END IF;
 digest:=erp_private.t02_digest(jsonb_build_array(asset.id,p_action,p_data));
 saved:=erp_private.t02_replay('t11-fuel',p_operation,digest);
 IF saved IS NOT NULL THEN
  IF NOT EXISTS(SELECT FROM erp_private.t11_fuel_vouchers f WHERE f.id=(saved->>'id')::bigint AND f.asset_id=asset.id
    AND f.company_id=scope.company_id AND f.branch_id=scope.branch_id AND f.document_id=(evidence->>'document')::bigint
    AND f.version_id=(evidence->>'version')::bigint AND f.file_id=(evidence->>'file')::bigint) THEN
   RAISE EXCEPTION 'Fuel receipt no longer matches the authorized scope' USING ERRCODE='42501'; END IF;
  RETURN saved;
 END IF;
 note:=erp_private.t10_text(p_data,'reason',1000);
 IF p_action='record' THEN
  mode:=p_data->>'source'; merchant:=(p_data->>'supplier')::bigint;
  at_time:=(p_data->>'occurred')::timestamptz;
  ref:=erp_private.t11_key(p_data,'reference',150);
  IF asset.status<>'active' OR at_time IS NULL OR NOT isfinite(at_time) OR at_time>statement_timestamp()
   OR coalesce(mode,'') NOT IN('station','card','tank','tanker') OR coalesce(p_data->>'meter_unit','') NOT IN('km','hours')
   OR (mode IN('station','card') AND merchant IS NULL)
   OR (merchant IS NOT NULL AND NOT erp_private.t11_party(merchant,scope.company_id,scope.branch_id)) THEN
   RAISE EXCEPTION 'Record the fuel source, meter and verified voucher original for this asset' USING ERRCODE='PT409'; END IF;
  fuel_bin:=(p_data->>'source_bin')::bigint; fuel_item:=(p_data->>'source_item')::bigint; fuel_owner:=(p_data->>'source_owner')::bigint;
  IF mode IN('tank','tanker') THEN
   IF NOT EXISTS(SELECT 1 FROM erp_private.t11_bins b CROSS JOIN erp_private.t11_items i CROSS JOIN erp_private.t11_owners o
    WHERE b.id=fuel_bin AND b.branch_id=scope.branch_id AND b.kind='available' AND i.id=fuel_item AND i.kind='fuel'
      AND i.company_id=scope.company_id AND o.id=fuel_owner AND o.branch_id=scope.branch_id) THEN
    RAISE EXCEPTION 'Select the exact local dispensing bin, fuel item and stock owner' USING ERRCODE='PT409'; END IF;
  ELSIF num_nonnulls(fuel_bin,fuel_item,fuel_owner)<>0 THEN
   RAISE EXCEPTION 'External fuel has a supplier source and no own stock location' USING ERRCODE='22023';
  END IF;
  INSERT INTO erp_private.t11_fuel_vouchers(asset_id,company_id,branch_id,source_kind,supplier_id,source_ref,source_bin,source_item,source_owner,reference,occurred_at,
    litres,meter_unit,meter_value,document_id,version_id,file_id,reported_by,reason)
  VALUES(asset.id,scope.company_id,scope.branch_id,mode,merchant,erp_private.t11_key(p_data,'source_ref',150),fuel_bin,fuel_item,fuel_owner,ref,at_time,erp_private.t11_quantity(p_data,'litres',3),
    p_data->>'meter_unit',erp_private.t11_quantity(p_data,'meter_value',3,true),(evidence->>'document')::bigint,
    (evidence->>'version')::bigint,(evidence->>'file')::bigint,actor,note)
  ON CONFLICT DO NOTHING RETURNING * INTO fuel;
  IF fuel.id IS NULL THEN RAISE EXCEPTION 'This voucher original or reference is already recorded' USING ERRCODE='PT409'; END IF;
 ELSE
  IF fuel.reported_by=actor OR fuel.accepted_at IS NOT NULL OR asset.status<>'active' THEN
   RAISE EXCEPTION 'An independent reviewer must check the current voucher original' USING ERRCODE='PT409'; END IF;
  UPDATE erp_private.t11_fuel_vouchers SET accepted_by=actor,accepted_at=clock_timestamp(),
   acceptance_reason=note,acceptance_operation=p_operation WHERE id=fuel.id RETURNING * INTO fuel;
 END IF;
 RETURN erp_private.t02_save_receipt('t11-fuel',p_operation,digest,jsonb_build_object('id',fuel.id,
  'verified',fuel.accepted_at IS NOT NULL,'stock_movement',NULL,'posted_cost',NULL));
END $$;

CREATE OR REPLACE FUNCTION erp_private.t11_procurement_receipt_data(r erp_private.t11_goods_receipts,p_uom bigint)
RETURNS jsonb LANGUAGE sql STABLE SET search_path='' AS $$
 SELECT jsonb_build_object(
  'id',($1).id,'purchase_id',($1).purchase_id,'label',($1).delivery_note,'delivered',($1).delivered,
  'accepted',($1).accepted,'rejected',($1).rejected,'quarantined',($1).quarantined,
  'received_at',($1).received_at,'lot',($1).lot,'serial',($1).serial,'uom',p_uom,
  'accepted_movement',($1).accepted_movement,'quarantine_movement',($1).quarantine_movement,
  'inspections',(SELECT coalesce(jsonb_agg(jsonb_build_object('id',d.id,'inspection_ref',d.inspection_ref,'outcome',d.outcome,
   'quantity',d.quantity,'movement',d.movement_id) ORDER BY d.id),'[]')
   FROM erp_private.t11_quarantine_decisions d WHERE d.receipt_id=($1).id),
  'returns',(SELECT coalesce(jsonb_agg(jsonb_build_object('id',s.id,'quantity',m.quantity,
   'movement',m.id,'reference',s.reference) ORDER BY s.id),'[]')
   FROM erp_private.t11_supplier_returns s JOIN erp_private.t11_movements m ON m.id=s.movement_id
   WHERE s.receipt_id=($1).id)
 );
$$;

-- Annotate only rows already visible through the scoped, bounded projection.
-- A historical equal count also has no movement, so movement_id alone is ambiguous.
CREATE OR REPLACE FUNCTION public.t11_supply_workspace(p_branch bigint,p_workspace text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
 WITH workspace AS MATERIALIZED (
   SELECT erp_private.t11_supply_workspace_projection(p_branch,p_workspace,true) AS data
 )
 SELECT CASE WHEN p_workspace='inventory' AND data?'reviews' THEN jsonb_set(data,'{reviews}',(
   SELECT coalesce(jsonb_agg(item.value||jsonb_build_object('posting_pending',
     r.decision_digest IS NOT NULL AND r.outcome='approved' AND r.posted_at IS NULL)
     ORDER BY item.ordinality),'[]'::jsonb)
   FROM jsonb_array_elements(data->'reviews') WITH ORDINALITY item
   JOIN erp_private.t11_reviews r ON r.id=(item.value->>'id')::bigint
 )) ELSE data END FROM workspace;
$$;

REVOKE ALL ON FUNCTION public.t11_stock_command(uuid,bigint,text,jsonb),
 public.t11_purchase_command(uuid,bigint,text,jsonb),public.t11_fuel_command(uuid,bigint,text,jsonb)
 FROM PUBLIC,anon,service_role;
GRANT EXECUTE ON FUNCTION public.t11_stock_command(uuid,bigint,text,jsonb),
 public.t11_purchase_command(uuid,bigint,text,jsonb),public.t11_fuel_command(uuid,bigint,text,jsonb)
 TO authenticated;
NOTIFY pgrst,'reload schema';
COMMIT;
