'use client';
import {useEffect, useRef, useState} from 'react';
import {Button} from '@/components/ui/button';
import {useReadCacheOwner} from '@/components/layout/read-cache-boundary';
import {noticeOperation} from '@/lib/dms/review-queue/br1-exception-notices';
import type {NoticeOperation, NoticeOwner, NoticeSnapshot} from '@/lib/dms/review-queue/br1-exception-notices';
import {readBr1ExceptionNotices, saveBr1ExceptionNotices} from '@/server/actions/dms/br1-exception-notices';

export function Br1ExceptionNotices({owner}: {owner: NoticeOwner}) {
  const active = useReadCacheOwner();
  if (!active?.admits(owner)) return null;
  return <NoticeSettings key={JSON.stringify([owner, active.generation])} owner={owner} live={active.isLive}/>;
}

function NoticeSettings({owner, live}: {owner: NoticeOwner; live: () => boolean}) {
  const [current, setCurrent] = useState<NoticeSnapshot | null>(null);
  const [pending, setPending] = useState<NoticeOperation | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const flight = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const key = `dms:br1:exception-notices:${owner.authUserId}:${owner.scopeVersion}`;

  function retain(operation: NoticeOperation | null) {
    setPending(operation);
    try {
      if (operation) sessionStorage.setItem(key, JSON.stringify(operation));
      else sessionStorage.removeItem(key);
    } catch { /* The request remains available in this mounted form. */ }
  }

  async function perform(operation: NoticeOperation | null) {
    if (flight.current || !live()) return;
    flight.current = true;
    setBusy(true);
    setMessage('');
    if (operation) retain(operation);
    else {
      try {
        const saved = noticeOperation.safeParse(JSON.parse(sessionStorage.getItem(key) ?? 'null'));
        if (saved.success) setPending(saved.data);
      } catch { /* A fresh authorized read still works without session storage. */ }
    }
    try {
      const result = operation ? await saveBr1ExceptionNotices(owner, operation) : await readBr1ExceptionNotices(owner);
      if (!mounted.current || !live()) return;
      if (result.success) {
        setCurrent(result.data);
        if (operation && result.data.receipt) {
          retain(null);
          setMessage(`Confirmed revision ${result.data.receipt.revision}. Operation ${result.data.receipt.operationId}.`);
        }
      } else {
        setCurrent(null);
        setMessage(result.message);
        if (operation && (result.kind === 'conflict' || result.kind === 'invalid')) retain(null);
      }
    } catch {
      if (mounted.current && live()) {
        setCurrent(null);
        setMessage(operation ? 'The change is unconfirmed. Recover the original operation.' : 'The current setting could not be loaded.');
      }
    } finally {
      flight.current = false;
      if (mounted.current && live()) setBusy(false);
    }
  }

  return <section id="br1-exception-notices" aria-label="Review exception notifications" className="space-y-2 rounded-md border p-4">
    <h2 className="font-medium">Review exception notifications</h2>
    <p className="text-sm text-muted-foreground">In-app notices for new qualifying Review and Lifecycle exceptions in the configured branch. Officers keep their current task assignments.</p>
    {current && <p className="text-sm">{current.recipient} · Revision {current.revision} · {
      current.state === 'enabled' ? 'Enabled' : current.state === 'other' ? 'Another recipient is enrolled' : 'Off'
    }</p>}
    {current?.state === 'off' && !current.canEnable && <p className="text-sm">The configured recipient or Review feature is unavailable for this branch.</p>}
    {message && <p role="status" className="text-sm">{message}</p>}
    <div className="flex flex-wrap gap-2">
      <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void perform(null)}>Read current setting</Button>
      {pending ? <Button type="button" size="sm" disabled={busy} onClick={() => void perform(pending)}>Recover original operation</Button>
        : current && (current.canEnable || current.canDisable) && <Button type="button" size="sm" disabled={busy}
          onClick={() => void perform({enabled: current.canEnable, expectedRevision: current.revision, operationId: crypto.randomUUID()})}>
          {current.canEnable ? 'Enable in-app notices' : 'Disable in-app notices'}
        </Button>}
    </div>
  </section>;
}
