"use client";

import { useState } from "react";
import { command, mutate } from "./client";
import { People, Issue } from "./controls";
import { useLoad, useTask } from "./hooks";
import type { Args, Page, Profile, WorkIdentity } from "./model";

type Channel = {
  id: string;
  name: string;
  description: string;
  revision?: string;
  kind?: "direct" | "group";
  archived?: boolean;
  membership?: "optional" | "required" | null;
  canManage?: boolean;
  canAppoint?: boolean;
  canReplaceOwner?: boolean;
};
type Member = { profileId: string; name: string; role: "owner" | "admin" | "member" };
type Roster = {
  revision: string;
  items: Member[];
  requests?: { profileId: string; invited: boolean }[];
  reviewToken?: string;
};
type Change = { label: string; action: string; fields: Args };

function ChannelForm({ channel, busy, save }: {
  channel?: Channel;
  busy: boolean;
  save: (args: Args) => void;
}) {
  return (
    <form className="chat-settings" onSubmit={event => {
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      const name = String(data.get("name")).trim();
      if (!name) return;
      const visibility = data.get("visibility");
      save({
        name, description: String(data.get("description")).trim(),
        // An existing channel card deliberately omits its discovery flag.
        ...(visibility !== "keep" && { discoverable: visibility === "listed" }),
        ...(!channel && { required: data.get("required") === "on" }),
      });
    }}>
      <label>Channel name<input name="name" required maxLength={128} defaultValue={channel?.name} /></label>
      <label>Description<textarea name="description" maxLength={512} defaultValue={channel?.description} /></label>
      <label>Visibility
        <select name="visibility" defaultValue={channel ? "keep" : "hidden"}>
          {channel && <option value="keep">Keep current visibility</option>}
          <option value="hidden">Invitation only</option>
          <option value="listed">Employees can request access</option>
        </select>
      </label>
      {!channel && <label><input name="required" type="checkbox" /> Required for assigned members</label>}
      <button disabled={busy} type="submit">{channel ? "Save channel settings" : "Create radio channel"}</button>
    </form>
  );
}

function CreatorAccess() {
  const [target, select] = useState<WorkIdentity>();
  const task = useTask();
  const authority = useLoad(target?.profileId ?? "", signal =>
    command<{profileId:string; enabled:boolean; revision:string}>("ptt.creatorStatus", { profileId:target!.profileId }, signal));
  const current = authority.data;
  return <section className="chat-settings">
    <h3>Who can create radio channels</h3>
    <Issue text={task.issue || authority.issue} />
    {target ? <>
      <strong>{target.name}</strong>
      {current && current.profileId === target.profileId && <button disabled={task.busy} onClick={() =>
        void task.run(async () => {
          await command("ptt.creatorGrant", {profileId:current.profileId, enabled:!current.enabled, expectedRevision:current.revision});
          authority.refresh();
        })
      }>{current.enabled ? "Revoke channel creation" : "Allow channel creation"}</button>}
      <button disabled={task.busy} onClick={() => select(undefined)}>Choose someone else</button>
    </> : <People onPick={select} />}
  </section>;
}

function ChannelPanel({ channel, refresh }: {channel:Channel; refresh:()=>void}) {
  const [review, setReview] = useState(false);
  const [pending, setPending] = useState<Change>();
  const [picker, setPicker] = useState<"invite" | "add">();
  const task = useTask();
  const roster = useLoad(channel.id + "/" + review, signal =>
    command<Roster>(review ? "ptt.reopenReview" : "ptt.members", {channelId:channel.id}, signal));
  const current = roster.data;
  const change = (action: string, label: string, fields: Args = {}) => setPending({ action, label, fields });
  const apply = (action: string, fields: Args) => {
    if (!current || current.revision !== channel.revision) return;
    void task.run(async () => {
      await command("ptt.manage", {channelId:channel.id, expectedRevision:current.revision, action, ...fields});
      refresh();
    });
  };
  return <section className="chat-settings">
    <h3>{channel.name}{channel.archived && " · Archived"}</h3>
    <Issue text={task.issue || roster.issue} />
    {!current && !roster.issue && <p role="status">Checking membership…</p>}
    {current && current.revision !== channel.revision && <p role="alert">This channel changed. Refresh before making changes.</p>}
    {(task.issue || roster.issue || (current && current.revision !== channel.revision)) &&
      <button onClick={refresh}>Refresh channel list</button>}
    {current && current.revision === channel.revision && <>
      {pending ? <div className="chat-actions">
        <strong>{pending.label}?</strong>
        <button disabled={task.busy} onClick={() => apply(pending.action, pending.fields)}>Confirm</button>
        <button disabled={task.busy} onClick={() => setPending(undefined)}>Cancel</button>
      </div> : <>
        {channel.canManage && !channel.archived && <details>
          <summary>Channel settings</summary>
          <ChannelForm channel={channel} busy={task.busy} save={fields => apply("settings",fields)} />
        </details>}
        <h3>{review ? "Review everyone before reopening" : "Members"}</h3>
        <ul className="chat-list">
          {current.items.map(member => {
            const fields = {profileId:member.profileId};
            return <li key={member.profileId}>
              <div><strong>{member.name}</strong><small>{member.role}</small></div>
              {!review && <div className="chat-actions">
                {channel.canAppoint && member.role !== "owner" && (!channel.archived || member.role === "admin") &&
                  <button disabled={task.busy} onClick={() => member.role === "admin"
                    ? change("demote","Remove channel admin role from " + member.name,fields)
                    : change("promote","Appoint " + member.name + " as channel admin",fields)}>
                    {member.role === "admin" ? "Remove admin role" : "Appoint admin"}
                  </button>}
                {channel.canReplaceOwner && <button disabled={task.busy} onClick={() =>
                  change("replaceOwner","Make " + member.name + " the owner",fields)}>Make owner</button>}
                {channel.canManage && member.role !== "owner" && (member.role !== "admin" || channel.canAppoint) &&
                  <button disabled={task.busy} onClick={() => change("remove","Remove " + member.name,fields)}>Remove</button>}
              </div>}
            </li>;
          })}
        </ul>
        {channel.canManage && (review ? <div className="chat-actions">
          {current.reviewToken && <button disabled={task.busy} onClick={() =>
            apply("reopen",{reviewToken:current.reviewToken})}>Reopen with reviewed members</button>}
          <button disabled={task.busy} onClick={() => setReview(false)}>Cancel review</button>
        </div> : <>
          {!!current.requests?.length && <h3>Access requests and invitations</h3>}
          {current.requests?.map(person => <div className="chat-actions" key={person.profileId}>
            <span>ERP profile {person.profileId}</span>
            {!person.invited && !channel.archived && <button disabled={task.busy} onClick={() =>
              apply("approve",{profileId:person.profileId})}>Approve</button>}
            <button disabled={task.busy} onClick={() => apply("reject",{profileId:person.profileId})}>
              {person.invited ? "Withdraw invitation" : "Reject"}
            </button>
          </div>)}
          <div className="chat-actions">
            {!channel.archived && <>
              <button disabled={task.busy} onClick={() => setPicker("add")}>Add member</button>
              <button disabled={task.busy} onClick={() => setPicker("invite")}>Invite</button>
            </>}
            <button disabled={task.busy} onClick={() => change("setRequired","Make this channel required for assigned members",{required:true})}>Make required</button>
            <button disabled={task.busy} onClick={() => change("setRequired","Make this channel optional",{required:false})}>Make optional</button>
            {channel.archived ? <button disabled={task.busy} onClick={() => setReview(true)}>Review before reopening</button>
              : <button disabled={task.busy} onClick={() => change("archive","Archive this channel and stop new transmissions")}>Archive</button>}
          </div>
          {picker && <People key={picker} exclude={current.items.map(m=>m.profileId)} label={picker === "add" ? "Add" : "Invite"}
            onPick={person => change(picker,(picker === "add" ? "Add " : "Invite ") + person.name,{profileId:person.profileId})} />}
        </>)}
      </>}
    </>}
  </section>;
}

function Channels({ profile }: {profile:Profile}) {
  const [cursor, setCursor] = useState("");
  const [selected, select] = useState<string>();
  const [creating, create] = useState(false);
  const [creator, toggleCreator] = useState(false);
  const [notice, setNotice] = useState("");
  const task = useTask();
  const mode = profile.isGlobalSystemAdmin ? "review" : "participant";
  const result = useLoad(mode + "/" + cursor, signal => command<Page<Channel>>("ptt.channels",
    {mode,limit:60,...(cursor && {cursor})}, signal));
  const channels = result.data?.items.filter(c => c.kind !== "direct");
  const reload = (message = "") => {
    setNotice(message);
    select(undefined);
    setCursor("");
    result.refresh();
  };
  return <section className="chat-settings">
    <div className="chat-actions">
      <button disabled={task.busy} onClick={() => reload()}>Refresh channels</button>
      {profile.canCreatePttChannel && <button disabled={task.busy} onClick={() => create(!creating)}>
        {creating ? "Close new channel" : "New channel"}</button>}
      {profile.isGlobalSystemAdmin && <button onClick={() => toggleCreator(!creator)}>
        {creator ? "Close creator access" : "Creator access"}</button>}
    </div>
    <Issue text={task.issue || result.issue} />
    {notice && <p role="status">{notice}</p>}
    {creator && profile.isGlobalSystemAdmin && <CreatorAccess />}
    {creating && profile.canCreatePttChannel && <ChannelForm busy={task.busy} save={fields => void task.run(async () => {
      const created = await mutate<Channel>("ptt.channelCreate",fields);
      create(false);
      reload("Created " + created.name);
    })} />}
    {!channels && !result.issue && <p role="status">Loading radio channels…</p>}
    {channels?.length === 0 && <p>No group channels on this page.</p>}
    {channels?.map(channel => <div key={channel.id}>
      <div className="chat-actions">
        <strong>{channel.name}</strong>
        {channel.description && <span>{channel.description}</span>}
        {channel.archived && <span>Archived</span>}
        {channel.canManage || channel.canAppoint
          ? <button onClick={() => select(selected === channel.id ? undefined : channel.id)}>
            {selected === channel.id ? "Close" : "Manage"}</button>
          : !channel.kind ? <button disabled={task.busy} onClick={() => void task.run(async () => {
            await command("ptt.request",{channelId:channel.id});
            reload("Access requested for " + channel.name);
          })}>Request access</button> : <small>{channel.membership}</small>}
      </div>
      {selected === channel.id && (channel.canManage || channel.canAppoint) &&
        <ChannelPanel key={channel.revision} channel={channel} refresh={() => reload("Channel list refreshed.")} />}
    </div>)}
    <div className="chat-actions">
      {cursor && <button onClick={() => reload()}>First page</button>}
      {result.data?.nextCursor && <button onClick={() => { select(undefined); setCursor(result.data!.nextCursor!); }}>More channels</button>}
    </div>
  </section>;
}

export function RadioAdministration({ profile }: {profile:Profile}) {
  const [open, setOpen] = useState(false);
  return <section className="chat-settings">
    <h2>Radio channels</h2>
    <button aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "Close channels" : "View channels"}</button>
    {open && <Channels profile={profile} />}
  </section>;
}
