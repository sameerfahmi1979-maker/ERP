package net.algt.mobiledms;

import android.content.res.ColorStateList;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.os.Build;
import android.text.TextUtils;
import android.view.Gravity;
import android.view.View;
import android.widget.*;

/** The chat list and thread use the same type, spacing and icon vocabulary as V3 Home. */
final class ChatViews {
    static final int NAVY=0xff142744, SLATE=0xff51637a, BLUE=0xff1260af, YELLOW=0xffffc928,
        MIST=0xffe0edfb, PAPER=0xffffffff, RULE=0xffdbe4ef;
    private final LauncherActivity a;
    ChatViews(LauncherActivity activity){a=activity;}

    GradientDrawable shape(int color,int radius){
        GradientDrawable d=new GradientDrawable();
        d.setColor(color);
        d.setCornerRadius(a.dp(radius));
        return d;
    }

    void tap(View v,Runnable action){
        v.setOnClickListener(ignored->action.run());
        v.setFocusable(true);
        v.setForeground(new RippleDrawable(ColorStateList.valueOf(0x19045090),null,shape(PAPER,18)));
    }

    LinearLayout bar(){
        LinearLayout bar=new LinearLayout(a);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        return bar;
    }

    void flex(LinearLayout parent,View child){
        parent.addView(child,new LinearLayout.LayoutParams(0,-2,1));
    }

    TextView shortText(String value,int size,int color,boolean bold){
        TextView t=a.text(value,size,color,bold);
        t.setMaxLines(1);
        t.setEllipsize(TextUtils.TruncateAt.END);
        return t;
    }

    void heading(LinearLayout bar,String title){
        TextView tv=a.text(title,24,NAVY,true);
        if(Build.VERSION.SDK_INT>=28)tv.setAccessibilityHeading(true);
        flex(bar,tv);
    }

    ImageView icon(LinearLayout bar,String name,String label,boolean prominent,Runnable click){
        ImageView v=V3Icons.view(a,name,23,NAVY);
        v.setScaleType(ImageView.ScaleType.FIT_CENTER);
        v.setPadding(a.dp(12),a.dp(12),a.dp(12),a.dp(12));
        v.setContentDescription(label);
        v.setTooltipText(label);
        v.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_YES);
        if(prominent)v.setBackground(shape(YELLOW,24));
        tap(v,click);
        bar.addView(v,new LinearLayout.LayoutParams(a.dp(48),a.dp(48)));
        return v;
    }

    ImageView avatar(LinearLayout row,String title,boolean group,int dp){
        FrameLayout stack=new FrameLayout(a);
        stack.setBackground(shape(group?0xffffefc4:MIST,dp));
        stack.setClipToOutline(true);
        stack.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
        TextView initials=shortText(ChatDisplay.initials(title),16,NAVY,true);
        initials.setGravity(Gravity.CENTER);
        stack.addView(initials,new FrameLayout.LayoutParams(-1,-1));
        ImageView picture=new ImageView(a);
        picture.setScaleType(ImageView.ScaleType.CENTER_CROP);
        stack.addView(picture,new FrameLayout.LayoutParams(-1,-1));
        LinearLayout.LayoutParams lp=new LinearLayout.LayoutParams(a.dp(dp),a.dp(dp));
        lp.setMarginEnd(a.dp(12));
        row.addView(stack,lp);
        return picture;
    }

    ImageView row(LinearLayout parent,String title,String preview,String time,int unread,boolean group,Runnable action){
        if(parent.getChildCount()>0){
            View rule=new View(a);
            rule.setBackgroundColor(RULE);
            LinearLayout.LayoutParams lp=new LinearLayout.LayoutParams(-1,Math.max(1,a.dp(.6f)));
            lp.setMarginStart(a.dp(68));
            parent.addView(rule,lp);
        }
        LinearLayout row=bar();
        row.setPadding(a.dp(10),a.dp(13),a.dp(10),a.dp(13));
        ImageView image=avatar(row,title,group,46);
        LinearLayout name=a.column();
        name.addView(shortText(title,17,NAVY,true));
        if(!preview.isEmpty())a.add(name,shortText(preview,14,unread>0?NAVY:SLATE,unread>0),3);
        flex(row,name);
        LinearLayout aside=a.column();
        aside.setGravity(Gravity.END);
        aside.setPaddingRelative(a.dp(6),0,0,0);
        if(!time.isEmpty())aside.addView(a.text(time,12,unread>0?BLUE:SLATE,unread>0));
        if(unread>0){
            TextView badge=a.text(unread>99?"99+":Integer.toString(unread),12,PAPER,true);
            badge.setContentDescription(unread+" unread");
            badge.setPadding(a.dp(6),a.dp(2),a.dp(6),a.dp(2));
            badge.setMinWidth(a.dp(22));
            badge.setGravity(Gravity.CENTER);
            badge.setBackground(shape(BLUE,18));
            LinearLayout.LayoutParams lp=new LinearLayout.LayoutParams(-2,-2);
            lp.topMargin=a.dp(3);
            aside.addView(badge,lp);
        }
        row.addView(aside,new LinearLayout.LayoutParams(-2,-2));
        tap(row,action);
        a.add(parent,row,0);
        return image;
    }

    LinearLayout bubble(LinearLayout rows,boolean mine,boolean highlight,Runnable menu){
        LinearLayout line=bar();
        line.setGravity(mine?Gravity.END:Gravity.START);
        line.setPaddingRelative(a.dp(mine?30:0),a.dp(3),a.dp(mine?0:30),a.dp(3));
        LinearLayout box=a.column();
        box.setPadding(a.dp(12),a.dp(8),a.dp(12),a.dp(8));
        GradientDrawable bg=shape(mine?0xffdcecff:PAPER,16);
        bg.setStroke(a.dp(highlight?2:1),highlight?YELLOW:mine?0xffcfe2fb:RULE);
        box.setBackground(bg);
        if(menu!=null){
            box.setFocusable(true);
            box.setOnLongClickListener(v->{menu.run();return true;});
        }
        line.addView(box,new LinearLayout.LayoutParams(-2,-2));
        a.add(rows,line,0);
        return box;
    }

    void caption(LinearLayout bubble,String label,int color,boolean bold){
        TextView t=a.text(label,13,color,bold);
        t.setMaxLines(2);
        t.setEllipsize(TextUtils.TruncateAt.END);
        bubble.addView(t);
    }

    void file(LinearLayout box,String title,Runnable click){
        LinearLayout chip=bar();
        chip.setMinimumHeight(a.dp(48));
        chip.addView(V3Icons.view(a,"attach",20,BLUE),new LinearLayout.LayoutParams(a.dp(24),a.dp(24)));
        TextView label=a.text(title,15,NAVY,true);
        label.setPaddingRelative(a.dp(6),0,0,0);
        chip.addView(label,new LinearLayout.LayoutParams(-2,-2));
        tap(chip,click);
        box.addView(chip);
    }
}
