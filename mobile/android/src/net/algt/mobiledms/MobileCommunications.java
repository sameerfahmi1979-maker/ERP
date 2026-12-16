package net.algt.mobiledms;

import static net.algt.mobiledms.ErpApi.object;
import static net.algt.mobiledms.ErpApi.str;

import android.content.Intent;
import android.view.View;
import android.widget.LinearLayout;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.function.BooleanSupplier;
import org.json.JSONObject;

/** The native shell's communications entries. Feature operations check their own authority. */
final class MobileCommunications {
    static final String OPEN_NOTIFICATION = "net.algt.mobiledms.OPEN_NOTIFICATION";
    static final String EVENT_ID = "notificationId";
    static final String ACCOUNT_ID = "notificationAccount";

    interface Notifications {
        void home(Runnable back);
        void settings(Runnable back);
        void openEvent(String eventId, Runnable back);
    }

    private final LauncherActivity a;
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private MobileRoute.Scope verified;
    private JSONObject features;
    private BooleanSupplier checking;
    private final ChatNotice chatNotice = new ChatNotice();
    private Runnable refreshShortcuts;
    private Runnable refreshTabBar;
    private Runnable refreshHeader;
    private int unread = -1;
    private Notifications notifications;
    private String pendingId = "", pendingAccount = "", pendingPttEpoch = "";

    ChatWorkspace chat;
    PttWorkspace ptt;

    MobileCommunications(LauncherActivity activity) { a = activity; }

    void mount(ChatWorkspace chatWorkspace, PttWorkspace pttWorkspace) {
        chat = chatWorkspace;
        ptt = pttWorkspace;
    }

    void mountNotifications(Notifications controller) {
        notifications = controller;
        updateEntries();
        drain();
    }

    boolean canOpenChat() { return chat != null && eligible("chat"); }
    boolean canOpenRadio() { return ptt != null && eligible("ptt"); }
    boolean available() { return canOpenChat() || canOpenRadio(); }
    boolean canOpenNotifications() { return a.profile != null && notifications != null; }
    int unreadChat() { return canOpenChat() ? Math.max(0, unread) : 0; }

    // Notification resolution and the profile check run on separate workers.
    // Wait only for chat, and never open a thread after leaving its alert.
    static final class ChatNotice {
        private Runnable pending;

        void open(BooleanSupplier checking, BooleanSupplier current, Runnable show) {
            pending = () -> { if (current.getAsBoolean()) show.run(); };
            if (checking == null || !checking.getAsBoolean()) resolved();
        }

        void resolved() {
            Runnable next = pending;
            clear();
            if (next != null) next.run();
        }

        void clear() { pending = null; }
    }

    void openChatNotice(String conversation, String message, Runnable back) {
        chatNotice.open(checking, a.communicationsViewTicket(), () -> {
            if (canOpenChat()) chat.openConversation(conversation, message, back);
            else a.subtitle("Chat is unavailable right now.");
        });
    }

    private JSONObject feature(String name) {
        return features != null && verified != null && a.routeScope().matches(verified)
            ? features.optJSONObject(name) : null;
    }

    private boolean eligible(String name) {
        JSONObject feature = feature(name);
        return feature != null && Boolean.TRUE.equals(feature.opt("eligible"));
    }

    boolean chatManualRefresh() {
        JSONObject chat = feature("chat");
        return chat == null || !"live".equals(str(chat, "refreshMode"));
    }

    boolean chatActivityConfigured() {
        JSONObject chat = feature("chat");
        if (chat == null || "held".equals(str(chat, "availability"))) return false;
        Object configured = chat.opt("activityConfigured");
        return configured == null ? "live".equals(str(chat, "refreshMode")) : Boolean.TRUE.equals(configured);
    }

    boolean chatPilotRefreshConfigured() {
        JSONObject chat = feature("chat");
        return chat != null && "manual".equals(str(chat, "refreshMode"))
            && !"held".equals(str(chat, "availability"))
            && Boolean.TRUE.equals(chat.opt("pilotRefreshConfigured"));
    }

    String pttTransport() {
        JSONObject ptt = feature("ptt");
        if (ptt == null || !Boolean.TRUE.equals(ptt.opt("eligible"))
            || !Boolean.TRUE.equals(ptt.opt("configured"))
            || !"requiresAdmission".equals(str(ptt, "availability"))) return "";
        String transport = str(ptt, "transport");
        return "erp_relay_v1".equals(transport) || "cloudflare_sfu".equals(transport) ? transport : "";
    }

    void refreshAccess(Runnable complete) {
        // Recheck on resume as well as sign-in. Roles can change while away.
        if (checking != null && checking.getAsBoolean()) return;
        ErpApi api = a.api;
        if (api == null || !api.signedIn()) return;
        BooleanSupplier ticket = a.communicationsSessionTicket();
        if (!ticket.getAsBoolean()) return;
        checking = ticket;
        worker.execute(() -> {
            JSONObject claim = null;
            try {
                Object result = api.communicationsCall(object("op", "communications.profile", "args", object()), ticket);
                if (result instanceof JSONObject) {
                    JSONObject profile = (JSONObject) result;
                    if (str(profile, "profileId").matches("[1-9][0-9]{0,18}")) claim = profile;
                }
            } catch (Exception unavailable) {
                // An older or unavailable endpoint leaves the business workspace available independently.
            }
            JSONObject access = claim;
            a.runOnUiThread(() -> {
                if (checking != ticket) return;
                checking = null;
                if (!ticket.getAsBoolean()) return;
                verified = access == null ? null : a.routeScope();
                features = access;
                if (!canOpenChat()) unread = -1;
                updateEntries();
                complete.run();
                chatNotice.resolved();
                drain();
            });
        });
    }

    private Runnable bindView(Runnable refresh) {
        BooleanSupplier current = a.communicationsViewTicket();
        refresh.run();
        return () -> { if (current.getAsBoolean()) refresh.run(); };
    }

    void bindTabBar(Runnable refresh) { refreshTabBar = bindView(refresh); }
    void bindShortcuts(Runnable refresh) { refreshShortcuts = bindView(refresh); }
    void bindNotificationButton(View button) {
        refreshHeader = bindView(() -> button.setVisibility(canOpenNotifications() ? View.VISIBLE : View.GONE));
    }

    void unbindView() {
        chatNotice.clear();
        refreshTabBar = null;
        refreshShortcuts = null;
        refreshHeader = null;
    }

    void updateUnread(BooleanSupplier current, int count) {
        if (!current.getAsBoolean() || !eligible("chat") || unread == count) return;
        unread = Math.max(0, count);
        if (refreshTabBar != null) refreshTabBar.run();
    }

    private void updateEntries() {
        if (refreshTabBar != null) refreshTabBar.run();
        if (refreshShortcuts != null) refreshShortcuts.run();
        if (refreshHeader != null) refreshHeader.run();
    }

    void openChat(Runnable back) {
        if (canOpenChat() && a.communicationsSessionTicket().getAsBoolean()) chat.home(back);
    }

    void openOfflineMessages(Runnable back) {
        if (chat != null && a.at(MobileRoute.Id.CONNECT) && a.communicationsSessionTicket().getAsBoolean())
            chat.home(back);
    }

    void openRadio(Runnable back) {
        if (canOpenRadio() && a.communicationsSessionTicket().getAsBoolean()) ptt.home(back);
    }

    void openNotifications(Runnable back) {
        if (canOpenNotifications() && a.communicationsSessionTicket().getAsBoolean())
            notifications.home(back);
    }

    void openNotificationSettings(Runnable back) {
        if (canOpenNotifications() && a.communicationsSessionTicket().getAsBoolean())
            notifications.settings(back);
    }

    void addEmployeeMessage(LinearLayout panel, long employee, Runnable back) {
        if (!eligible("chat") || chat == null || employee <= 0) return;
        BooleanSupplier current = a.communicationsTicket();
        ErpApi api = a.api;
        worker.execute(() -> {
            String user;
            try {
                Object result = api.communicationsCall(object("op", "chat.linkedIdentity",
                    "args", object("employeeId", Long.toString(employee))), current);
                if (!(result instanceof JSONObject)) return;
                user = str((JSONObject) result, "profileId");
                if (!user.matches("[1-9][0-9]{0,18}")) return;
            } catch (Exception unavailable) { return; }
            a.runOnUiThread(() -> {
                if (!current.getAsBoolean() || !eligible("chat") || !panel.isAttachedToWindow()) return;
                a.add(panel, a.button("Message", () -> {
                    if (current.getAsBoolean() && eligible("chat")) chat.openDirect(user, back);
                }, false), 4);
            });
        });
    }

    boolean accept(Intent intent) {
        if (intent == null) return false;
        if (PttResumeReceiver.OPEN.equals(intent.getAction())) {
            discardPending();
            try {
                pendingAccount = canonicalUuid(intent.getStringExtra("pttAccount"));
                pendingPttEpoch = canonicalUuid(intent.getStringExtra("pttEpoch"));
            } catch (RuntimeException malformed) { discardPending(); }
            return true;
        }
        if (!OPEN_NOTIFICATION.equals(intent.getAction())) return false;
        final String event, account;
        discardPending();
        try {
            event = canonicalUuid(intent.getStringExtra(EVENT_ID));
            account = canonicalUuid(intent.getStringExtra(ACCOUNT_ID));
        } catch (RuntimeException malformed) { return true; }
        if (!event.isEmpty() && !account.isEmpty()) {
            pendingId = event;
            pendingAccount = account;
        }
        return true;
    }

    private static String canonicalUuid(String input) {
        if (input == null || input.length() != 36) return "";
        try {
            String value = UUID.fromString(input).toString();
            return value.equals(input) ? value : "";
        } catch (IllegalArgumentException malformed) { return ""; }
    }

    void drain() {
        if (pendingId.isEmpty() && pendingPttEpoch.isEmpty() || a.api == null || !a.notificationReady()) return;
        if (!pendingAccount.equals(a.api.user())) {
            discardPending();
            return;
        }
        if (!pendingPttEpoch.isEmpty()) {
            android.content.SharedPreferences saved = PttService.prefs(a);
            boolean current = PttState.recover(saved.getBoolean("enabled", false),
                pendingAccount.equals(saved.getString("account", "")),
                pendingPttEpoch.equals(saved.getString("epoch", "")),
                saved.getLong("login", -1) != a.api.sessionEpoch(), saved.getString("availability", "offDuty"));
            if (!current) { discardPending(); return; }
            if (!eligible("ptt") || ptt == null) return;
            discardPending();
            PttService.cancelReminder(a);
            openRadio(a.mobile()::home);
            return;
        }
        if (!canOpenNotifications()) return;
        String event = pendingId;
        discardPending();
        notifications.openEvent(event, a.mobile()::home);
    }

    private void discardPending() {
        pendingId = "";
        pendingAccount = "";
        pendingPttEpoch = "";
        Intent current = a.getIntent();
        if (current != null && (OPEN_NOTIFICATION.equals(current.getAction()) || PttResumeReceiver.OPEN.equals(current.getAction())))
            a.setIntent(new Intent(a, LauncherActivity.class));
    }

    void lock() {
        unbindView();
        invalidateAccess();
    }

    void invalidateAccess() {
        chatNotice.clear();
        verified = null;
        features = null;
        checking = null;
        unread = -1;
        updateEntries();
    }

    void clearForSignOut() { lock(); discardPending(); }

    void renderLocked(LinearLayout parent) {
        if (ptt != null && a.api != null && a.api.signedIn()) ptt.renderActiveControls(parent);
    }

    void close() {
        worker.shutdownNow();
        lock();
    }
}
