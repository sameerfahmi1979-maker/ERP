package net.algt.mobiledms;

import android.Manifest;
import android.app.*;
import android.content.*;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import com.google.firebase.messaging.FirebaseMessagingService;
import com.google.firebase.messaging.RemoteMessage;
import java.util.Map;
import java.util.function.BooleanSupplier;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicBoolean;
import org.json.JSONObject;
import java.util.UUID;

public final class ErpMessagingService extends FirebaseMessagingService {
    static final NotificationRules.RegistrationGate REGISTRATION = new NotificationRules.RegistrationGate();

    static SharedPreferences prefs(Context c) { return c.getSharedPreferences("erp-notification-device",Context.MODE_PRIVATE); }
    static boolean permitted(Context c) {
        return (Build.VERSION.SDK_INT<33 || c.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)==PackageManager.PERMISSION_GRANTED)
            && c.getSystemService(NotificationManager.class).areNotificationsEnabled();
    }
    @Override public void onNewToken(String token) {
        // Only the unlocked ERP session may bind a rotated token. Never retain the token in application preferences.
        synchronized (ErpMessagingService.class) {
            REGISTRATION.tokenRotated();
            prefs(this).edit().remove("registeredSession").apply();
        }
    }
    private static final ExecutorService previews = Executors.newSingleThreadExecutor();
    private boolean previewAllowed(String account, long generation, boolean chat) {
        SharedPreferences p=prefs(this);
        return NotificationRules.canPreview(!getSystemService(KeyguardManager.class).isDeviceLocked(),
            LocalSecurity.unlocked(this),p.getBoolean((chat?"textPreview.":"erpPreview.")+account,!chat),
            generation==LocalSecurity.generation(this) && account.equals(p.getString("bound","")),
            LocalSecurity.isAccount(this,account) && p.getBoolean("enabled."+account,false));
    }
    private JSONObject fetchPreview(String account,String event,long generation,boolean chat,AtomicBoolean active) throws Exception {
        if(!active.get() || !previewAllowed(account,generation,chat))return null;
        ErpApi api=new ErpApi(this);
        BooleanSupplier allowed=()->active.get() && previewAllowed(account,generation,chat)
            && api.signedIn() && account.equals(api.user()) && !api.sessionUnavailable()
            && (account+"."+api.sessionEpoch()).equals(prefs(this).getString("registeredSession",""));
        if(!allowed.getAsBoolean())return null;
        // No read receipt or task mutation. Only the authenticated, current event
        // can supply preview content. FCM itself cannot supply text or destinations.
        JSONObject args=chat?ErpApi.object("eventId",event,"installation",installation(this)):ErpApi.object("eventId",event);
        Object row=api.communicationsCall(ErpApi.object("op",chat?"notifications.preview":"notifications.resolve","args",args),allowed);
        if(!(row instanceof JSONObject)|| !allowed.getAsBoolean())return null;
        JSONObject result=(JSONObject)row;
        if(!chat && !event.equals(ErpApi.str(result,"eventId")))return null;
        return result;
    }
    @Override public void onMessageReceived(RemoteMessage message) {
        Map<String,String> data=message.getData();
        String account=data.get("accountId"), event=data.get("eventId"), category=data.get("category");
        SharedPreferences p=prefs(this);
        if(!NotificationRules.uuid(account) || !NotificationRules.uuid(event) || !permitted(this)
            || !account.equals(p.getString("bound","")) || !p.getBoolean("enabled."+account,false)
            || p.getBoolean("seen."+account+"."+event,false)
            || !NotificationRules.deliveryCurrent(message.getSentTime(),message.getTtl(),System.currentTimeMillis()))return;
        final boolean chat=NotificationRules.chat(category);
        final boolean control="control".equals(category)||"sos".equals(category);
        final long generation=LocalSecurity.generation(this);
        JSONObject row=null;
        if(!control && !"ptt".equals(category) && previewAllowed(account,generation,chat)) {
            AtomicBoolean active=new AtomicBoolean(true);
            Future<JSONObject> request=previews.submit(()->fetchPreview(account,event,generation,chat,active));
            try { row=request.get(3,TimeUnit.SECONDS); }
            catch (InterruptedException interrupted){Thread.currentThread().interrupt();}
            catch (ExecutionException denied) {
                Throwable cause=denied.getCause();
                if(cause instanceof ErpApi.Rejected) {
                    int status=((ErpApi.Rejected)cause).status;
                    if(status==401 || status==403 || status==404 || status==410)return;
                }
            }
            catch (TimeoutException offline) { /* Fall back to a discreet label. */ }
            finally { active.set(false);request.cancel(true); }
        }
        synchronized (ErpMessagingService.class) {
            if(generation!=LocalSecurity.generation(this) || !account.equals(p.getString("bound",""))
                || !p.getBoolean("enabled."+account,false) || !permitted(this)
                || !NotificationRules.deliveryCurrent(message.getSentTime(),message.getTtl(),System.currentTimeMillis()))return;
            if(control)p.edit().putBoolean("control."+account+"."+event,true).apply();
            if(row!=null && row.optBoolean("read"))return;
            if(!previewAllowed(account,generation,chat))row=null;
            String title=NotificationRules.fallbackTitle(category);
            String detail=chat?"Open Chat to read the message.":control?"Review the alert in ALGT ERP.":"Check your latest ERP activity.";
            if(chat) {
                String label=NotificationRules.safeLabel(data.get("label"));
                if(!label.isEmpty())title=label;
                String body=NotificationRules.safePreview(ErpApi.str(row,"text"));
                if(!body.isEmpty())detail=body;
            } else if(row!=null) {
                String subject=NotificationRules.safeLabel(NotificationWorkspace.title(row));
                String summary=NotificationRules.safePreview(NotificationWorkspace.summary(row));
                if(!subject.isEmpty())title=subject;
                if(!summary.isEmpty())detail=summary;
            }
            post(this,account,event,chat,title,detail,!"false".equals(data.get("sound")),!"false".equals(data.get("vibrate")),false);
        }
    }
    static synchronized void post(Context c,String account,String event,boolean chat,String title,String detail,boolean sound,boolean vibrate,boolean local) {
        if (!permitted(c)) return;
        SharedPreferences p=prefs(c);
        String key="seen."+account+"."+event;
        if (p.getBoolean(key,false)) return;
        NotificationManager manager=c.getSystemService(NotificationManager.class);
        String channel="erp-"+(local?"offline":chat?"messages":"updates")+"-"+(sound?"sound":"silent")+"-"+(vibrate?"vibrate":"steady");
        NotificationChannel settings=new NotificationChannel(channel,local?"Offline documents":chat?"Messages":"ERP updates",NotificationManager.IMPORTANCE_HIGH);
        if (!sound) settings.setSound(null,null);
        settings.enableVibration(vibrate);
        settings.setLockscreenVisibility(Notification.VISIBILITY_PRIVATE);
        manager.createNotificationChannel(settings);
        Notification.Builder b=new Notification.Builder(c,channel).setSmallIcon(R.drawable.action_notifications)
            .setContentTitle(title).setContentText(detail).setStyle(new Notification.BigTextStyle().bigText(detail)).setContentIntent(intent(c,account,event))
            .setVisibility(Notification.VISIBILITY_PRIVATE).setOnlyAlertOnce(true).setAutoCancel(true)
            .setPublicVersion(new Notification.Builder(c,channel).setSmallIcon(R.drawable.action_notifications)
                .setContentTitle("ALGT ERP").setContentText(chat?"New message":local?"Offline document":"New activity").build());
        if (!local) {
            b.addAction(action(c,account,event,"read","Mark as read"));
            if (chat) b.addAction(action(c,account,event,"reply","Reply"));
        }
        try {
            manager.notify(account+"."+event,6101,b.build());
            p.edit().putBoolean(key,true).apply();
        } catch(SecurityException denied) { /* permission can change after the initial check */ }
    }
    private static Notification.Action action(Context c,String account,String event,String op,String caption) {
        String ref=NotificationRules.ref(account,event,op);
        prefs(c).edit().putString("route."+account+"."+ref,op+"|"+event).apply();
        Notification.Action.Builder b=new Notification.Action.Builder(null,caption,intent(c,account,ref));
        if (Build.VERSION.SDK_INT>=31) b.setAuthenticationRequired(true);
        return b.build();
    }
    private static PendingIntent intent(Context c,String account,String ref) {
        Intent launch=new Intent(c,LauncherActivity.class).setAction(MobileCommunications.OPEN_NOTIFICATION)
            .setData(Uri.parse("algt-notification://event/"+account+"/"+ref))
            .putExtra(MobileCommunications.EVENT_ID,ref).putExtra(MobileCommunications.ACCOUNT_ID,account)
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP|Intent.FLAG_ACTIVITY_CLEAR_TOP);
        return PendingIntent.getActivity(c,0,launch,PendingIntent.FLAG_IMMUTABLE|PendingIntent.FLAG_UPDATE_CURRENT);
    }
    static String installation(Context c) {
        SharedPreferences p=prefs(c);
        synchronized(ErpMessagingService.class) {
            String id=p.getString("installation","");
            if (!NotificationRules.uuid(id)) { id=UUID.randomUUID().toString();p.edit().putString("installation",id).commit(); }
            return id;
        }
    }
}
