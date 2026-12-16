package net.algt.mobiledms;

import java.io.IOException;
import java.time.Instant;
import java.util.*;
import java.util.concurrent.atomic.*;
import java.util.concurrent.*;
import java.util.function.BooleanSupplier;
import org.json.*;
import static net.algt.mobiledms.ErpApi.object;

/** Archived budget interaction tests plus current production mobile shell access tests. */
public final class CommunicationBudgetWorkspaceTest {
    static int assertions;
    static void check(boolean ok,String label){assertions++;if(!ok)throw new AssertionError(label);}
    interface Job {void run()throws Exception;}
    static void denied(Job job,String label)throws Exception {
        try{job.run();throw new AssertionError(label);}catch(IOException expected){assertions++;}
    }
    static JSONObject status(boolean owner,boolean monitor,JSONObject approval){
        return object("scope","communications","ownerBound",true,"canMonitor",monitor,"canApprove",owner,
            "approval",approval==null?JSONObject.NULL:approval,"paused",object(),
            "heldReasons",new JSONArray().put("provider_evidence_required"),"disabledFeatures",new JSONArray().put("chat"));
    }
    static final class Server implements CommunicationBudgetWorkspace.Transport {
        JSONObject response=status(true,true,null);
        final List<JSONObject> requests=new ArrayList<>();
        int fail;
        Runnable after=()->{};
        public JSONObject call(String op,JSONObject args)throws Exception{
            requests.add(object("op",op,"args",new JSONObject(args.toString())));
            if(fail-->0)throw new IOException("Connection interrupted");
            after.run();return op.equals("budget.status")?response:object("ok",true,"id",args.optString("clientMutationId"));
        }
    }
    static CommunicationBudgetWorkspace.Control control(Server server,AtomicBoolean live,AtomicLong now){
        return new CommunicationBudgetWorkspace.Control(server,live::get,now::get);
    }
    static void approval()throws Exception{
        Server server=new Server();AtomicBoolean live=new AtomicBoolean(true);
        AtomicLong now=new AtomicLong(Instant.parse("2026-11-24T10:00:00Z").toEpochMilli());
        CommunicationBudgetWorkspace.Control c=control(server,live,now);
        denied(c::approve,"No approval before current server status");
        c.load();check(c.canApprove(),"Bound owner can confirm");
        check(server.requests.get(0).getJSONObject("args").length()==1,"Status has only fixed scope");
        server.fail=1;denied(c::approve,"Interrupted approval remains unconfirmed");
        JSONObject first=server.requests.get(1).getJSONObject("args");
        c.approve();JSONObject retry=server.requests.get(2).getJSONObject("args");
        check(first.toString().equals(retry.toString()),"Retry uses exact original UUID and payload");
        check("communications".equals(first.getString("scope"))&&"USD".equals(first.getString("currency")),"Fixed scope and currency");
        check("5000000".equals(first.getString("maxMicros")),"USD5 total ceiling");
        check("2026-11-30T19:59:00Z".equals(first.getString("endsAt")),"Exact approved Dubai deadline");
        UUID.fromString(first.getString("clientMutationId"));
        check(first.length()==6&&first.getJSONArray("features").length()==9,"Only budget fields and nine reviewed features");
        check(!c.canApprove(),"Confirmed approval cannot be repeated as a new grant");
        denied(c::approve,"Confirmed grant is not renewed");
        String id=first.getString("clientMutationId");
        server.response=status(true,true,object("id",id,"maxMicros","5000000","spentMicros","1000000","reservedMicros","500000","currency","USD","endsAt",first.getString("endsAt")));
        c.load();check(!c.canApprove(),"Current active grant disables another approval");
        check("USD 3.500000".equals(CommunicationBudgetWorkspace.remaining(server.response.getJSONObject("approval"))),"Remaining subtracts settled and reserved exactly");
    }
    static void access()throws Exception{
        AtomicBoolean live=new AtomicBoolean(true);AtomicLong now=new AtomicLong(Instant.parse("2026-11-24T10:00:00Z").toEpochMilli());
        Server server=new Server();CommunicationBudgetWorkspace.Control c=control(server,live,now);
        server.response=status(false,true,null);c.load();check(c.canMonitor()&&!c.canApprove(),"Monitor can read and pause but cannot approve");
        denied(c::approve,"Monitor approval blocked before transport");
        int count=server.requests.size();c.pause("chat");
        JSONObject pause=server.requests.get(count);
        check("budget.pause".equals(pause.getString("op"))&&"communications".equals(pause.getJSONObject("args").getString("scope")),"Pause uses authenticated fixed scope");
        check(pause.getJSONObject("args").length()==4,"Pause has no authority or account fields");
        denied(()->c.pause("unknown"),"Unknown feature rejected");
        server.response=status(false,false,null);c.load();check(!c.canMonitor(),"Denied user cannot view financial detail");
        denied(()->c.pause("chat"),"Denied user cannot pause");
        server.response=status(true,true,null).put("ownerBound",false);c.load();denied(c::approve,"Unbound owner denied");
        server.response=status(true,true,null).put("scope","other");denied(c::load,"Wrong scope rejected");
        server.response=status(true,true,null);c.load();
        server.response=status(true,true,null).put("canApprove","true");denied(c::load,"String authority is not a boolean grant");
        check(!c.canApprove(),"Failed refresh invalidates previous authority");
        server.response=status(true,true,null).put("approval","malformed");denied(c::load,"Malformed active approval is not empty authority");
        server.response=status(true,true,null);c.load();now.set(Instant.parse("2026-11-30T19:59:00Z").toEpochMilli());
        check(!c.canApprove(),"Exact pilot expiry blocks approval");denied(c::approve,"Expired pilot is not renewed");
    }
    static void fencing()throws Exception{
        Server server=new Server();AtomicBoolean live=new AtomicBoolean(true);AtomicLong now=new AtomicLong(0);
        CommunicationBudgetWorkspace.Control c=control(server,live,now);c.load();live.set(false);
        int count=server.requests.size();denied(c::approve,"Changed login denied");check(count==server.requests.size(),"Stale visit sends no approval");
        live.set(true);server.after=()->live.set(false);denied(c::load,"Late response cannot replace status");
        check(!c.canMonitor(),"Hidden/stale session cannot expose cached detail");
    }
    static void manualCostMonitoring()throws Exception{
        JSONObject status=status(true,true,null).put("costMode","manual")
            .put("manualUsage",object("since","2026-11-24T00:00:00Z","byFeature",new JSONArray()
                .put(object("feature","push","operation","notification_delivery_attempt","units","12"))));
        Server server=new Server();server.response=status;
        CommunicationBudgetWorkspace.Control control=control(server,new AtomicBoolean(true),new AtomicLong(0));
        control.load();check(control.canMonitor()&&!control.canApprove(),"Manual costs retain monitoring and disable the legacy owner approval");
        denied(control::approve,"Manual costs never send an approval command");
        check(server.requests.size()==1,"Manual approval refusal happens before transport");

        LauncherActivity a=new LauncherActivity();
        a.api.handler=command->"budget.pause".equals(command.getString("op"))?object("ok",true):status;
        CommunicationBudgetWorkspace workspace=new CommunicationBudgetWorkspace(a);
        try{
            workspace.home(()->{});await(()->a.actions.containsKey("Pause Walkie-Talkie live"),"Manual costs keep the native pause control");
            check(contains(a.cards,"Manual cost monitoring")&&contains(a.cards,"notification delivery attempt · 12"),"Native controls show manual costs and recorded units");
            check(!contains(a.cards,"No active approval")&&!a.actions.containsKey("Review USD 5 pilot approval"),"Manual mode hides the cap and expiry controls");
            a.actions.get("Pause Walkie-Talkie live").run();a.dialog.positive.accept(null,1);
            await(()->a.api.requests.size()>1,"Native pause invokes the authenticated API");
            JSONObject pause=a.api.requests.get(1);
            check("budget.pause".equals(pause.getString("op"))&&"ptt_live".equals(pause.getJSONObject("args").getString("feature")),"Native pause retains its exact feature and operation");
        }finally{workspace.close();}
    }
    static void remount()throws Exception{
        Server server=new Server();AtomicBoolean live=new AtomicBoolean(true);AtomicLong now=new AtomicLong(0);
        CommunicationBudgetWorkspace.Control first=control(server,live,now);first.load();server.fail=1;denied(first::approve,"Uncertain approval");
        JSONObject original=server.requests.get(1).getJSONObject("args");live.set(false);
        AtomicBoolean nextLive=new AtomicBoolean(true);
        CommunicationBudgetWorkspace.Control next=new CommunicationBudgetWorkspace.Control(server,nextLive::get,now::get,first);
        check(!next.canApprove(),"Remount requires fresh status");next.load();next.approve();
        check(original.toString().equals(server.requests.get(3).getJSONObject("args").toString()),"Remount keeps the exact uncertain original");
        denied(first::approve,"Old visit cannot send after remount");
    }
    static void feedback(){
        String auth=CommunicationBudgetWorkspace.failureMessage("budget.approve",new ErpApi.Rejected(403));
        check(auth.contains("sameer@algt.net")&&auth.contains("5 minutes")&&auth.contains("password")&&auth.contains("MFA"),"Rejected recent authentication has actionable owner sign-in guidance");
        check(!CommunicationBudgetWorkspace.failureMessage("budget.pause",new ErpApi.Rejected(403)).contains("5 minutes"),"Monitor pause denial does not imply owner authentication");
        check("USD 0.000001".equals(CommunicationBudgetWorkspace.money("1")),"Exact microdollar display");
        check("Unavailable".equals(CommunicationBudgetWorkspace.money("-1")),"Invalid amount is never zero");
        check("Unavailable".equals(CommunicationBudgetWorkspace.remaining(object("maxMicros","5","spentMicros","6","reservedMicros","0"))),"Overspend is never shown as available balance");
        check(CommunicationBudgetWorkspace.PILOT_CONFIRMATION.contains("USD 5")&&CommunicationBudgetWorkspace.PILOT_CONFIRMATION.contains("30 November 2026 at 23:59 Dubai")&&CommunicationBudgetWorkspace.PILOT_CONFIRMATION.contains("No automatic renewal"),"Confirmation spells out cap, deadline and no renewal");
    }
    static void await(BooleanSupplier condition,String label)throws Exception{
        long deadline=System.nanoTime()+TimeUnit.SECONDS.toNanos(5);
        while(!condition.getAsBoolean()&&System.nanoTime()<deadline)Thread.sleep(5);
        check(condition.getAsBoolean(),label);
    }
    static boolean contains(List<String> rows,String text){for(String row:rows)if(row.contains(text))return true;return false;}
    static void nativeEntry()throws Exception{
        LauncherActivity a=new LauncherActivity();
        // Exact legacy approval requests and expiry are covered by the Control's injected clock.
        a.api.handler=command->status(true,true,object("id","fixture","maxMicros","5000000","spentMicros","0",
            "reservedMicros","0","endsAt",CommunicationBudgetWorkspace.PILOT_END));
        CommunicationBudgetWorkspace workspace=new CommunicationBudgetWorkspace(a);
        try{
            workspace.home(()->{});await(()->a.actions.containsKey("Pause Messages"),"Native owner entry renders available controls");
            check(contains(a.cards,"provider and operating evidence")&&contains(a.cards,"Feature gates off"),"Native screen shows operating and feature holds");
            check(a.api.requests.size()==1&&"budget.status".equals(a.api.requests.get(0).getString("op")),"Opening is read only");
            check(contains(a.cards,"Current approval")&&contains(a.cards,"Current usage"),"Native entry displays the legacy grant and recorded usage");
            check(contains(a.cards,"USD 5.000000")&&contains(a.cards,"Dubai"),"Native legacy grant retains its exact cap and local expiry display");
            check(!a.actions.containsKey("Review USD 5 pilot approval"),"Recorded grant has no renewal action");
        }finally{workspace.close();}
        LauncherActivity monitor=new LauncherActivity();monitor.api.handler=command->status(false,true,null);
        CommunicationBudgetWorkspace monitors=new CommunicationBudgetWorkspace(monitor);
        try{
            monitors.home(()->{});await(()->monitor.actions.containsKey("Pause Messages"),"Monitor sees pause controls");
            check(!monitor.actions.containsKey("Review USD 5 pilot approval"),"Monitor never sees owner confirm action");
        }finally{monitors.close();}
        LauncherActivity guest=new LauncherActivity();guest.api.handler=command->status(false,false,null);
        CommunicationBudgetWorkspace guests=new CommunicationBudgetWorkspace(guest);
        try{
            guests.home(()->{});await(()->contains(guest.cards,"Access required"),"Unassigned user sees access explanation");
            check(!contains(guest.cards,"Current usage")&&!guest.actions.containsKey("Pause Messages"),"Unassigned user sees no financial detail or pause control");
        }finally{guests.close();}
    }
    static void staleDialog()throws Exception{
        LauncherActivity a=new LauncherActivity();a.api.handler=command->status(true,true,null).put("costMode","manual");
        CommunicationBudgetWorkspace workspace=new CommunicationBudgetWorkspace(a);
        try{
            workspace.home(()->{});await(()->a.actions.containsKey("Pause Messages"),"Owner screen ready for stale-dialog check");
            a.actions.get("Pause Messages").run();LauncherActivity.DialogBuilder old=a.dialog;
            a.page(MobileRoute.Id.CHAT_PAGE,()->{},true);old.positive.accept(null,1);
            check(a.api.requests.size()==1,"Leaving the native visit invalidates an open confirmation dialog");
        }finally{workspace.close();}
    }
    static void shellIntegration()throws Exception{
        LauncherActivity a=new LauncherActivity();AtomicBoolean eligible=new AtomicBoolean(false);
        a.api.handler=command->{
            if("communications.profile".equals(command.getString("op")))return object("profileId","1","chat",object("eligible",eligible.get()),"ptt",object("eligible",false),"budget",object("eligible",true));
            throw new AssertionError("No budget requests from the employee shell");
        };
        try{
            a.communications.mount(new ChatWorkspace(),new PttWorkspace());
            AtomicBoolean chatVisible=new AtomicBoolean(), radioVisible=new AtomicBoolean();
            AtomicInteger unread = new AtomicInteger();
            a.communications.bindTabBar(()->{
                chatVisible.set(a.communications.canOpenChat());
                unread.set(a.communications.unreadChat());
            });
            a.communications.bindShortcuts(()->radioVisible.set(a.communications.canOpenRadio()));
            check(!chatVisible.get() && !radioVisible.get(), "Unverified communication entries are hidden");
            AtomicBoolean refreshed=new AtomicBoolean();a.communications.refreshAccess(()->refreshed.set(true));
            await(refreshed::get,"Own authenticated profile verified");
            check(!a.communications.available()&&!chatVisible.get()&&!radioVisible.get(),"Budget-only status cannot authorize any mobile service");
            AtomicBoolean settings=new AtomicBoolean();
            a.communications.mountNotifications(new MobileCommunications.Notifications(){
                public void home(Runnable back){}
                public void settings(Runnable back){settings.set(true);}
                public void openEvent(String id,Runnable back){}
            });
            android.view.View notificationButton=new android.view.View();a.communications.bindNotificationButton(notificationButton);
            check(notificationButton.visibility==android.view.View.VISIBLE,"ERP notifications are independent of chat and radio");
            a.communications.openNotificationSettings(()->{});
            check(settings.get(),"ERP notification settings directly accessible without Chat");
            eligible.set(true);refreshed.set(false);a.communications.refreshAccess(()->refreshed.set(true));await(refreshed::get,"Eligibility refreshed");
            check(a.communications.available()&&chatVisible.get()&&!radioVisible.get(),"Chat permission updates navigation without a new screen");
            a.communications.updateUnread(()->true, 3);
            check(unread.get()==3,"Current unread count updates the visible tab");
            a.communications.updateUnread(()->false, 1);
            check(unread.get()==3,"Stale callback cannot change the count");
            a.communications.unbindView();
            a.communications.updateUnread(()->true, 2);
            check(unread.get()==3&&a.communications.unreadChat()==2,"Old tab released on page change");
            a.api.epoch++;
            check(!a.communications.available()&&a.communications.unreadChat()==0,"Sign-in epoch change invalidates profile and unread state");
            a.communications.invalidateAccess();check(!a.communications.available(),"Revoked verified profile removes shell availability");
            check(a.api.requests.size()==2,"Only profile requests dispatched");
        }finally{a.communications.close();}
    }
    public static void main(String[] args)throws Exception{
        approval();access();fencing();manualCostMonitoring();remount();feedback();nativeEntry();staleDialog();shellIntegration();System.out.println("CommunicationBudgetWorkspaceTest passed: "+assertions+" assertions");
    }
}
