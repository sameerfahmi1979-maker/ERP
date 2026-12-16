package net.algt.mobiledms;

import org.junit.Test;
import java.io.IOException;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

public final class ChatPilotRefreshTest {
    @Test public void manualChatSkipsUnsolicitedHistoryAndAttachmentRequests() {
        assertFalse(ChatWorkspace.allowChatPrefetch(true));
        assertTrue(ChatWorkspace.allowChatPrefetch(false));
    }

    @Test public void onlyExactResponseOrBudgetLimitsHoldAutomaticThreadRefresh() {
        assertTrue(ChatWorkspace.holdAutomaticPolling(413, "response_size_limit"));
        assertTrue(ChatWorkspace.holdAutomaticPolling(503, "budget_limit_reached"));
        assertFalse(ChatWorkspace.holdAutomaticPolling(413, "size_limit"));
        assertFalse(ChatWorkspace.holdAutomaticPolling(503, "temporarily_unavailable"));
        assertFalse(ChatWorkspace.holdAutomaticPolling(429, "rate_limited"));
        assertFalse(ChatWorkspace.holdAutomaticPolling(403, "permission_denied"));
    }

    @Test public void idlePilotHasNoNetworkTimers() {
        assertEquals(0, ChatWorkspace.pollDelay(true, 12_000));
        assertEquals(0, ChatWorkspace.pollDelay(true, 20_000));
        assertEquals(12_000, ChatWorkspace.pollDelay(false, 12_000));
        assertEquals(20_000, ChatWorkspace.pollDelay(false, 20_000));
    }

    @Test public void aSuccessfulDeliberateVisitCanRunAtMostTwoProbes() {
        ChatWorkspace.InteractiveRefresh refresh = new ChatWorkspace.InteractiveRefresh();
        long ticket = refresh.arm();
        assertFalse(refresh.begin(ticket, 2));
        assertTrue(refresh.begin(ticket, 1));
        assertFalse(refresh.begin(ticket, 1));
        assertFalse(refresh.begin(ticket, 2));
        refresh.complete(ticket, 1);
        assertTrue(refresh.begin(ticket, 2));
        refresh.complete(ticket, 2);
        assertFalse(refresh.begin(ticket, 1));
        assertFalse(refresh.begin(ticket, 2));
    }

    @Test public void cancelAndRearmDoNotReviveThePreviousProbe() {
        ChatWorkspace.InteractiveRefresh refresh = new ChatWorkspace.InteractiveRefresh();
        long old = refresh.arm();
        assertTrue(refresh.begin(old, 1));
        refresh.cancel();
        long current = refresh.arm();
        refresh.complete(old, 1);
        assertFalse(refresh.current(old));
        assertFalse(refresh.begin(old, 2));
        assertFalse(refresh.begin(current, 2));
        assertTrue(refresh.begin(current, 1));
    }

    @Test public void abbreviatedResponsesMustHaveAnExactDecimalRevision() throws Exception {
        assertEquals(0, ChatWorkspace.pilotChangeSeq("0"));
        assertEquals(Long.MAX_VALUE, ChatWorkspace.pilotChangeSeq("9223372036854775807"));
        assertThrows(IOException.class, () -> ChatWorkspace.pilotChangeSeq("9223372036854775808"));
        assertThrows(IOException.class, () -> ChatWorkspace.pilotChangeSeq("01"));
        assertThrows(IOException.class, () -> ChatWorkspace.pilotChangeSeq("1.0"));
        assertTrue(ChatWorkspace.validPilotChange(1, 2, true));
        assertTrue(ChatWorkspace.validPilotChange(1, 1, false));
        assertFalse(ChatWorkspace.validPilotChange(1, 1, true));
        assertFalse(ChatWorkspace.validPilotChange(2, 1, true));
        assertFalse(ChatWorkspace.validPilotChange(1, 2, false));
    }

    @Test public void scopedCacheRevocationRequiresExactAuthorizationDenial() {
        assertTrue(ChatWorkspace.interactiveAuthorityDenied(401, "unauthenticated"));
        assertTrue(ChatWorkspace.interactiveAuthorityDenied(403, "permission_denied"));
        assertTrue(ChatWorkspace.interactiveAuthorityDenied(404, "unavailable"));
        assertFalse(ChatWorkspace.interactiveAuthorityDenied(404, ""));
        assertFalse(ChatWorkspace.interactiveAuthorityDenied(409, "conflict"));
        assertFalse(ChatWorkspace.interactiveAuthorityDenied(413, "response_size_limit"));
        assertFalse(ChatWorkspace.interactiveAuthorityDenied(503, "budget_limit_reached"));
        assertFalse(ChatWorkspace.interactiveAuthorityDenied(503, "temporarily_unavailable"));
    }

    @Test public void coalescesForegroundAndReconnectWithoutSwallowingManualRefresh() {
        ChatWorkspace.PilotRefresh refresh = new ChatWorkspace.PilotRefresh();
        assertTrue(refresh.begin(100, true, false));
        assertFalse(refresh.begin(101, true, true));
        refresh.complete(true, true);
        assertFalse(refresh.begin(200, true, true));
        assertTrue(refresh.begin(201, true, false));
        refresh.complete(true, true);
        refresh.suspend();
        assertTrue(refresh.begin(202, true, true));
    }

    @Test public void rowsExpireLocallyWithoutLosingApprovedOfflineAccess() {
        ChatWorkspace.PilotRefresh refresh = new ChatWorkspace.PilotRefresh();
        assertTrue(refresh.begin(100, true, false));
        refresh.complete(true, true);
        assertTrue(refresh.visible(60_099, true));
        assertFalse(refresh.visible(60_100, true));
        assertTrue(refresh.visible(60_100, false));
        assertTrue(refresh.begin(60_100, true, false));
        refresh.complete(false, true);
        assertFalse(refresh.visible(60_101, true));
        assertFalse(refresh.visible(60_101, false));
    }

    @Test public void offlineHistoryCannotBeReusedOnReconnect() {
        ChatWorkspace.PilotRefresh refresh = new ChatWorkspace.PilotRefresh();
        assertTrue(refresh.begin(100, false, true));
        refresh.complete(true, false);
        assertTrue(refresh.visible(101, false));
        assertFalse(refresh.visible(101, true));
        assertTrue(refresh.begin(101, true, true));
    }

    @Test public void reconnectAfterAnOfflineCacheMissStillGetsAFreshAttempt() {
        ChatWorkspace.PilotRefresh refresh = new ChatWorkspace.PilotRefresh();
        assertTrue(refresh.begin(100, false, true));
        assertFalse(refresh.begin(101, true, true));
        refresh.complete(false, false);
        assertTrue(refresh.begin(102, true, true));
        assertFalse(refresh.visible(103, true));
    }

    @Test public void presenceDoesNotRetryOnEveryKeystrokeOrDuplicateTap() {
        ChatWorkspace.PilotRefresh refresh = new ChatWorkspace.PilotRefresh();
        assertTrue(refresh.beginActivity(100));
        assertFalse(refresh.beginActivity(200));
        refresh.suspend();
        assertFalse(refresh.beginActivity(30_099));
        assertTrue(refresh.beginActivity(30_100));
    }
}
