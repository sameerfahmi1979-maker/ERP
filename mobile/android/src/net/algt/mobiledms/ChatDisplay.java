package net.algt.mobiledms;

import java.time.*;
import java.time.format.DateTimeFormatter;
import java.util.Locale;

/** Presentation only. No names, message previews or receipts are cached outside the conversation's owner. */
final class ChatDisplay {
    private ChatDisplay() {}

    static String initials(String name) {
        String[] parts=name.trim().split("\\s+");
        if(parts[0].isEmpty())return "?";
        StringBuilder out=new StringBuilder().appendCodePoint(parts[0].codePointAt(0));
        if(parts.length>1)out.appendCodePoint(parts[parts.length-1].codePointAt(0));
        return out.toString().toUpperCase(Locale.ROOT);
    }

    static boolean containsDocumentLink(String body){
        String normalized=body.toLowerCase(Locale.ROOT);
        return normalized.contains("/api/mobile/dms/shared#") || normalized.contains("algt-erp://dms/share/");
    }

    static String preview(String body,boolean deleted,boolean document,boolean attachment){
        if(deleted)return "Message deleted";
        if(document||containsDocumentLink(body))return "Protected document";
        String trimmed=body.trim();
        if(!trimmed.isEmpty()){
            int end=trimmed.offsetByCodePoints(0,Math.min(100,trimmed.codePointCount(0,trimmed.length())));
            return trimmed.substring(0,end).replaceAll("\\s+"," ");
        }
        return attachment?"Attachment":"";
    }

    static Instant instant(String timestamp){
        try{return Instant.parse(timestamp);}
        catch(DateTimeException invalid){return Instant.MIN;}
    }

    static String time(String timestamp,ZoneId zone,LocalDate today,Locale locale){
        Instant instant=instant(timestamp);
        if(Instant.MIN.equals(instant))return "";
        try{
            ZonedDateTime sent=instant.atZone(zone);
            LocalDate day=sent.toLocalDate();
            if(today.minusDays(1).equals(day))return "Yesterday";
            String format=day.equals(today)?"h:mm a":today.getYear()==day.getYear()?"d MMM":"d MMM yyyy";
            return DateTimeFormatter.ofPattern(format,locale).format(sent);
        }catch(DateTimeException invalid){return "";}
    }
    static String time(String timestamp){
        return time(timestamp,ZoneId.systemDefault(),LocalDate.now(),Locale.getDefault());
    }

    static boolean read(String seq,String readThrough){
        return ChatRules.profile(seq)&&ChatRules.profile(readThrough)&&Long.parseLong(seq)<=Long.parseLong(readThrough);
    }
}
