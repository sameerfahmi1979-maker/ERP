package net.algt.mobiledms;

/** Selection and display only. ERP membership and the live lease still authorize each turn. */
final class PttRadioRules {
    private PttRadioRules() {}

    static boolean assigned(String id,String membership,String kind,boolean archived) {
        return ChatRules.uuid(id) && !archived && ("required".equals(membership) || "optional".equals(membership))
            && ("group".equals(kind) || "direct".equals(kind));
    }

    static String remembered(String account,long session,String previous,long login,String id) {
        return account!=null && !account.isEmpty() && account.equals(previous) && session==login && ChatRules.uuid(id)
            ? id : "";
    }

    static boolean joinOnSelection(boolean selectedByUser,boolean required,boolean admitted,boolean available) {
        return selectedByUser && !required && !admitted && available;
    }

    static boolean occupied(String me,String speaker,long remaining) {
        return remaining>0 && ChatRules.profile(speaker) && !speaker.equals(me);
    }
}
