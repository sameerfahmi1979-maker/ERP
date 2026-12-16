package net.algt.mobiledms;

import org.junit.Test;

import static org.junit.Assert.*;

public final class HrQuickAccessTest {
    @Test public void attendanceRequiresPersonalLinkOrSupervisorGrant() {
        assertEquals(HrRules.Attendance.NONE, HrRules.attendance(false, 9, true, false));
        assertEquals(HrRules.Attendance.NONE, HrRules.attendance(true, 0, true, false));
        assertEquals(HrRules.Attendance.NONE, HrRules.attendance(true, 9, false, false));
        assertEquals(HrRules.Attendance.ROSTER, HrRules.attendance(false, 0, false, true));
        assertEquals(HrRules.Attendance.ROSTER, HrRules.attendance(true, 9, false, true));
        assertEquals(HrRules.Attendance.PERSONAL, HrRules.attendance(true, 9, true, true));
    }

    @Test public void decisionRequiresTheExactGrantEvenOnReplay() {
        assertFalse(HrRules.mayDecide("approve",false,true));
        assertFalse(HrRules.mayDecide("reject",true,false));
        assertFalse(HrRules.mayDecide("review",true,true));
        assertFalse(HrRules.mayDecide("approve",false,false));
        assertTrue(HrRules.mayDecide("approve",true,false));
        assertTrue(HrRules.mayDecide("reject",false,true));
    }
}
