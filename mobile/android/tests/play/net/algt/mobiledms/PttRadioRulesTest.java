package net.algt.mobiledms;

import org.junit.Test;
import static org.junit.Assert.*;

public class PttRadioRulesTest {
    private static final String CHANNEL = "ac683ac7-5709-424b-b15b-d63694650e87";

    @Test public void onlyActiveAssignmentsAppear() {
        assertTrue(PttRadioRules.assigned(CHANNEL,"required","group",false));
        assertTrue(PttRadioRules.assigned(CHANNEL,"optional","direct",false));
        assertFalse(PttRadioRules.assigned(CHANNEL,"","group",false));
        assertFalse(PttRadioRules.assigned(CHANNEL,"optional","group",true));
        assertFalse(PttRadioRules.assigned(CHANNEL,"invited","group",false));
        assertFalse(PttRadioRules.assigned(CHANNEL,"optional","other",false));
        assertFalse(PttRadioRules.assigned("broken","required","group",false));
    }

    @Test public void rememberedChannelBelongsToThisSignedInSession() {
        assertEquals(CHANNEL,PttRadioRules.remembered("abc",7,"abc",7,CHANNEL));
        assertEquals("",PttRadioRules.remembered("abc",7,"different",7,CHANNEL));
        assertEquals("",PttRadioRules.remembered("abc",7,"abc",8,CHANNEL));
        assertEquals("",PttRadioRules.remembered("",7,"",7,CHANNEL));
        assertEquals("",PttRadioRules.remembered("abc",7,"abc",7,"invalid"));
    }

    @Test public void openingNotificationOrReturningCannotSilentlyJoinAnOptionalChannel() {
        assertFalse(PttRadioRules.joinOnSelection(false,false,false,true));
        assertFalse(PttRadioRules.joinOnSelection(true,true,false,true));
        assertFalse(PttRadioRules.joinOnSelection(true,false,true,true));
        assertFalse(PttRadioRules.joinOnSelection(true,false,false,false));
        assertTrue(PttRadioRules.joinOnSelection(true,false,false,true));
    }

    @Test public void onlyAnUnexpiredOtherSpeakerOwnsTheFloor() {
        assertTrue(PttRadioRules.occupied("235","14",999L));
        assertFalse(PttRadioRules.occupied("235","235",999L));
        assertFalse(PttRadioRules.occupied("235","14",0L));
        assertFalse(PttRadioRules.occupied("235","",-1L));
    }

    @Test public void consentAndFreshAdmissionNeverFollowChannelSwitch() {
        PttState state=new PttState();
        state.select(CHANNEL,"First");
        state.status("live",100);
        assertTrue(state.canPress(true,true,200));
        assertFalse(state.canPress(true,true,9_000));
        state.select("edf8d939-3e04-47bb-8dcb-bbd0f19b7c6b","Second");
        assertFalse(state.canPress(true,true,210));
        state.status("waiting",220);
        assertFalse(state.canPress(true,true,230));
        state.status("live",250);
        assertFalse(state.canPress(false,true,270));
        assertFalse(state.canPress(true,false,270));
        assertTrue(state.canPress(true,true,270));
    }
}
