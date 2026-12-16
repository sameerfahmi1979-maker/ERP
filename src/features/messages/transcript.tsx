"use client";
import { useEffect, useRef, useState } from "react";
import { command, mutate, pages, ChatError, errorText } from "./client";
import { useLoad, useTask } from "./hooks";
import { Issue } from "./controls";
import { Report } from "./safety";
import { AttachmentItem } from "./media";
import { Composer } from "./composer";
import { Details } from "./details";
import { communicationSignal } from "./offline-session";
import {
  canChange,
  type Conversation,
  type Message,
  type Member,
  type Page,
  type Mode,
  type Profile,
} from "./model";
import { Vault, type History } from "./vault";

function MessageActions({
  m,
  c,
  mode,
  profile,
  vault,
  refresh,
  reply,
  members,
}: {
  m: Message;
  c: Conversation;
  mode: Mode;
  profile: Profile;
  vault: Vault;
  refresh: () => void;
  reply: () => void;
  members: Member[];
}) {
  const [open, setOpen] = useState(false),
    [action, setAction] = useState(""),
    [body, setBody] = useState(m.body ?? ""),
    [target, setTarget] = useState(""),
    [emoji, setEmoji] = useState("👍");
  const [mentionIds, setMentionIds] = useState<string[]>(m.mentions ?? []);
  const receivers = useLoad(action === "forward" ? m.id : "", (s) =>
    Promise.all(
      [false, true].map((archived) =>
        pages<Conversation>("chat.conversations", { mode: "participant", archived }, s),
      ),
    ).then(([active, archived]) => [...active, ...archived]),
  );
  const readers = useLoad(action === "readers" ? m.id : "", (s) =>
    pages<{ profileId: string; readAt: string }>("chat.readers", { messageId: m.id }, s),
  );
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!open) return;
    const remaining = Date.parse(m.sentAt) + 900000 - Date.now();
    if (remaining <= 0) return;
    const timer = setTimeout(() => setNow(Date.now()), remaining);
    return () => clearTimeout(timer);
  }, [open, m.sentAt]);
  const { run, busy, issue } = useTask(),
    rights = canChange(m, c, profile.profileId, now);
  const change = (op: string, args: Record<string, unknown>) =>
    void run(async () => {
      await mutate(op, { messageId: m.id, ...args });
      setAction("");
      setOpen(false);
      refresh();
    });
  const ownReaction = m.reactions.some((r) => r.emoji === emoji && r.profileId === profile.profileId);
  return (
    <article
      className={"chat-message" + (m.senderProfileId === profile.profileId ? " chat-own" : "")}
      id={"message-" + m.id}
      tabIndex={-1}
    >
      <header>
        <strong>{m.senderName || "System notice"}</strong>
        <time dateTime={m.sentAt}>{new Date(m.sentAt).toLocaleString()}</time>
      </header>
      {m.forwarded && <small>Forwarded</small>}
      {m.pinned && <small>Pinned</small>}
      {m.starred && <small>Starred</small>}
      {m.reply && (
        <blockquote>{m.reply.deleted ? "Message deleted" : m.reply.body || "Reply to attachment"}</blockquote>
      )}
      {m.deleted && mode === "review" && <strong>Deleted · retained for review</strong>}
      <p dir="auto" className="chat-body">
        {m.deleted && mode === "participant" ? "Message deleted" : m.body}
      </p>
      {(!m.deleted || mode === "review") && (
        <>
          {m.attachments.map((a) => (
            <AttachmentItem
              key={a.id}
              item={a}
              mode={mode}
              vault={vault}
              incoming={m.senderProfileId !== profile.profileId}
            />
          ))}
          {m.dmsRef && (
            <a href={"/api/mobile/dms/shared#" + encodeURIComponent(m.dmsRef.token)}>
              Open protected document in ALGT ERP System
            </a>
          )}
        </>
      )}
      {m.editedAt && <small>Edited</small>}
      {m.reactions.length > 0 && (
        <p>
          {Array.from(new Set(m.reactions.map((r) => r.emoji))).map((e) => (
            <small key={e}>
              {e} {m.reactions.filter((r) => r.emoji === e).length}{" "}
            </small>
          ))}
        </p>
      )}
      <button
        aria-expanded={open}
        onClick={() => {
          setNow(Date.now());
          setOpen(!open);
        }}
      >
        Message actions
      </button>
      {open && (
        <div className="chat-panel">
          <div className="chat-actions">
            <Report kind="chat_message" id={m.id} label="Report message" />
            {mode === "participant" && (
              <>
                {!m.deleted && (
                  <>
                    <button onClick={reply}>Reply</button>
                    <button onClick={() => setAction("reaction")}>React</button>
                    {m.kind!=="notice"&&<button onClick={() => setAction("forward")}>Forward</button>}
                    <button disabled={busy} onClick={() => change("chat.star", { enabled: !m.starred })}>
                      {m.starred ? "Remove star" : "Star"}
                    </button>
                    {c.canPin && (
                      <button disabled={busy} onClick={() => change("chat.pin", { enabled: !m.pinned })}>
                        {m.pinned ? "Unpin" : "Pin"}
                      </button>
                    )}
                  </>
                )}
                {rights.edit && (
                  <button
                    onClick={() => {
                      setAction("edit");
                      setBody(m.body ?? "");
                      setMentionIds(m.mentions ?? []);
                    }}
                  >
                    Edit
                  </button>
                )}
                {rights.remove && <button onClick={() => setAction("delete")}>Delete</button>}
                {m.senderProfileId === profile.profileId && (
                  <button onClick={() => setAction("readers")}>Read receipts</button>
                )}
              </>
            )}
          </div>
          {action === "edit" && (
            <>
              <label>
                Edited message
                <textarea
                  dir="auto"
                  maxLength={32000}
                  value={body}
                  onChange={(e) => setBody(e.target.value)}
                />
              </label>
              <label>
                Mentions
                <select
                  multiple
                  value={mentionIds}
                  onChange={(e) => setMentionIds(Array.from(e.target.selectedOptions, (o) => o.value))}
                >
                  {members.map((p) => (
                    <option key={p.profileId} value={p.profileId}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </label>
              <button
                disabled={busy || !body.trim()}
                onClick={() =>
                  change("chat.edit", { body, expectedRevision: m.revision, mentionProfileIds: mentionIds })
                }
              >
                Save edit
              </button>
            </>
          )}
          {action === "delete" && (
            <>
              <p>Participants will see “Message deleted”. Authorized history reviewers retain access.</p>
              <button disabled={busy} onClick={() => change("chat.delete", { expectedRevision: m.revision })}>
                Confirm delete
              </button>
            </>
          )}
          {action === "reaction" && (
            <>
              <label>
                Emoji
                <input value={emoji} maxLength={32} onChange={(e) => setEmoji(e.target.value)} />
              </label>
              <button
                disabled={busy || !emoji.trim()}
                onClick={() => change("chat.reaction", { emoji, enabled: !ownReaction })}
              >
                {ownReaction ? "Remove reaction" : "Add reaction"}
              </button>
            </>
          )}
          {action === "forward" && (
            <>
              <Issue text={receivers.issue} />
              <label>
                Destination
                <select value={target} onChange={(e) => setTarget(e.target.value)}>
                  <option value="">Choose a conversation</option>
                  {receivers.data?.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.title}
                    </option>
                  ))}
                </select>
              </label>
              <button
                disabled={busy || !target}
                onClick={() =>
                  void run(async () => {
                    await mutate("chat.forward", {
                      sourceMessageId: m.id,
                      destinationConversationId: target,
                      expectedRevision: m.revision,
                    });
                    setOpen(false);
                    refresh();
                  })
                }
              >
                Forward message
              </button>
            </>
          )}
          {action === "readers" && (
            <>
              <Issue text={readers.issue} />
              {readers.data?.length === 0 && <p>No read receipts yet.</p>}
              <ul>
                {readers.data?.map((r) => (
                  <li key={r.profileId}>
                    {members.find((p) => p.profileId === r.profileId)?.name ?? "ERP user " + r.profileId} ·{" "}
                    {new Date(r.readAt).toLocaleString()}
                  </li>
                ))}
              </ul>
            </>
          )}
          <Issue text={issue} />
        </div>
      )}
    </article>
  );
}
interface View extends History {
  members: Member[];
  offline: boolean;
}
const PILOT_HISTORY_SCAN_PAGES = 3;
const PILOT_PROBE_DELAY_MS = [4_000, 12_000] as const;
const PILOT_PROBE_PAGE_SIZE = 12;

type PilotObservation = {
  key: string;
  baseline: View;
  page?: Page<Message>;
  issue?: string;
  denied?: boolean;
};
type PilotResponse = {
  version: 1;
  conversationId: string;
  changeSeq: string;
  changed: boolean;
  messages?: Page<Message>;
};

function isChangeSequence(value: unknown): value is string {
  return typeof value === "string" && /^(?:0|[1-9]\d{0,18})$/.test(value);
}

function usePilotTranscript(
  key: string,
  eligible: boolean,
  baseline: View | undefined,
  validUntil: number | undefined,
  vault: Vault,
) {
  const consumed = useRef("");
  const [observation, setObservation] = useState<PilotObservation>();
  useEffect(() => {
    if (!key || !baseline || consumed.current === key) return;
    consumed.current = key;
    const activeBaseline = baseline;
    const { conversation } = activeBaseline;
    if (!eligible || activeBaseline.offline || validUntil === undefined ||
        !isChangeSequence(conversation.changeSeq) || document.hidden || !document.hasFocus() || !navigator.onLine) return;

    const controller = new AbortController();
    const signal = communicationSignal(controller.signal);
    const startedAt = Date.now();
    const isCurrent = () =>
      !signal.aborted && !document.hidden && document.hasFocus() && navigator.onLine && Date.now() < validUntil;
    let since = conversation.changeSeq;
    let timer: number | undefined;
    function stop() {
      controller.abort();
      window.clearTimeout(timer);
    }
    function hide() {
      if (document.hidden) stop();
    }
    function schedule(index: number) {
      const offset = PILOT_PROBE_DELAY_MS[index];
      if (offset === undefined) return;
      const delay = startedAt + offset - Date.now();
      if (delay > 0 && isCurrent()) timer = window.setTimeout(() => void probe(index), delay);
    }
    async function probe(index: number) {
      if (!isCurrent()) return;
      const cache = "cache/" + conversation.id + "/";
      try {
        const response = await command<PilotResponse>("chat.refresh", {
          version: 1, conversationId: conversation.id, afterChangeSeq: since,
        }, signal);
        if (!isCurrent()) return;
        if (response?.version !== 1 || response.conversationId !== conversation.id ||
            !isChangeSequence(response.changeSeq) ||
            (response.changed === false
              ? response.changeSeq !== since || response.messages !== undefined
              : response.changed !== true || BigInt(response.changeSeq) <= BigInt(since))) {
          throw Error("The ERP could not confirm this refresh.");
        }
        if (response.changed) {
          const page = response.messages;
          if (!page || !Array.isArray(page.items) || page.items.length > PILOT_PROBE_PAGE_SIZE ||
              (page.nextCursor !== null && !isChangeSequence(page.nextCursor))) {
            throw Error("The ERP could not confirm this refresh.");
          }
          // A latest-page probe cannot reauthorize previously cached older messages or files.
          await vault.clear(cache);
          if (!isCurrent()) return;
          since = response.changeSeq;
          setObservation({ key, baseline: activeBaseline, page });
        }
        schedule(index + 1);
      } catch (e) {
        if (!isCurrent()) return;
        const denied = e instanceof ChatError && [401, 403, 404, 409].includes(e.status);
        setObservation((previous) => ({
          key, baseline: activeBaseline, issue: errorText(e), denied,
          page: !denied && previous?.key === key && previous.baseline === activeBaseline ? previous.page : undefined,
        }));
        stop();
        if (denied) await vault.clear(cache).catch(() => {});
      }
    }
    schedule(0);
    document.addEventListener("visibilitychange", hide);
    window.addEventListener("blur", stop);
    window.addEventListener("offline", stop);
    window.addEventListener("pagehide", stop);
    window.addEventListener("algt-chat-reseal", stop);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", hide);
      window.removeEventListener("blur", stop);
      window.removeEventListener("offline", stop);
      window.removeEventListener("pagehide", stop);
      window.removeEventListener("algt-chat-reseal", stop);
    };
  }, [key, eligible, baseline, validUntil, vault]);
  return observation?.key === key && observation.baseline === baseline ? observation : undefined;
}

type ActivityItem = { profileId: string; online: boolean; typing: boolean };

function ConversationActivity({
  id,
  members,
  viewer,
  manualRefresh,
}: {
  id: string;
  members: Member[];
  viewer: string;
  manualRefresh: boolean;
}) {
  async function check(signal: AbortSignal) {
    await mutate(
      "chat.pulse",
      { conversationId: id, typing: false, pulseAt: new Date().toISOString() },
      crypto.randomUUID(),
      signal,
    );
    return command<{ items: ActivityItem[] }>("chat.activity", { conversationId: id }, signal);
  }
  const activity = useLoad(manualRefresh ? "" : id, check, 5000);
  const [sample, setSample] = useState<ActivityItem[]>();
  const [typing, setTyping] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const task = useTask();
  useEffect(() => () => pending.current?.abort(), []);
  useEffect(() => {
    if (!sample) return;
    const typingExpiry = window.setTimeout(() => setTyping(false), 6000);
    const onlineExpiry = window.setTimeout(() => setSample(undefined), 45000);
    return () => {
      window.clearTimeout(typingExpiry);
      window.clearTimeout(onlineExpiry);
    };
  }, [sample]);
  const shown = manualRefresh ? sample : activity.data?.items;
  return (
    <>
      {manualRefresh && (
        <button
          disabled={task.busy}
          onClick={() =>
            void task.run(async () => {
              setSample(undefined);
              const controller = new AbortController();
              pending.current = controller;
              const result = await check(controller.signal);
              controller.signal.throwIfAborted();
              setTyping(true);
              setSample(result.items);
            })
          }
        >
          Check activity
        </button>
      )}
      <Issue text={task.issue} />
      <small>
        {shown
          ?.filter((item) => item.profileId !== viewer)
          .map((item) => {
            const name = members.find((member) => member.profileId === item.profileId)?.name ?? "Member";
            if (manualRefresh) return name + (typing && item.typing ? " was typing" : " was online");
            return name + (item.typing ? " is typing…" : " is online");
          })
          .join(" · ")}
      </small>
    </>
  );
}

export function Transcript({
  id,
  mode,
  profile,
  vault,
  accepted,
  termsVersion,
  back,
  notify,
  jump,
}: {
  id: string;
  mode: Mode;
  profile: Profile;
  vault: Vault;
  accepted: boolean;
  termsVersion?: string;
  back: () => void;
  notify: () => void;
  jump?: string;
}) {
  const [details, setDetails] = useState(false),
    [reply, setReply] = useState<Message>(),
    [depth, setDepth] = useState(1),
    [historyCursor, setHistoryCursor] = useState<string>(),
    [pinned, setPinned] = useState(false),
    [pilotRefresh, setPilotRefresh] = useState(0);
  const manualRefresh = profile.chat.refreshMode === "manual";
  const activityConfigured = profile.chat.activityConfigured ?? !manualRefresh;
  const automaticPilot = manualRefresh && profile.chat.pilotRefreshConfigured === true;
  const probeKey = automaticPilot ? JSON.stringify([vault.account, vault.session, id, pilotRefresh]) : "";
  const after = manualRefresh ? historyCursor : undefined;
  const findJump = !after && jump;
  const log = useLoad<View>(
    JSON.stringify([id, mode, depth, findJump, pinned, after, probeKey]),
    async (signal) => {
      const cacheKey = "cache/" + id + "/history";
      if (!navigator.onLine && mode === "participant") {
        const cached = await vault.get<History>(cacheKey);
        if (cached?.session !== vault.session) throw Error("No authorized offline history for this session.");
        return { ...cached, members: [], offline: true };
      }
      try {
        const args = { conversationId: id, mode };
        const [conversation, members, first] = await Promise.all([
          command<Conversation>("chat.conversation", args, signal),
          pages<Member>("chat.members", args, signal),
          command<Page<Message>>("chat.messages", { ...args, ...(after && { cursor: after }) }, signal),
        ]);
        let cursor = first.nextCursor;
        const messages = first.items.slice();
        const seen = new Set<string>();
        for (
          let n = 1;
          cursor && (!manualRefresh || n < PILOT_HISTORY_SCAN_PAGES) &&
            (n < depth || pinned || (findJump && !messages.some((m) => m.id === findJump)));
          n++
        ) {
          if (seen.has(cursor)) throw Error("History pagination did not advance.");
          seen.add(cursor);
          const page = await command<Page<Message>>("chat.messages", { ...args, cursor }, signal);
          messages.push(...page.items);
          cursor = page.nextCursor;
        }
        const history = {
          session: vault.session,
          conversation,
          messages: messages.reverse(),
          nextCursor: cursor,
        };
        if (mode === "participant" && !after) {
          signal.throwIfAborted();
          // Reconciled tombstones cannot retain an accessible cached media file.
          const prior = await vault.get<History>(cacheKey);
          for (const m of messages.filter((m) => m.deleted)) {
            for (const file of prior?.messages.find((p) => p.id === m.id)?.attachments ?? [])
              await vault.clear("cache/" + id + "/media/" + vault.session + "/" + file.id);
          }
          await vault.put(cacheKey, history);
        }
        return { ...history, members, offline: false };
      } catch (e) {
        if (e instanceof ChatError && [401, 403, 404].includes(e.status))
          await vault.clear("cache/" + id + "/");
        throw e;
      }
    },
    manualRefresh ? 0 : 12000,
    manualRefresh ? "pilotProtected" : "window",
  );
  const probe = usePilotTranscript(
    probeKey, mode === "participant" && accepted && !after && !findJump && !pinned && !details && depth === 1,
    log.data, log.validUntil, vault,
  );
  const latest = probe?.denied ? undefined : log.data?.messages.at(-1)?.seq;
  const unread = !manualRefresh || (!after && Boolean(log.data?.conversation.unreadCount));
  const [readIssue, setReadIssue] = useState("");
  useEffect(() => {
    if (!latest || !unread || mode !== "participant" || log.data?.offline) return;
    const control = new AbortController();
    let reading = false;
    let readThrough = false;
    const read = () => {
      if (document.hidden || !document.hasFocus()) return;
      if (manualRefresh && (reading || readThrough)) return;
      reading = true;
      void mutate("chat.read", { conversationId: id, upToSeq: latest }, crypto.randomUUID(), control.signal)
        .then(() => {
          if (!control.signal.aborted) {
            readThrough = true;
            setReadIssue("");
            notify();
          }
        })
        .catch((e) => {
          if (!control.signal.aborted) setReadIssue(e.message);
        })
        .finally(() => {
          reading = false;
        });
    };
    read();
    window.addEventListener("focus", read);
    document.addEventListener("visibilitychange", read);
    return () => {
      control.abort();
      window.removeEventListener("focus", read);
      document.removeEventListener("visibilitychange", read);
    };
  }, [id, latest, mode, log.data?.offline, notify, manualRefresh, unread]);
  const found = Boolean(jump && log.data?.messages.some((m) => m.id === jump));
  useEffect(() => {
    if (found && jump) document.getElementById("message-" + jump)?.focus();
  }, [jump, found]);
  const data = probe?.denied ? undefined : log.data;
  const visibleMessages = probe?.page ? probe.page.items.slice().reverse() : (data?.messages ?? []);
  const visibleCursor = probe?.page ? probe.page.nextCursor : data?.nextCursor;
  const refresh = () => {
    log.refresh();
    notify();
  };
  const refreshExplicitly = () => {
    if (automaticPilot) setPilotRefresh((previous) => previous + 1);
    else log.refresh();
  };
  return (
    <section className="chat-thread">
      <div className="chat-actions">
        <button onClick={back}>Back to inbox</button>
        <button onClick={manualRefresh ? refreshExplicitly : refresh}>Refresh conversation</button>
      </div>
      <Issue text={log.issue || probe?.issue || readIssue} />
      {log.expired && <p role="status">Refresh to continue viewing this conversation.</p>}
      {!data && !log.issue && !probe?.issue && !log.expired && <p role="status">Loading conversation…</p>}
      {data && (
        <>
          <header className="chat-head">
            <div>
              <h2>{data.conversation.title}</h2>
              <small>
                {mode === "review"
                  ? "Authorized history review"
                  : data.offline
                    ? "Offline · cached history"
                    : data.conversation.kind === "group"
                      ? "Group conversation"
                      : "Private conversation"}
              </small>
              {activityConfigured && mode === "participant" && !data.offline && (
                <ConversationActivity
                  key={String(manualRefresh)}
                  id={id}
                  members={data.members}
                  viewer={profile.profileId}
                  manualRefresh={manualRefresh}
                />
              )}
            </div>
            <button onClick={() => setDetails(!details)}>
              {details ? "Show messages" : "Conversation details"}
            </button>
          </header>
          {details ? (
            <Details
              c={data.conversation}
              mode={mode}
              members={data.members}
              profile={profile}
              vault={vault}
              refresh={refresh}
              leave={back}
            />
          ) : (
            <>
              {findJump && !found && (
                <p role="status">
                  {manualRefresh && data.nextCursor
                    ? "The selected message is outside the history loaded for this pilot view."
                    : "The selected message is unavailable."}
                </p>
              )}
              <button onClick={() => setPinned(!pinned)}>
                {pinned ? "Show all messages" : "Show pinned messages"}
              </button>
              {after && !data.offline && (
                <button onClick={() => setHistoryCursor(undefined)}>Latest messages</button>
              )}
              {visibleCursor && !data.offline && (
                <button onClick={() => manualRefresh ? setHistoryCursor(visibleCursor) : setDepth((n) => n + 1)}>
                  Load earlier messages
                </button>
              )}
              <div className="chat-transcript" aria-label="Message history">
                {visibleMessages
                  .filter((m) => !pinned || m.pinned)
                  .map((m) => (
                    <MessageActions
                      key={m.id}
                      m={m}
                      c={data.conversation}
                      members={data.members}
                      profile={profile}
                      mode={mode}
                      vault={vault}
                      refresh={refresh}
                      reply={() => setReply(m)}
                    />
                  ))}
                {visibleMessages.filter((m) => !pinned || m.pinned).length === 0 && (
                  <p>{pinned ? "No pinned messages." : "No messages yet."}</p>
                )}
              </div>
              {mode === "participant" && (
                <Composer
                  id={id}
                  members={data.members}
                  vault={vault}
                  reply={reply}
                  resetReply={() => setReply(undefined)}
                  accepted={accepted}
                  termsVersion={termsVersion}
                  manualRefresh={manualRefresh}
                  activityConfigured={activityConfigured}
                  refresh={automaticPilot ? () => { refreshExplicitly(); notify(); } : refresh}
                />
              )}
            </>
          )}
        </>
      )}
    </section>
  );
}
