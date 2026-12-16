package net.algt.mobiledms;

import android.Manifest;
import android.app.NotificationManager;
import android.content.*;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Button;
import android.view.Gravity;
import android.view.View;
import android.os.Build;
import android.widget.EditText;
import com.google.android.gms.tasks.Tasks;
import com.google.firebase.messaging.FirebaseMessaging;
import java.util.UUID;
import java.util.concurrent.*;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import org.json.*;
import static net.algt.mobiledms.ErpApi.object;
import static net.algt.mobiledms.ErpApi.str;

final class NotificationWorkspace implements MobileCommunications.Notifications {
    static final int PUSH_PERMISSION_REQUEST = 4107;
    private final LauncherActivity a;
    private static final ExecutorService worker=Executors.newSingleThreadExecutor();
    private static final ExecutorService personalFeed=Executors.newSingleThreadExecutor();
    NotificationWorkspace(LauncherActivity activity) { a=activity; }

    private static JSONObject rpc(ErpApi api,String op,JSONObject args,BooleanSupplier live)throws Exception {
        if(!live.getAsBoolean()) throw new IllegalStateException("Sign in again to continue.");
        Object result=api.communicationsCall(object("op","notifications."+op,"args",args),live);
        if(!(result instanceof JSONObject)) throw new IllegalStateException("The response is unavailable.");
        return (JSONObject)result;
    }
    private void call(String op,JSONObject args,Consumer<JSONObject> show) {
        final ErpApi api=a.api; final BooleanSupplier live=a.communicationsViewTicket();
        if(!live.getAsBoolean())return;
        worker.execute(()->{
            try {JSONObject result=rpc(api,op,args,live);a.runOnUiThread(()->{if(live.getAsBoolean())show.accept(result);});}
            catch(Exception failure){a.runOnUiThread(()->{if(live.getAsBoolean())a.message("This update is unavailable. Check your connection, access and service status.",true);});}
        });
    }
    static void refreshRegistration(LauncherActivity a) {
        if(!BuildConfig.FIREBASE_CLIENT_CONFIGURED || a.api==null || !ErpMessagingService.permitted(a))return;
        final ErpApi api=a.api;
        final String owner=api.user(); final BooleanSupplier live=a.communicationsSessionTicket();
        SharedPreferences prefs=ErpMessagingService.prefs(a);
        final String session=owner+"."+api.sessionEpoch();
        if (!NotificationRules.uuid(owner)) return;
        BooleanSupplier allowed = () -> live.getAsBoolean() && prefs.getBoolean("enabled."+owner,false)
            && ErpMessagingService.permitted(a);
        NotificationRules.RegistrationGate gate = ErpMessagingService.REGISTRATION;
        final NotificationRules.RegistrationGate.Attempt attempt;
        synchronized (ErpMessagingService.class) {
            if (!allowed.getAsBoolean() || session.equals(prefs.getString("registeredSession",""))) return;
            attempt = gate.begin();
            if (attempt == null) return;
        }
        BooleanSupplier current = () -> {
            synchronized (ErpMessagingService.class) {
                return gate.current(attempt) && allowed.getAsBoolean();
            }
        };
        worker.execute(()->{
            try {
                if (!current.getAsBoolean() || !rpc(api,"status",object(),current).optBoolean("pushConfigured")) return;
                // Initial token creation may itself fire onNewToken. Reread once
                // before a register request if that callback raced the token fetch.
                for (int read = 0; read < 2; read++) {
                    final long revision;
                    synchronized (ErpMessagingService.class) {
                        if (!current.getAsBoolean()) return;
                        revision = gate.tokenRevision();
                    }
                    String token = Tasks.await(FirebaseMessaging.getInstance().getToken(),15,TimeUnit.SECONDS);
                    BooleanSupplier tokenCurrent = () -> {
                        synchronized (ErpMessagingService.class) {
                            return current.getAsBoolean() && revision == gate.tokenRevision();
                        }
                    };
                    if (!tokenCurrent.getAsBoolean()) continue;
                    JSONObject result = rpc(api, "registerDevice", object("installation", ErpMessagingService.installation(a),
                        "token", token, "clientMutationId", UUID.randomUUID().toString()), tokenCurrent);
                    synchronized (ErpMessagingService.class) {
                        if (tokenCurrent.getAsBoolean() && result.optBoolean("registered"))
                            prefs.edit().putString("bound",owner).putString("registeredSession",session).apply();
                    }
                    return;
                }
            } catch(Exception unavailable){ /* Reconcile on the next unlocked session or explicit user retry. */ }
            finally {
                synchronized(ErpMessagingService.class) {
                    gate.finish(attempt);
                }
            }
        });
    }
    static void clearDevice(LauncherActivity a) {
        synchronized(ErpMessagingService.class) {
            ErpMessagingService.REGISTRATION.cancel();
            SharedPreferences p=ErpMessagingService.prefs(a);
            p.edit().remove("bound").remove("registeredSession").apply();
            // Cancel this subsystem's tagged banners only; the PTT foreground service has its own IDs.
            NotificationManager manager=a.getSystemService(NotificationManager.class);
            for(android.service.notification.StatusBarNotification n:manager.getActiveNotifications())
                if(n.getId()==6101 && n.getTag()!=null)manager.cancel(n.getTag(),6101);
        }
    }
    static void offlineReminder(LauncherActivity a,String account,String fileId,boolean expired,String grantId) {
        if(a.api==null || !NotificationRules.uuid(account) || !account.equals(a.api.user()) || !a.communicationsSessionTicket().getAsBoolean()
            || fileId==null || !fileId.matches("[1-9][0-9]{0,18}") || grantId==null || grantId.isEmpty() || !ErpMessagingService.permitted(a))return;
        SharedPreferences p=ErpMessagingService.prefs(a);
        if(!p.getBoolean("offline."+account,true))return;
        String ref=NotificationRules.ref(account,fileId+"."+grantId,expired?"expired":"due");
        p.edit().putString("route."+account+"."+ref,"offline|"+fileId).apply();
        ErpMessagingService.post(a,account,ref,false,"Offline document",expired?"A saved copy has expired.":"A saved copy will expire soon.",true,true,true);
    }
    @Override public void home(Runnable back) { personal(1,back); }

    private void header(boolean erp,Runnable back) {
        a.page(MobileRoute.Id.NOTIFICATION_CENTER,back,true);
        BooleanSupplier current=a.communicationsViewTicket();
        LinearLayout bar=a.row(a.content);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        TextView heading=a.text("Notifications",26,a.getColor(R.color.erp_text),true);
        if(Build.VERSION.SDK_INT>=28)heading.setAccessibilityHeading(true);
        bar.addView(heading,new LinearLayout.LayoutParams(0,-2,1));
        bar.addView(V3Icons.button(a,"refresh","Refresh notifications",()->{
            if(!current.getAsBoolean())return;
            if(erp)personal(1,back);else list(null,back);
        }),new LinearLayout.LayoutParams(a.dp(48),a.dp(48)));
        LinearLayout filters=new LinearLayout(a);
        boolean stack=a.getResources().getConfiguration().screenWidthDp<330 || a.getResources().getConfiguration().fontScale>1.25f;
        filters.setOrientation(stack?LinearLayout.VERTICAL:LinearLayout.HORIZONTAL);
        filters.setBackground(a.ui.surface(a.getColor(R.color.erp_panel),a.getColor(R.color.erp_border),false));
        filters.setPadding(a.dp(4),a.dp(4),a.dp(4),a.dp(4));
        a.add(a.content,filters,12);
        String[] labels={"ERP","Other alerts","Settings"};
        for(int i=0;i<labels.length;i++){
            final int index=i;
            boolean selected=erp?i==0:i==1;
            Button tab=a.button(labels[i],()->{
                if(!current.getAsBoolean() || selected)return;
                if(index==0)personal(1,back);else if(index==1)list(null,back);else settings(()->home(back));
            },false);
            tab.setSelected(selected);
            tab.setTextSize(14);
            tab.setPadding(a.dp(4),a.dp(6),a.dp(4),a.dp(6));
            tab.setTextColor(a.getColor(selected?R.color.erp_primary:R.color.erp_text_secondary));
            tab.setBackground(a.ui.surface(a.getColor(selected?R.color.erp_selected:R.color.erp_panel),0,true));
            filters.addView(tab,stack?new LinearLayout.LayoutParams(-1,-2):new LinearLayout.LayoutParams(0,-1,1));
        }
    }

    private void request(JSONObject body,Consumer<JSONObject> accept,Runnable retry) {
        final ErpApi api=a.api;
        final BooleanSupplier live=a.communicationsViewTicket();
        if(!live.getAsBoolean())return;
        final TextView wait=a.text("Checking updates…",15,a.getColor(R.color.erp_text_secondary),false);
        a.add(a.content,wait,12);
        personalFeed.execute(()->{
            try {
                JSONObject result=V3Feed.notifications(api,body,live);
                a.runOnUiThread(()->{
                    if(!live.getAsBoolean())return;
                    wait.setVisibility(View.GONE);
                    if(result==null || result.optBoolean("unavailable")) {
                        a.subtitle("This update is no longer available.");
                        return;
                    }
                    accept.accept(result);
                });
            } catch(Exception failure) {
                a.runOnUiThread(()->{
                    if(!live.getAsBoolean())return;
                    wait.setVisibility(View.GONE);
                    a.subtitle("Couldn’t check your ERP updates.");
                    a.action("Try again",retry,false);
                });
            }
        });
    }

    private void personal(int page,Runnable back) {
        header(true,back);
        Runnable again=()->personal(page,back);
        request(object("op","notifications","page",page),data->{
            JSONArray items=data.optJSONArray("items");
            if(items==null){a.subtitle("Updates couldn’t be verified.");a.action("Try again",again,false);return;}
            if(items.length()==0)a.subtitle("No ERP notifications here.");
            for(int n=0;n<items.length();n++) {
                JSONObject row=items.optJSONObject(n);
                if(row==null)continue;
                long id=V3ErpRoute.id(row.opt("notificationId"));
                if(id==0)continue;
                String caption=(row.optBoolean("read")?"":"Unread · ")+title(row);
                String preview=NotificationRules.safePreview(summary(row));
                String ref=str(row,"reference");
                if(!ref.isEmpty() && !caption.contains(ref) && !preview.contains(ref))preview=ref+(preview.isEmpty()?"":" · "+preview);
                String time=timestamp(row);
                LinearLayout card=a.card(caption,preview,()->openPersonal(a,id,again));
                LinearLayout tools=a.row(card);
                tools.setGravity(Gravity.CENTER_VERTICAL);
                TextView when=a.text(time,13,a.getColor(R.color.erp_text_secondary),false);
                when.setPadding(0,a.dp(6),0,0);
                tools.addView(when,new LinearLayout.LayoutParams(0,-2,1));
                if(!row.optBoolean("read")) {
                    BooleanSupplier visible=a.communicationsViewTicket();
                    tools.addView(V3Icons.button(a,"check","Mark as read",()->{
                        if(visible.getAsBoolean()) readPersonal(id,again);
                    }),new LinearLayout.LayoutParams(a.dp(48),a.dp(48)));
                }
            }
            if(data.optBoolean("more"))a.action("Older notifications",()->personal(page+1,again),false);
        },again);
    }

    private void readPersonal(long id,Runnable back) {
        request(object("op","notifications","notificationId",id,"markRead",true),receipt->{
            if(receipt.optBoolean("read"))back.run();
            else a.subtitle("Couldn’t verify the change. Refresh to check.");
        },back);
    }

    static void openPersonal(LauncherActivity a,long id,Runnable back) {
        if(!a.notificationReady() || id<1)return;
        NotificationWorkspace screen=new NotificationWorkspace(a);
        a.page(MobileRoute.Id.NOTIFICATION_CENTER,back,true);
        a.title("Notification");
        screen.request(object("op","notifications","notificationId",id,"markRead",false),row->{
            if(V3ErpRoute.id(row.opt("notificationId"))!=id){a.subtitle("This alert has changed.");return;}
            a.card(title(row),summary(row),null);
            String area=str(row,"area");
            a.subtitle((area.isEmpty()?"":area+" · ")+timestamp(row));
            if(!row.optBoolean("read"))a.action("Mark as read",()->screen.readPersonal(id,back),false);
            String path=str(row,"path");
            if(!path.isEmpty() && !V3Record.open(a,object("kind","workflow","href",path),back))
                a.subtitle("This record can’t be opened here. Check your ERP Inbox.");
        },()->openPersonal(a,id,back));
    }

    private static String timestamp(JSONObject row) {
        try {
            return java.time.OffsetDateTime.parse(str(row,"createdAt")).atZoneSameInstant(java.time.ZoneId.systemDefault())
                .format(java.time.format.DateTimeFormatter.ofLocalizedDateTime(java.time.format.FormatStyle.MEDIUM,java.time.format.FormatStyle.SHORT));
        } catch(java.time.DateTimeException invalid) {return "";}
    }

    // ERP bell rows and their mobile projections share a single read state.
    // This secondary feed holds only items that have no matching bell row.
    private void list(String cursor,Runnable back) {
        header(false,back);
        JSONObject args=cursor==null?object("filter","all"):object("filter","all","cursor",cursor);
        call("list",args,result->{
            a.communications.updateUnread(a.communicationsViewTicket(),result.optInt("unreadMessages"));
            JSONArray items=result.optJSONArray("items");
            if(items==null){a.subtitle("Alerts couldn’t be verified.");return;}
            int shown=0;
            for(int index=0;index<items.length();index++){
                JSONObject row=items.optJSONObject(index);
                if(row==null)continue;
                String kind=str(row,"kind"),event=str(row,"eventId");
                if(!NotificationRules.uuid(event) || "erp".equals(kind) || !row.isNull("erpNotificationId")
                    || "budget".equals(kind) || "moderation".equals(kind))continue;
                String detail=summary(row);
                a.card((row.optBoolean("read")?"":"Unread · ")+title(row),
                    (detail.isEmpty()?"":detail+"\n")+timestamp(row),()->openResolved(event,"sos".equals(kind),"",()->list(cursor,back)));
                shown++;
            }
            String next=str(result,"nextCursor");
            if(shown==0)a.subtitle(next.isEmpty()?"No other alerts on this page.":"Check older alerts for more activity.");
            if(!next.isEmpty())a.action("Older alerts",()->list(next,()->list(cursor,back)),false);
        });
        if(a.communications.canOpenRadio())a.action("Safety alerts",()->safety(null,back),false);
    }

    private void safety(String cursor,Runnable back) {
        a.page(MobileRoute.Id.NOTIFICATION_CENTER,back,true);a.title("Safety alerts");
        call("controlInbox",cursor==null?object():object("cursor",cursor),r->{
            JSONArray rows=r.optJSONArray("items");
            int shown=0;
            if(rows!=null)for(int n=0;n<rows.length();n++){
                JSONObject row=rows.optJSONObject(n);if(row==null || !"sos".equals(str(row,"kind")))continue;
                String event=str(row,"eventId");
                a.card(title(row),timestamp(row),()->openResolved(event,true,"",()->safety(cursor,back)));
                shown++;
            }
            if(shown==0)a.subtitle("No current safety alerts on this page.");
            if(!r.isNull("nextCursor"))a.action("Older alerts",()->safety(str(r,"nextCursor"),back),false);
        });
    }

    static String title(JSONObject row){
        String supplied=str(row,"title");
        if(!supplied.isEmpty())return supplied;
        String kind=str(row,"kind"),label=NotificationRules.safeLabel(str(row,"label"));
        if("chat".equals(kind))return label.isEmpty()?"Message":label;
        if("ptt".equals(kind))return "Radio transmission";
        if("sos".equals(kind))return "SOS channel update";
        if("timesheet".equals(kind))return "Timesheet update";
        if("employeeExpiry".equals(kind))return "Document renewal";
        if("leaveChange".equals(kind))return "Leave request update";
        if("leaveStart".equals(kind))return "Upcoming approved leave";
        if("intake".equals(kind))return "approved".equals(str(row,"stage"))?"Processing completed":"Your document needs review";
        return "ERP activity";
    }
    static String summary(JSONObject row) {
        String supplied=str(row,"summary");
        if(!supplied.isEmpty()) {
            String sender=NotificationRules.safeLabel(str(row,"sender"));
            return sender.isEmpty()||supplied.contains(sender)||title(row).contains(sender)
                ?supplied:sender+" · "+supplied;
        }
        String kind=str(row,"kind"),id=str(row,"id"),date=str(row,"date"),status=str(row,"status");
        if("intake".equals(kind))return row.optLong("documentId")>0?"Document #"+str(row,"documentId"):"Upload #"+id;
        if("employeeExpiry".equals(kind))return "Record #"+id+" · Expires "+date;
        if("leaveStart".equals(kind)||"leaveChange".equals(kind))return "Request #"+id+" · "+date+
            (str(row,"endDate").isEmpty()?"":" to "+str(row,"endDate"))+(status.isEmpty()?"":" · "+status);
        if("timesheet".equals(kind))return "Timesheet #"+id+" · "+date+(status.isEmpty()?"":" · "+status);
        return "";
    }
    @Override public void openEvent(String ref,Runnable back){
        if(!NotificationRules.uuid(ref) || !a.notificationReady())return;
        String owner=a.api.user();
        String mapping=ErpMessagingService.prefs(a).getString("route."+owner+"."+ref,"");
        String[] parts=mapping.split("\\|",2);
        if(parts.length==2 && "offline".equals(parts[0])){
            a.mobile().openOfflineReminder(owner,parts[1]);return;
        }
        String event=parts.length==2?parts[1]:ref;
        if(!NotificationRules.uuid(event))return;
        String action=parts.length==2?parts[0]:"";
        boolean control=ErpMessagingService.prefs(a).getBoolean("control."+owner+"."+event,false);
        openResolved(event,control,action,back);
    }
    private void openResolved(String event,boolean control,String action,Runnable back){
        a.page(MobileRoute.Id.NOTIFICATION_CENTER,back,true);
        a.title("Notification");
        call(control?"controlResolve":"resolve",object("eventId",event),r->{
            if(!event.equals(str(r,"eventId")))return;
            a.subtitle(title(r));
            if("reply".equals(action)){reply(event,back);return;}
            if("read".equals(action)){mark(event,control,back);return;}
            String kind=str(r,"kind"),id=str(r,"id"),ch=str(r,"channelId"),path=str(r,"path");
            if("chat".equals(kind)){
                a.communications.openChatNotice(str(r,"conversationId"),id,back);
                return;
            }
            if("sos".equals(kind)){SosControl.openNotice(a,ch,id);return;}
            if("ptt".equals(kind)){PttHistory.openNotice(a,ch,id);return;}
            if("intake".equals(kind)){if(r.optLong("documentId")>0){a.document(r.optLong("documentId"),back);return;}a.openReview(a.dms.intakeSource(r.optLong("id"),str(r,"sessionCode")));return;}
            if("budget".equals(kind) || "moderation".equals(kind)){
                a.subtitle("This alert is available to authorized staff on the ERP website.");
                return;
            }
            String detail=summary(r);
            if(!detail.isEmpty())a.subtitle(detail);
            if(!r.optBoolean("read"))a.action("Mark as read",()->mark(event,control,back),false);
            if(!path.isEmpty()){
                if(!V3Record.open(a,object("kind","workflow","href",path),back))
                    a.subtitle("This record could not be opened.");
                return;
            }
            if("employeeExpiry".equals(kind) && r.optLong("documentId")>0 && a.capability("view"))
                a.action("Open document",()->a.document(r.optLong("documentId"),back),true);
        });
    }
    private void mark(String event,boolean control,Runnable back){
        call(control?"controlMarkRead":"markRead",object("eventId",event,"clientMutationId",NotificationRules.ref(a.api.user(),event,"markRead")),r->back.run());
    }
    private void reply(String event,Runnable back){
        EditText body=new EditText(a);body.setHint("Reply");
        BooleanSupplier live=a.communicationsViewTicket();
        a.dialogBuilder().setTitle("Reply to message").setView(body).setNegativeButton("Cancel",null).setPositiveButton("Send",(d,w)->{
            String text=body.getText().toString().trim();
            if(!live.getAsBoolean()||text.isEmpty())return;
            call("reply",object("eventId",event,"body",text,"clientMutationId",NotificationRules.ref(a.api.user(),event,"reply")),r->back.run());
        }).show();
    }
    @Override public void settings(Runnable back){
        a.page(MobileRoute.Id.NOTIFICATION_CENTER,back,true);a.title("Notification settings");
        String owner=a.api.user();SharedPreferences p=ErpMessagingService.prefs(a);
        boolean offline=p.getBoolean("offline."+owner,true);
        boolean erpPreview=p.getBoolean("erpPreview."+owner,true);
        a.action("ERP details while unlocked · "+(erpPreview?"On":"Off"),()->{
            p.edit().putBoolean("erpPreview."+owner,!erpPreview).apply();settings(back);
        },false);
        a.action("Offline copy reminders · "+(offline?"On":"Off"),()->{
            p.edit().putBoolean("offline."+owner,!offline).apply();settings(back);
        },false);
        if(Build.VERSION.SDK_INT>=33&&!ErpMessagingService.permitted(a))
            a.action("Allow Android notifications",()->a.requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS},PUSH_PERMISSION_REQUEST),false);
        if(!BuildConfig.FIREBASE_CLIENT_CONFIGURED)a.subtitle("Phone alerts are unavailable in this version.");
        else call("status",object(),status->{
            if(!status.optBoolean("pushConfigured")){a.subtitle("Phone alerts are temporarily unavailable.");return;}
            boolean enabled=p.getBoolean("enabled."+owner,false);
            a.subtitle(p.getString("registeredSession","").equals(owner+"."+a.api.sessionEpoch())?"This device is registered.":"Device registration is pending.");
            a.action(enabled?"Disable push on this device":"Enable push on this device",()->{
                p.edit().putBoolean("enabled."+owner,!enabled).apply();
                if(enabled){clearDevice(a);call("unregisterDevice",object("installation",ErpMessagingService.installation(a),"clientMutationId",UUID.randomUUID().toString()),r->settings(back));}
                else {refreshRegistration(a);settings(back);}
            },false);
            if(enabled)a.action("Retry device registration",()->refreshRegistration(a),false);
        });
        String[] keys={"direct","groups","mentions","erp","intake","leaveStart","timesheet","ptt","sos","textPreview","label","sound","vibrate"};
        String[] names={"Private messages","Group messages","Mentions","ERP tasks","Upload processing","Upcoming leave","Timesheets","Radio","SOS","Message text while unlocked","Sender or group name","Sound","Vibration"};
        call("preferences",object(),pref->{
            for(int i=0;i<keys.length;i++){
                String key=keys[i];boolean preview=key.equals("textPreview");
                boolean current=preview?pref.optBoolean(key,false) && p.getBoolean("textPreview."+owner,false):pref.optBoolean(key,true);
                a.action(names[i]+" · "+(current?"On":"Off"),()->call("setPreferences",object("settings",object(key,!current),"clientMutationId",UUID.randomUUID().toString()),r->{if(preview)p.edit().putBoolean("textPreview."+owner,!current).apply();settings(back);}),false);
            }
        });
    }
}
