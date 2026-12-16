package net.algt.mobiledms;

import static net.algt.mobiledms.ErpApi.object;
import android.Manifest;
import android.app.NotificationManager;
import android.content.*;
import android.content.pm.PackageManager;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.GradientDrawable;
import android.media.AudioDeviceInfo;
import android.net.Uri;
import android.os.*;
import android.provider.Settings;
import android.view.*;
import android.widget.*;
import java.util.*;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import org.json.*;

/** Foreground navigation owns account/view tickets; enabled audio sessions belong to PttService. */
final class PttWorkspace {
    static final int AUDIO = 13101, OVERLAY = 13102, BLUETOOTH = 13103;
    final LauncherActivity a;
    private final Handler main = new Handler(Looper.getMainLooper());
    private Screen panel, permissionPanel;
    private Runnable permissionDone;
    private boolean starting;
    PttWorkspace(LauncherActivity a) { this.a=a; }
    final class Screen {
        final ErpApi api=a.api;
        final BooleanSupplier view=a.communicationsViewTicket();
        boolean accepted, pending, permissionReturning;
        boolean current() { return this==panel && a.api==api && view.getAsBoolean(); }
    }
    private Screen page(MobileRoute.Id route,String title,Runnable back) {
        a.page(route,back,true); a.title(title);
        return panel=new Screen();
    }
    /** Re-read an interrupted screen after an app switch. Never retry a write or start audio automatically. */
    static void onReturn(LauncherActivity activity,Runnable refresh) {
        View owner=activity.content;
        BooleanSupplier session=activity.communicationsTicket(),view=activity.communicationsViewTicket();
        class Resume implements ViewTreeObserver.OnWindowFocusChangeListener,View.OnAttachStateChangeListener {
            public void onWindowFocusChanged(boolean focused) {
                if(focused && view.getAsBoolean() && !session.getAsBoolean()) {
                    onViewDetachedFromWindow(owner);
                    owner.post(()->{if(view.getAsBoolean())refresh.run();});
                }
            }
            public void onViewAttachedToWindow(View v) {}
            public void onViewDetachedFromWindow(View v) {
                ViewTreeObserver observer=v.getViewTreeObserver();
                if(observer.isAlive())observer.removeOnWindowFocusChangeListener(this);
                v.removeOnAttachStateChangeListener(this);
            }
        }
        Resume listener=new Resume();
        owner.addOnAttachStateChangeListener(listener);
        owner.getViewTreeObserver().addOnWindowFocusChangeListener(listener);
    }
    private void button(Screen s,String label,Runnable click) {
        a.action(label,() -> { if(s.current()) click.run(); },false);
    }
    private void confirm(Screen s,String title,String message,Runnable yes) {
        a.dialogBuilder().setTitle(title).setMessage(message).setPositiveButton("Continue",(d,w)->{
            if(s.current()) yes.run();
        }).setNegativeButton("Cancel",null).show();
    }
    private void ask(Screen s,String title,Consumer<String> result) {
        EditText field=new EditText(a); field.setSingleLine(true);
        a.dialogBuilder().setTitle(title).setView(field).setPositiveButton("Continue",(d,w)->{
            if(s.current()) result.accept(field.getText().toString().trim());
        }).setNegativeButton("Cancel",null).show();
    }
    private void call(Screen s,String op,JSONObject args,Consumer<JSONObject> yes,Runnable failed) {
        if(!s.current()) return;
        BooleanSupplier ticket=a.communicationsTicket();
        PttService.io.execute(()-> {
            try {
                Object raw=s.api.communicationsCall(object("op",op,"args",args),ticket);
                if(!(raw instanceof JSONObject)) throw new java.io.IOException("Invalid radio response.");
                main.post(()->{ if(s.current() && ticket.getAsBoolean()) yes.accept((JSONObject)raw); });
            } catch(Exception e) {
                main.post(()->{ if(s.current() && ticket.getAsBoolean()) failed.run(); });
            }
        });
    }
    private void unavailable(Screen s,Runnable retry) {
        a.message(PttService.online(a)?"Radio unavailable. Try again.":"You're offline. Reconnect to use Radio.",true);
        button(s,"Try again",retry);
    }
    private Drawable icon(String name,int size,int color) {
        Drawable image=V3Icons.view(a,name,size,color).getDrawable().mutate();
        image.setBounds(0,0,a.dp(size),a.dp(size));
        return image;
    }
    private Button action(Screen s,String image,String text,Runnable run) {
        Button item=a.button(text,()->{if(s.current() && !s.pending) run.run();},false);
        item.setGravity(Gravity.CENTER_VERTICAL|Gravity.START);
        item.setCompoundDrawablesRelative(icon(image,24,a.getColor(R.color.erp_primary)),null,
            icon("chevron",18,a.getColor(R.color.erp_text_secondary)),null);
        item.setCompoundDrawablePadding(a.dp(12));
        item.setPaddingRelative(a.dp(16),a.dp(14),a.dp(12),a.dp(14));
        a.add(a.content,item,8);
        return item;
    }
    static JSONObject copy(JSONObject base,Object... pairs) {
        JSONObject result=object(pairs);
        try {
            Iterator<String> keys=base.keys();
            while(keys.hasNext()) { String key=keys.next(); if(!result.has(key)) result.put(key,base.get(key)); }
        } catch(JSONException e) { throw new IllegalArgumentException(e); }
        return result;
    }

    /** Remember only the opaque id. The participant list must confirm every return to a channel. */
    private String recent(Screen s) {
        SharedPreferences pref=PttService.prefs(a);
        if(!pref.contains("lastOwner"))return PttRadioRules.remembered(s.api.user(),s.api.sessionEpoch(),
            pref.getString("account",""),pref.getLong("login",-1),pref.getString("selected",""));
        return PttRadioRules.remembered(s.api.user(),s.api.sessionEpoch(),pref.getString("lastOwner",""),
            pref.getLong("lastSession",-1),pref.getString("lastChannel",""));
    }
    private void remember(Screen s,String id) {
        if(!s.current())return;
        PttService.prefs(a).edit().putString("lastOwner",s.api.user()).putLong("lastSession",s.api.sessionEpoch())
            .putString("lastChannel",id).apply();
    }
    private void forget() {
        PttService.prefs(a).edit().remove("lastOwner").remove("lastSession").remove("lastChannel").apply();
    }
    private static boolean assigned(JSONObject row) {
        return row!=null && PttRadioRules.assigned(ErpApi.str(row,"id"),ErpApi.str(row,"membership"),
            ErpApi.str(row,"kind"),row.optBoolean("archived",true)) && !ErpApi.str(row,"name").trim().isEmpty();
    }

    void home(Runnable back) {
        Screen s=page(MobileRoute.Id.PTT_HOME,"Radio",back);
        onReturn(a,()->home(back));
        PttService live=PttService.forAccount(s.api);
        String previous=live==null?recent(s):live.state.selected;
        if(!PttService.online(a)) {
            a.subtitle("You're offline. Reconnect for live audio.");
            if(ChatRules.uuid(previous))action(s,"clock","Saved transmissions",()->new PttHistory(a).home(previous,()->home(back)));
            if(live!=null) stopButton(s,live,back);
            button(s,"Try again",()->home(back));
            return;
        }
        if(ChatRules.uuid(previous)) find(s,previous,back,true,"");
        else assignedChannels(back);
    }
    private void assignedChannels(Runnable back) {
        Screen s=page(MobileRoute.Id.PTT_CHANNEL,"Radio",back);
        onReturn(a,()->assignedChannels(back));
        PttService live=PttService.forAccount(s.api);
        if(live!=null) stopButton(s,live,back);
        action(s,"person","Private contacts",()->directory(()->assignedChannels(back),back,""));
        a.section("My channels");
        assignedPage(s,back,"",false);
    }
    private void assignedPage(Screen s,Runnable back,String cursor,boolean visible) {
        TextView progress=a.text("Checking channels…",15,a.getColor(R.color.erp_text_secondary),false);
        a.add(a.content,progress,8);
        JSONObject args=object("mode","participant","limit",60);
        call(s,"ptt.channels",cursor.isEmpty()?args:copy(args,"cursor",cursor),page->{
            progress.setVisibility(View.GONE);
            JSONArray items=page.optJSONArray("items");
            if(items==null){unavailable(s,()->assignedChannels(back));return;}
            boolean shown=visible;
            for(int i=0;i<items.length();i++){
                JSONObject card=items.optJSONObject(i);
                if(!assigned(card))continue;
                shown=true;
                action(s,"direct".equals(card.optString("kind"))?"person":"radio",card.optString("name"),
                    ()->channel(card,back,true));
            }
            String next=ErpApi.str(page,"nextCursor");
            if(!next.isEmpty() && !cursor.equals(next)) {
                final boolean present=shown;
                Button more=a.button("More channels",()->{},false);
                more.setOnClickListener(v->{if(s.current()){more.setVisibility(View.GONE); assignedPage(s,back,next,present);}});
                a.add(a.content,more,6);
            } else if(!shown) a.subtitle("No assigned channels. Choose a private contact to talk.");
        },()->{progress.setVisibility(View.GONE);unavailable(s,()->assignedChannels(back));});
    }
    private void directory(Runnable back,Runnable exit,String query) {
        Screen s=page(MobileRoute.Id.PTT_CHANNEL,"Private contacts",back);
        onReturn(a,()->directory(back,exit,query));
        action(s,"search",query.isEmpty()?"Search by name, company or branch":query,
            ()->ask(s,"Find a contact",q->directory(back,exit,q)));
        directoryPage(s,back,exit,object("query",query,"limit",40));
    }
    private void directoryPage(Screen s,Runnable back,Runnable exit,JSONObject args) {
        Runnable retry=()->directory(back,exit,args.optString("query"));
        call(s,"chat.directory",args,result->{
            JSONArray items=result.optJSONArray("items");
            if(items==null){unavailable(s,retry);return;}
            for(int i=0;i<items.length();i++) {
                JSONObject peer=items.optJSONObject(i);
                if(peer==null || !ChatRules.profile(ErpApi.str(peer,"profileId")))continue;
                String company=ErpApi.str(peer,"companyName");
                action(s,"person",peer.optString("name")+(company.isEmpty()?"":" · "+company),
                    ()->direct(s,peer.optString("profileId"),exit));
            }
            if(!result.isNull("nextCursor")) {
                JSONObject next=copy(args,"cursor",result.optString("nextCursor"));
                Button more=a.button("More contacts",()->{},false);
                more.setOnClickListener(v->{if(s.current()){more.setVisibility(View.GONE);directoryPage(s,back,exit,next);}});
                a.add(a.content,more,4);
            } else if(items.length()==0 && !args.has("cursor")) a.subtitle("No contacts found.");
        },()->unavailable(s,retry));
    }
    private void direct(Screen s,String peer,Runnable exit) {
        if(!s.current() || s.pending)return;
        s.pending=true;
        call(s,"policy.status",object(),policy->{
            if(!ChatWorkspace.acceptedCurrentTerms(policy)) {
                s.pending=false;
                // The callback is reached only after explicit acceptance of the current version.
                reviewTerms(policy,()->assignedChannels(exit),()->{
                    Screen resume=page(MobileRoute.Id.PTT_CHANNEL,"Private radio",()->assignedChannels(exit));
                    onReturn(a,()->assignedChannels(exit));
                    direct(resume,peer,exit);
                });
                return;
            }
            call(s,"ptt.direct",object("peerProfileId",peer),card->{
                s.pending=false;
                if(assigned(card) && "direct".equals(card.optString("kind")))channel(card,exit,true);
                else a.message("This contact is unavailable.",true);
            },()->{s.pending=false;a.message("Private radio is unavailable for this contact.",true);});
        },()->{s.pending=false;a.message("Could not check your access. Select the contact to retry.",true);});
    }
    void openChannel(String channelId,Runnable back) {
        Screen s=page(MobileRoute.Id.PTT_CHANNEL,"Radio",back);
        onReturn(a,()->openChannel(channelId,back));
        if(!ChatRules.uuid(channelId)){a.message("Channel unavailable.",true);return;}
        // Notifications never select a new Talk or SOS destination.
        find(s,channelId,back,false,"");
    }
    private void find(Screen s,String id,Runnable back,boolean resume,String cursor) {
        if(cursor.isEmpty())a.subtitle("Checking channel access…");
        JSONObject args=object("mode","participant","limit",100);
        call(s,"ptt.channels",cursor.isEmpty()?args:copy(args,"cursor",cursor),page->{
            JSONArray rows=page.optJSONArray("items");
            if(rows==null){unavailable(s,()->home(back));return;}
            for(int i=0;i<rows.length();i++){
                JSONObject row=rows.optJSONObject(i);
                if(assigned(row) && id.equals(row.optString("id"))) {channel(row,back,false);return;}
            }
            String next=ErpApi.str(page,"nextCursor");
            if(!next.isEmpty() && !next.equals(cursor)) {find(s,id,back,resume,next);return;}
            if(id.equals(recent(s)))forget();
            PttHistory.revoke(a,s.api,s.api.user(),id);
            if(resume)assignedChannels(back);
            else {a.message("This channel is no longer available.",true);button(s,"My channels",()->assignedChannels(back));}
        },()->{
            unavailable(s,()->openChannel(id,back));
            button(s,"My channels",()->assignedChannels(back));
            PttService live=PttService.forAccount(s.api);
            if(live!=null)stopButton(s,live,back);
        });
    }
    private void channel(JSONObject card,Runnable back,boolean chose) {
        String id=card.optString("id"), label=card.optString("name");
        Screen s=page(MobileRoute.Id.PTT_CHANNEL,label,back);
        Runnable here=()->openChannel(id,back);
        onReturn(a,()->{
            if(permissionPanel==s || starting || s.permissionReturning)return;
            here.run();
        });
        PttService live=PttService.forAccount(s.api);
        boolean group="group".equals(card.optString("kind"));
        boolean required="required".equals(card.optString("membership"));
        if(chose && live!=null && !id.equals(live.state.selected)) {
            if(live.state.hold!=null){a.message("Release Talk to change channel.",true);button(s,"Back to Radio",()->home(back));return;}
            live.select(id,label);
        }
        if(chose)remember(s,id);
        if(live!=null && !id.equals(live.state.selected)) {
            action(s,"radio","Use this channel",()->channel(card,back,true));
        } else if(live!=null) {
            controls(a.content,live,s::current,s,group,id,back);
            if(!required)connection(s,live,id,chose);
        } else {
            a.subtitle(group?"Channel · Radio off":"Private · Radio off");
            Button start=a.button("Start radio",()->{
                if(!s.current() || s.pending)return;
                s.pending=true;
                call(s,"communications.profile",object(),profile->{
                    s.pending=false;
                    String me=ErpApi.str(profile,"profileId");
                    JSONObject ptt=profile.optJSONObject("ptt");
                    if(!ChatRules.profile(me) || ptt==null || !ptt.optBoolean("eligible")
                        || "held".equals(ptt.optString("availability"))) {
                        a.message("Live radio is unavailable. Try again later.",true);return;
                    }
                    permissions(s,me,()->channel(card,back,true));
                },()->{s.pending=false;a.message("Could not start Radio. Try again.",true);});
            },true);
            start.setVisibility(View.GONE);a.add(a.content,start,14);
            terms(s,null,here,()->start.setVisibility(View.VISIBLE));
        }
        if(live!=null) terms(s,live,here,()->{});
        action(s,"clock","Replay transmissions",()->new PttHistory(a).home(id,group,here));
        action(s,"radio","Change channel",()->assignedChannels(back));
        if(live!=null) {
            action(s,"more","Audio and availability",()->audioOptions(s,live));
            stopButton(s,live,back);
        }
    }
    private void reviewTerms(JSONObject policy,Runnable back,Runnable accepted) {
        ChatWorkspace chat=a.communications.chat;
        if(chat==null){a.message("Communications terms unavailable. Try again.",true);return;}
        ChatWorkspace.Screen review=chat.page(MobileRoute.Id.PTT_CHANNEL,"Communications terms",back);
        chat.policyDetails(review,policy,accepted);
    }
    private void terms(Screen s,PttService live,Runnable here,Runnable accepted) {
        TextView checking=a.text("Checking radio access…",14,a.getColor(R.color.erp_text_secondary),false);
        a.add(a.content,checking,6);
        call(s,"policy.status",object(),policy->{
            checking.setVisibility(View.GONE);
            s.accepted=ChatWorkspace.acceptedCurrentTerms(policy);
            if(live!=null && live==PttService.forAccount(s.api))live.acceptance(s.accepted);
            if(s.accepted){accepted.run();return;}
            a.subtitle("Review the communications terms to talk.");
            button(s,"Review terms",()->reviewTerms(policy,here,here));
        },()->{
            if(live!=null && live==PttService.forAccount(s.api))live.acceptance(false);
            checking.setVisibility(View.GONE);
            unavailable(s,here);
        });
    }
    private void stopButton(Screen s,PttService live,Runnable back) {
        button(s,"Stop radio",()->{
            if(live==PttService.forAccount(s.api))live.stop();
            home(back);
        });
    }
    private void audioOptions(Screen s,PttService live) {
        if(live!=PttService.forAccount(s.api))return;
        String[] labels={"Availability","Audio output","Resume audio",
            PttService.prefs(a).getBoolean("overlay",false)?"Hide floating Talk":"Show floating Talk"};
        a.dialogBuilder().setTitle("Radio options").setItems(labels,(d,i)->{
            if(!s.current() || live!=PttService.forAccount(s.api))return;
            if(i==1){audioDevices(s,live);return;}
            if(i==2){live.resumeFocus();return;}
            if(i==3){overlay(s,live);return;}
            String[] names={"Available","Busy","Off-duty"}, values={"available","busy","offDuty"};
            a.dialogBuilder().setTitle("Availability").setItems(names,(dialog,index)->{
                if(s.current() && live==PttService.forAccount(s.api))live.availability(values[index]);
            }).show();
        }).show();
    }
    private void connection(Screen s,PttService live,String id,boolean chose) {
        Button action=a.button("Connect",()->{},false);
        a.add(a.content,action,4);
        // A user selecting a channel can join it. Merely opening a notice or returning to Radio cannot.
        action.post(new Runnable(){
            boolean automatic=chose, pending;
            long next;
            private void change(boolean connected) {
                if(pending || !s.current() || live!=PttService.forAccount(s.api)
                        || !id.equals(live.state.selected) || !live.liveControls() || live.state.hold!=null)return;
                automatic=false;pending=true;action.setEnabled(false);
                call(s,connected?"ptt.disconnect":"ptt.join",object("epoch",live.epoch(),"channelId",id),r->{
                    pending=false;next=PttService.now()+1000;
                    action.setText(connected?"Disconnecting…":"Connecting…");
                },()->{
                    pending=false;
                    a.message(connected?"Could not disconnect. Try again.":"Could not connect. Try again.",true);
                });
            }
            public void run(){
                if(!action.isAttachedToWindow() || live!=PttService.forAccount(s.api))return;
                if(s.current() && id.equals(live.state.selected) && !pending && PttService.now()>=next) {
                    boolean connected=live.channels.containsKey(id);
                    boolean ready=live.liveControls() && live.state.fresh(PttService.now()) && live.state.hold==null
                        && (connected || s.accepted);
                    action.setOnClickListener(v->change(live.channels.containsKey(id)));
                    String text=connected?"Disconnect":"Connect";
                    if(!text.contentEquals(action.getText()))action.setText(text);
                    action.setEnabled(ready && (connected || live.state.available()));
                    if(ready && automatic) {
                        boolean join=PttRadioRules.joinOnSelection(automatic,false,connected,live.state.available());
                        automatic=false;
                        if(join)change(false);
                    }
                }
                main.postDelayed(this,500);
            }
        });
    }
    private void permissions(Screen s,String me,Runnable here) {
        List<String> missing=new ArrayList<>();
        if(a.checkSelfPermission(Manifest.permission.RECORD_AUDIO)!=PackageManager.PERMISSION_GRANTED)
            missing.add(Manifest.permission.RECORD_AUDIO);
        if(Build.VERSION.SDK_INT>=33 && a.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)!=PackageManager.PERMISSION_GRANTED)
            missing.add(Manifest.permission.POST_NOTIFICATIONS);
        Runnable proceed=()->{
            if(!a.getSystemService(NotificationManager.class).areNotificationsEnabled()) {
                a.message("Enable Walkie-Talkie notifications to see the active session and Stop control.",true);
                button(s,"Open notification settings",()->a.startActivity(new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                    .putExtra(Settings.EXTRA_APP_PACKAGE,a.getPackageName())));return;
            }
            if(a.checkSelfPermission(Manifest.permission.RECORD_AUDIO)!=PackageManager.PERMISSION_GRANTED)
                confirm(s,"Start listen-only session?","Microphone access is required for Hold to talk.",()->start(s,me,"",here));
            else start(s,me,"",here);
        };
        String disclosure="capture-disclosure-v1-"+s.api.user();
        if(missing.isEmpty() && PttService.prefs(a).getBoolean(disclosure,false)) proceed.run();
        else confirm(s,"Enable Walkie-Talkie","Walkie-Talkie uses your microphone only while you hold Talk in an active session. Complete transmissions are saved for in-app replay by eligible members and authorized company reviewers. An active session can receive audio in the background. Use Stop to end it.",()->{
            PttService.prefs(a).edit().putBoolean(disclosure,true).apply();
            if(missing.isEmpty())proceed.run();
            else {permissionPanel=s;permissionDone=proceed;a.requestPermissions(missing.toArray(new String[0]),AUDIO);}
        });
    }

    private void start(Screen s,String me,String expected,Runnable here) {
        if(starting || !s.current()) return;
        String transport=a.communications.pttTransport();
        if (!PttService.knownTransport(transport)) {
            a.message("Walkie-Talkie live service is currently unavailable.",true);
            return;
        }
        starting=true;
        String owner=s.api.user();
        String device=ErpMessagingService.installation(a);
        JSONObject args=object("deviceId",device,"confirmTakeover",!expected.isEmpty());
        if(!expected.isEmpty()) args=copy(args,"expectedEpoch",expected);
        JSONObject command=args;
        BooleanSupplier ticket=a.communicationsTicket();
        long login=s.api.sessionEpoch();
        BooleanSupplier same=()->owner.equals(s.api.user()) && login==s.api.sessionEpoch();
        PttService.io.execute(()->{
            try {
                if(!ticket.getAsBoolean()) throw new java.io.IOException("Open Walkie-Talkie again.");
                JSONObject grant=PttService.call(s.api,"start",command,same);
                main.post(()->{
                    starting=false;
                    String epoch=grant.optString("epoch","");
                    if(epoch.isEmpty()){if(s.current())a.message("Radio could not start. Try again.",true);return;}
                    if(grant.optBoolean("takeoverRequired")) {
                        if(ticket.getAsBoolean()) confirm(s,"Take over Walkie-Talkie?","This ends live Walkie-Talkie on the other phone.",
                            ()->start(s,me,epoch,here));return;
                    }
                    if(!ticket.getAsBoolean() || !s.current() || !transport.equals(a.communications.pttTransport())) {
                        cancelStart(s.api,epoch,same); return;
                    }
                    try { PttService.start(a,epoch,grant.optString("availability","available"),me,s.accepted,transport); }
                    catch(RuntimeException denied) {PttService.clear(a,owner);cancelStart(s.api,epoch,same);a.message("Android could not start the session.",true);return;}
                    a.message("Starting Walkie-Talkie…",false);
                    starting=true;
                    long until=PttService.now()+6000;
                    main.postDelayed(new Runnable() {
                        public void run() {
                            if(!s.current()) {starting=false;return;}
                            PttService ready=PttService.forAccount(s.api);
                            if(ready!=null && epoch.equals(ready.epoch())) {
                                starting=false;here.run();return;
                            }
                            if(PttService.now()<until) {main.postDelayed(this,150);return;}
                            starting=false;a.message("Radio did not start. Try again.",true);
                        }
                    },150);
                });
            } catch(Exception e) {main.post(()->{starting=false;if(s.current()) a.message("Radio could not start. Try again.",true);});}
        });
    }
    private static void cancelStart(ErpApi api,String epoch,BooleanSupplier same) {
        PttService.io.execute(()->{try{PttService.call(api,"stop",object("epoch",epoch),same);}catch(Exception ignored){}});
    }
    private GradientDrawable surface(int fill,int rim,int radius) {
        GradientDrawable g=new GradientDrawable();
        g.setColor(fill);g.setCornerRadius(a.dp(radius));g.setStroke(a.dp(1),rim);
        return g;
    }
    private void controls(LinearLayout parent,PttService service,BooleanSupplier screen,Screen s,
                          boolean group,String channel,Runnable back) {
        boolean full=s!=null;
        int navy=a.getColor(R.color.erp_primary), muted=a.getColor(R.color.erp_text_secondary);
        LinearLayout box=a.column();
        box.setGravity(Gravity.CENTER_HORIZONTAL);
        box.setBackground(surface(a.getColor(R.color.erp_panel),a.getColor(R.color.erp_border),20));
        box.setPadding(a.dp(12),a.dp(12),a.dp(12),a.dp(12));a.add(parent,box,10);
        TextView status=a.text(service.display(),16,navy,true);
        status.setGravity(Gravity.CENTER);status.setMinLines(2);a.add(box,status,0);
        Button talk=a.button("Hold to talk",()->{},true);
        talk.setFilterTouchesWhenObscured(true);
        talk.setGravity(Gravity.CENTER);talk.setTextSize(18);talk.setCompoundDrawablePadding(a.dp(10));
        int size=full?192:112;
        talk.setMinHeight(a.dp(size));talk.setMinimumHeight(a.dp(size));
        talk.setPadding(a.dp(20),a.dp(16),a.dp(20),a.dp(16));
        LinearLayout.LayoutParams params=new LinearLayout.LayoutParams(full?
            a.dp(Math.min(204,Math.max(148,a.getResources().getConfiguration().screenWidthDp-102))):-1,-2);
        params.topMargin=a.dp(8);box.addView(talk,params);
        BooleanSupplier valid=()->screen.getAsBoolean() && box.isShown() && PttService.forAccount(a.api)==service
            && (!full || channel.equals(service.state.selected));
        PttOverlay.Gesture gesture=new PttOverlay.Gesture(talk,service,
            ()->valid.getAsBoolean() && (!full || s.accepted));
        LinearLayout sosPanel=a.column();a.add(box,sosPanel,6);
        if(!full)a.add(box,a.button("Stop radio",()->{
            if(valid.getAsBoolean()){service.stop();box.setVisibility(View.GONE);}
        },false),6);
        Runnable refresh=new Runnable(){
            String mounted="",lookup="",speakerName="";
            int painted=-1;
            private String currentSpeaker() {
                String id=service.otherSpeaker();
                if(!full || id.isEmpty())return "";
                if(!group)return service.state.name;
                if(!id.equals(lookup)) {
                    lookup=id;speakerName="";
                    // A roster is never rendered or persisted. Resolve only the currently speaking member.
                    call(s,"ptt.members",object("channelId",channel),data->{
                        if(!valid.getAsBoolean() || !id.equals(lookup) || !id.equals(service.otherSpeaker()))return;
                        JSONArray rows=data.optJSONArray("items");
                        if(rows==null)return;
                        for(int i=0;i<rows.length();i++){
                            JSONObject person=rows.optJSONObject(i);
                            if(id.equals(ErpApi.str(person,"profileId"))){speakerName=ErpApi.str(person,"name");return;}
                        }
                    },()->{});
                }
                return speakerName;
            }
            private void paint(int mode) {
                if(mode==painted)return;
                painted=mode;
                int fill=mode==2?a.getColor(R.color.erp_success):mode==1?a.getColor(R.color.erp_yellow):a.getColor(R.color.erp_surface);
                int ink=mode==2?a.getColor(R.color.erp_panel):mode==1?navy:muted;
                talk.setBackground(surface(fill,mode==0?a.getColor(R.color.erp_border):fill,full?98:18));
                talk.setTextColor(ink);
                talk.setCompoundDrawables(null,icon("mic",full?54:30,ink),null,null);
                talk.setText(mode==2?"Release to send":"Hold to talk");
            }
            public void run(){
                if(!box.isAttachedToWindow())return;
                if(PttService.forAccount(a.api)!=service || full && !channel.equals(service.state.selected)) {
                    gesture.end(false);box.setVisibility(View.GONE);
                    if(full && screen.getAsBoolean()) {
                        assignedChannels(back);
                        a.message("Radio session or channel changed. Select a channel.",true);
                    }
                    return;
                }
                if(!valid.getAsBoolean() || !talk.hasWindowFocus())gesture.end(false);
                String id=service.state.selected;
                String wanted=service.selectedGroup(id)?id:"";
                if(!wanted.equals(mounted)) {
                    sosPanel.removeAllViews();mounted=wanted;
                    if(!wanted.isEmpty())SosControl.mount(a,sosPanel,id,service.state.name,service.epoch(),
                        ()->valid.getAsBoolean() && service.canSOS(id));
                }
                String speaker=valid.getAsBoolean()?currentSpeaker():"";
                String label=full?service.radioStatus(speaker):service.display();
                if(!label.contentEquals(status.getText()))status.setText(label);
                String spoken=service.state.name.isEmpty()?"Hold to talk":"Hold to talk to "+service.state.name+". Release to finish.";
                if(!spoken.contentEquals(talk.getContentDescription()==null?"":talk.getContentDescription()))talk.setContentDescription(spoken);
                boolean held=service.state.hold!=null;
                boolean enabled=valid.getAsBoolean() && (!full || s.accepted) && (service.canTalk() || held);
                talk.setEnabled(enabled);
                paint(held && service.state.hold.connected?2:enabled?1:0);
                main.postDelayed(this,350);
            }
        };
        talk.setEnabled(false);
        box.post(refresh);
    }
    void renderActiveControls(LinearLayout parent) {
        PttService live=PttService.forAccount(a.api);
        if(live!=null && live.unlocked()) controls(parent,live,()->a.at(MobileRoute.Id.LOCKED) && a.onlineForeground()
            && live.unlocked(),null,false,"",null);
    }
    private void overlay(Screen s,PttService live) {
        if(PttService.prefs(a).getBoolean("overlay",false)) {live.setOverlay(false);a.message("Floating control disabled.",false);return;}
        if(Settings.canDrawOverlays(a)) {live.setOverlay(true);return;}
        confirm(s,"Allow floating Talk?","Android can show a Hold to talk control over other apps during your active session.",()->{
            permissionPanel=s;permissionDone=()->{
                if(PttService.forAccount(a.api)==live) live.setOverlay(Settings.canDrawOverlays(a));
            };
            try { a.startActivityForResult(new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION,Uri.parse("package:"+a.getPackageName())),OVERLAY); }
            catch(ActivityNotFoundException missing){permissionDone=null;a.message("Overlay settings unavailable. In-app Talk is available.",true);}
        });
    }
    private void audioDevices(Screen s,PttService live) {
        if(Build.VERSION.SDK_INT>=31 && a.checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT)!=PackageManager.PERMISSION_GRANTED) {
            permissionPanel=s; permissionDone=()->chooseDevice(s,live);
            a.requestPermissions(new String[]{Manifest.permission.BLUETOOTH_CONNECT},BLUETOOTH);
        } else chooseDevice(s,live);
    }
    private void chooseDevice(Screen s,PttService live) {
        List<AudioDeviceInfo> devices=live.routes.choices();List<String> names=new ArrayList<>();
        names.add("Automatic · headset, then speaker");
        for(AudioDeviceInfo d:devices)names.add(d.getProductName()+" · "+deviceType(d.getType()));
        a.dialogBuilder().setTitle("Audio output").setItems(names.toArray(new String[0]),(dialog,i)->{
            if(s.current() && PttService.forAccount(a.api)==live) live.routes.choose(i==0?0:devices.get(i-1).getId());
        }).show();
    }
    private static String deviceType(int type) {
        switch(type) {
            case AudioDeviceInfo.TYPE_BUILTIN_SPEAKER: return "Speaker";
            case AudioDeviceInfo.TYPE_BUILTIN_EARPIECE: return "Earpiece";
            case AudioDeviceInfo.TYPE_BLUETOOTH_SCO:case AudioDeviceInfo.TYPE_BLE_HEADSET:return "Bluetooth headset";
            default:return "Audio device";
        }
    }
    boolean permissionResult(int code,String[] permissions,int[] grants) {
        if(code!=AUDIO && code!=BLUETOOTH)return false; finishPermission();return true;
    }
    boolean activityResult(int code,int result,Intent intent) {
        if(code!=OVERLAY)return false;finishPermission();return true;
    }
    private void finishPermission() {
        Runnable done=permissionDone; Screen s=permissionPanel; permissionDone=null;permissionPanel=null;
        if(done==null || s==null)return;
        s.permissionReturning=true;
        main.postDelayed(()->{s.permissionReturning=false;if(s.current()) done.run();},180);
    }
    void stopForSignOut(String account) {
        permissionDone=null; permissionPanel=null;panel=null;
        if(account!=null && account.equals(PttService.prefs(a).getString("lastOwner","")))forget();
        PttService.stopAccount(account);
        PttService.clear(a,account);
    }
}
