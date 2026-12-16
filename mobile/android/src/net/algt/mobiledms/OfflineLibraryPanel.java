package net.algt.mobiledms;

import android.text.Editable;
import android.text.InputFilter;
import android.text.InputType;
import android.text.TextWatcher;
import android.text.format.DateFormat;
import android.text.format.Formatter;
import android.view.Gravity;
import android.view.View;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.function.BiConsumer;
import java.util.function.Consumer;

import static net.algt.mobiledms.ErpApi.str;
import static net.algt.mobiledms.LauncherActivity.first;
import static net.algt.mobiledms.LauncherActivity.join;

/** A live local search over the already-authorized display rows of one account.
 * Closing this page cancels its expiry callback and removes its refresh reference. */
final class OfflineLibraryPanel {
    private final LauncherActivity a;
    private final LinearLayout page;
    private final OfflineOrigin.Library original;
    private final EditText search;
    private final String owner;
    private final long generation;
    private final BiConsumer<OfflineOrigin.Library,Boolean> reload;
    private final Runnable expiry = ()->refresh(null);
    private Boolean retryVerified;
    private final Runnable retry = ()->refresh(retryVerified);
    private long earliest=Long.MAX_VALUE;

    OfflineLibraryPanel(LauncherActivity a, OfflineOrigin.Library library, boolean single,
                        String owner, long generation, BiConsumer<OfflineOrigin.Library,Boolean> reload) {
        this.a=a;
        page=a.content;
        original=library;
        this.owner=owner;
        this.generation=generation;
        this.reload=reload;
        if(single) {
            search=null;
            return;
        }
        LinearLayout bar=a.row(page);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.addView(V3Icons.view(a,"search",22,a.getColor(R.color.erp_text_secondary)));
        search=a.editText();
        search.setSingleLine(true);
        search.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        search.setFilters(new InputFilter[]{new InputFilter.LengthFilter(200)});
        search.setHint("Search saved documents");
        search.setTextSize(16);
        search.setMinHeight(a.dp(48));
        search.setText(library.query);
        search.setImeOptions(android.view.inputmethod.EditorInfo.IME_ACTION_DONE);
        LinearLayout.LayoutParams params=new LinearLayout.LayoutParams(0,-2,1);
        params.setMarginStart(a.dp(8));
        bar.addView(search,params);
    }

    OfflineOrigin.Library library() {
        return search==null ? original : original.origin.search(a.value(search));
    }

    boolean current() {
        return page==a.content && a.at(MobileRoute.Id.OFFLINE)
            && generation==LocalSecurity.generation(a) && owner.equals(LocalSecurity.currentAccount(a))
            && LocalSecurity.unlocked(a) && a.onlineForeground();
    }

    void onDetach(Runnable clear) {
        page.addOnAttachStateChangeListener(new View.OnAttachStateChangeListener() {
            @Override public void onViewAttachedToWindow(View view) {}
            @Override public void onViewDetachedFromWindow(View view) {
                view.removeCallbacks(expiry);
                view.removeCallbacks(retry);
                clear.run();
            }
        });
    }

    void refresh(Boolean verified) {
        if(!current()) return;
        page.removeCallbacks(retry);
        if(a.busy) {
            retryVerified=verified;
            page.postDelayed(retry,300);
        } else reload.accept(library(),verified);
    }

    void scheduleExpiry() {
        page.removeCallbacks(expiry);
        if(earliest!=Long.MAX_VALUE)
            page.postDelayed(expiry,Math.max(0,earliest-android.os.SystemClock.elapsedRealtime()));
    }

    void show(JSONArray rows, boolean verified, Consumer<JSONObject> preview,
              Consumer<JSONObject> remove) throws Exception {
        if(rows.length()==0) {
            if(search!=null) ((View)search.getParent()).setVisibility(View.GONE);
            a.subtitle(search==null ? "This saved copy expired or is no longer available."
                : "No saved copies. Tap the offline icon on a document to keep it here.");
            return;
        }
        a.subtitle(verified ? "Encrypted on this phone" : "Offline · Using saved access");
        ArrayList<LinearLayout> cards=new ArrayList<>();
        for(int i=0;i<rows.length();i++) {
            JSONObject item=rows.getJSONObject(i);
            boolean available=item.optBoolean("available");
            String label=first(str(item,"title"),str(item,"name"));
            String detail=str(item,"offlineStatus");
            if(available) {
                earliest=Math.min(earliest,item.optLong("validUntilElapsed",Long.MAX_VALUE));
                String until=item.optInt("days")==0 ? "Permanent" :
                    "Offline until "+DateFormat.format("dd MMM yyyy HH:mm",item.optLong("expiresAt"));
                String expiry=str(item,"expiry");
                detail=join(str(item,"documentNo"),Formatter.formatFileSize(a,item.optLong("size")),
                        expiry.isEmpty()?"":"Document expiry "+expiry)+"\n"+until;
                if(!verified) detail+="\nVerified "+DateFormat.format("dd MMM yyyy HH:mm",
                        item.optLong("serverAnchor",item.optLong("authorizedAt")));
            }
            LinearLayout card=a.card(label,detail,available ? () -> {
                if(current()) preview.accept(item);
            } : null);
            cards.add(card);
            LinearLayout buttons=a.row(card);
            buttons.setGravity(Gravity.END);
            buttons.setPadding(0,a.dp(8),0,0);
            if(verified && a.profile!=null && a.capability("view") && item.has("documentId")) {
                buttons.addView(V3Icons.button(a,"docs","Open in Docs · "+label,()->{
                    if(!a.busy && current()) {
                        OfflineOrigin.Library back=library();
                        a.document(item.optLong("documentId"),()->a.mobile().offline(back));
                    }
                }));
            }
            LinearLayout.LayoutParams end=new LinearLayout.LayoutParams(a.dp(48),a.dp(48));
            end.setMarginStart(a.dp(10));
            buttons.addView(V3Icons.button(a,"trash","Remove offline copy · "+label,()->{
                if(!a.busy && current()) remove.accept(item);
            }),end);
        }
        scheduleExpiry();
        if(search==null) return;
        TextView empty=a.text("No matching saved documents",16,a.getColor(R.color.erp_text_secondary),false);
        empty.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        a.add(page,empty,12);
        TextWatcher filter=new TextWatcher() {
            @Override public void beforeTextChanged(CharSequence s,int start,int count,int after) {}
            @Override public void onTextChanged(CharSequence s,int start,int before,int count) {}
            @Override public void afterTextChanged(Editable text) {
                int visible=0;
                String query=text.toString();
                for(int i=0;i<cards.size();i++) {
                    boolean match=OfflineDocuments.matches(rows.optJSONObject(i),query);
                    cards.get(i).setVisibility(match?View.VISIBLE:View.GONE);
                    if(match) visible++;
                }
                empty.setVisibility(visible==0 ? View.VISIBLE : View.GONE);
            }
        };
        filter.afterTextChanged(search.getText());
        search.addTextChangedListener(filter);
    }
}
