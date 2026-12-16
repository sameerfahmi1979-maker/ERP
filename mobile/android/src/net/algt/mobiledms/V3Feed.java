package net.algt.mobiledms;

import android.widget.Toast;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.IOException;
import java.util.HashSet;
import java.util.UUID;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import static net.algt.mobiledms.ErpApi.object;

/** All reads and decisions belong to the signed-in, foreground visit.
 * A page cursor never identifies a user. No credentials or task details are persisted. */
final class V3Feed {
    private V3Feed() {}
    // Refreshing Today must never queue a tap behind the full ERP review list.
    // Replace only queued Home reads. Mutations always use the original one-shot path.
    private static final ThreadPoolExecutor HOME = new ThreadPoolExecutor(1, 2, 15, TimeUnit.SECONDS,
        new ArrayBlockingQueue<>(1), new ThreadPoolExecutor.DiscardOldestPolicy());

    static JSONObject notifications(ErpApi api, JSONObject body, BooleanSupplier allowed) throws Exception {
        return api.work(body, allowed);
    }

    static void load(LauncherActivity a, boolean home, Consumer<JSONObject> success, Runnable failed) {
        read(a, home, null, success, failed);
    }

    static void more(LauncherActivity a, JSONObject previous, Consumer<JSONObject> success, Runnable failed) {
        read(a, false, previous, success, failed);
    }

    private static void read(LauncherActivity a, boolean home, JSONObject previous,
                             Consumer<JSONObject> success, Runnable failed) {
        int page = previous == null ? 1 : previous.optInt("page", 0) + 1;
        JSONObject query = object("op","feed","home",home,"page",page);
        if (previous != null) {
            if (!previous.optBoolean("more") || page < 2 || page > 100000) { failed.run(); return; }
            try { query.put("after", previous.getJSONObject("after")); }
            catch (org.json.JSONException malformed) { failed.run(); return; }
        }
        DmsWorkspace.Work<JSONObject> fetch = visit -> {
            JSONObject data = visit.api.work(query, visit::visible);
            if (data.optInt("version") != 3 || data.optInt("page") != page ||
                    data.optJSONArray("items") == null || data.optJSONArray("warnings") == null ||
                    data.optString("accessRevision","").isEmpty()) throw new IOException("Refresh your work.");
            return data;
        };
        if (home) {
            DmsWorkspace.Ticket visit = a.dms.current;
            if (visit == null || !visit.visible()) return;
            HOME.execute(() -> {
                try {
                    visit.require();
                    JSONObject data = fetch.get(visit);
                    a.runOnUiThread(() -> {
                        if (visit.visible()) success.accept(data);
                    });
                } catch (Exception error) {
                    a.runOnUiThread(() -> {
                        if (a.dms.current != visit) return;
                        if (!visit.owns()) {
                            if (a.hrForeground()) a.resumeAccount();
                        } else if (visit.visible()) {
                            if (DmsWorkspace.accessDenied(error)) a.reconnect();
                            else failed.run();
                        }
                    });
                }
            });
            return;
        }
        a.dms.work("Checking your work", fetch, data -> {
            if (!admitPage(a.currentAccessRevision(data), previous == null ? null : previous.optString("accessRevision"),
                    data.optString("accessRevision"), a::reconnect)) return;
            if (previous != null) {
                data.put("items", combine(previous.getJSONArray("items"),data.getJSONArray("items"),true));
                data.put("warnings", combine(previous.getJSONArray("warnings"),data.getJSONArray("warnings"),false));
            }
            success.accept(data);
        }, error -> failed.run());
    }

    // Access drift invalidates the entire visit, including rows from earlier pages.
    // Reconnect replaces the screen synchronously, even if the profile read then fails.
    static boolean admitPage(boolean profileMatches, String previous, String incoming, Runnable reconnect) {
        if (profileMatches && (previous == null || previous.equals(incoming))) return true;
        reconnect.run();
        return false;
    }

    static JSONArray combine(JSONArray first, JSONArray next, boolean rows) throws org.json.JSONException {
        HashSet<String> seen = new HashSet<>();
        JSONArray out = new JSONArray();
        for (JSONArray array : new JSONArray[]{first,next}) {
            for (int i = 0; i < array.length(); i++) {
                // Keep conflicting copies so the Inbox can withhold that item and warn.
                String key = rows ? array.getJSONObject(i).toString() : array.getString(i);
                if (seen.add(key)) out.put(array.get(i));
            }
        }
        return out;
    }

    static void decide(LauncherActivity a, JSONObject row, String action, String reason, Runnable done) {
        JSONObject command = object("op","decide","id",row.optString("id"),
                "revision",row.optString("revision"),"action",action,"reason",reason,
                "operationId",UUID.randomUUID().toString());
        // One dispatch only. A lost receipt requires a fresh read before another decision.
        a.dms.work("Sending your decision", visit -> visit.api.work(command, visit::visible), data -> {
            String result = data.optString("status","");
            Toast.makeText(a, result.isEmpty() ? "Check the current decision in Inbox." : result,Toast.LENGTH_LONG).show();
            done.run();
        }, error -> {
            String message = error instanceof ErpApi.Rejected && ((ErpApi.Rejected) error).status == 409
                ? "This item changed. Check your Inbox."
                : "Decision unconfirmed. Check your Inbox before trying again.";
            Toast.makeText(a, message, Toast.LENGTH_LONG).show();
            done.run();
        });
    }
}
