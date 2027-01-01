'use client';

/**
 * Cross-tab SSE leader election & BroadcastChannel relay for `/api/notifications/stream`.
 *
 * Why this exists:
 * Browsers enforce a strict 6-connection-per-origin limit on HTTP/1.1. Without cross-tab
 * coordination, opening 6 tabs of the same account fills all 6 connection slots with
 * persistent `/api/notifications/stream` EventSources and completely deadlocks every
 * subsequent `fetch()` (saves, comments, project loads, agent runs).
 *
 * With leader election:
 * - Exactly ONE tab per `(origin, userId)` holds the live `EventSource('/api/notifications/stream')`.
 * - Incoming notification & `notifications_sync` payloads are relayed in <1ms to all follower tabs
 *   over `BroadcastChannel`.
 * - Closing/unloading the leader tab broadcasts `leader_resign`, triggering fast deterministic
 *   failover to a surviving tab; silent tab crashes fail over via a 10s heartbeat watchdog.
 * - Falls back transparently to a direct `EventSource` if `BroadcastChannel` is unavailable.
 */

export interface NotificationStreamChannelLike {
  onmessage: ((ev: { data: unknown }) => void) | null;
  postMessage(message: unknown): void;
  close(): void;
}

export interface NotificationEventSourceLike {
  onmessage: ((ev: { data: string }) => void) | null;
  onerror?: ((ev: unknown) => void) | null;
  readyState?: number;
  close(): void;
}

export interface NotificationStreamCoordinatorOptions {
  userId: string;
  workspaceId?: string;
  onMessage: (rawData: string) => void;
  /** Injectable factories & timings for deterministic unit testing */
  createChannel?: (name: string) => NotificationStreamChannelLike | null;
  createEventSource?: (url: string) => NotificationEventSourceLike | null;
  tabId?: string;
  electionWaitMs?: number;
  heartbeatIntervalMs?: number;
  leaderTimeoutMs?: number;
  randomFn?: () => number;
}

type LeaderProtocolMessage =
  | { type: 'who_is_leader'; tabId: string }
  | { type: 'leader_alive'; leaderId: string; ts: number }
  | { type: 'leader_resign'; leaderId: string }
  | { type: 'sse_event'; leaderId: string; rawData: string };

const DEFAULT_ELECTION_WAIT_MS = 160;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 3_500;
const DEFAULT_LEADER_TIMEOUT_MS = 10_000;

export function subscribeSharedNotificationStream(
  opts: NotificationStreamCoordinatorOptions
): () => void {
  const userId = (opts.userId || '').trim();
  if (!userId) return () => {};

  const createEs =
    opts.createEventSource ??
    ((url: string): NotificationEventSourceLike | null => {
      if (typeof EventSource === 'undefined') return null;
      return new EventSource(url) as unknown as NotificationEventSourceLike;
    });

  const createCh =
    opts.createChannel ??
    ((name: string): NotificationStreamChannelLike | null => {
      if (typeof BroadcastChannel === 'undefined') return null;
      try {
        return new BroadcastChannel(name) as unknown as NotificationStreamChannelLike;
      } catch {
        return null;
      }
    });

  const randomFn = opts.randomFn ?? Math.random;
  const tabId =
    opts.tabId ||
    `t-${Date.now().toString(36)}-${Math.floor(randomFn() * 0xffffffff)
      .toString(36)
      .padStart(7, '0')}`;
  const electionWaitMs = opts.electionWaitMs ?? DEFAULT_ELECTION_WAIT_MS;
  const heartbeatIntervalMs = opts.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
  const leaderTimeoutMs = opts.leaderTimeoutMs ?? DEFAULT_LEADER_TIMEOUT_MS;

  const workspaceId = (opts.workspaceId || '').trim();
  const channelName = workspaceId
    ? `hidesign:notif-stream:v1:${userId}:${workspaceId}`
    : `hidesign:notif-stream:v1:${userId}`;
  const streamUrl = workspaceId
    ? `/api/notifications/stream?ws=${encodeURIComponent(workspaceId)}`
    : '/api/notifications/stream';
  const channel = createCh(channelName);

  // Fallback when BroadcastChannel is unsupported (e.g. older embedded WebViews): direct EventSource
  if (!channel) {
    const directEs = createEs(streamUrl);
    if (!directEs) return () => {};
    directEs.onmessage = (ev) => {
      opts.onMessage(ev.data);
    };
    return () => {
      directEs.close();
    };
  }

  let disposed = false;
  let isLeader = false;
  let activeLeaderId: string | null = null;
  let lastLeaderBeatAt = 0;
  let errorStreak = 0;
  let es: NotificationEventSourceLike | null = null;
  let electionTimer: ReturnType<typeof setTimeout> | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let watchdogTimer: ReturnType<typeof setInterval> | null = null;

  const post = (msg: LeaderProtocolMessage) => {
    if (disposed) return;
    try {
      channel.postMessage(msg);
    } catch {
      // ignore closed channel races
    }
  };

  const clearElectionTimer = () => {
    if (electionTimer !== null) {
      clearTimeout(electionTimer);
      electionTimer = null;
    }
  };

  const stopLeaderResources = (broadcastResign: boolean) => {
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (es) {
      try {
        es.close();
      } catch {
        // ignore
      }
      es = null;
    }
    const wasLeader = isLeader;
    isLeader = false;
    if (wasLeader && activeLeaderId === tabId) {
      activeLeaderId = null;
    }
    if (wasLeader && broadcastResign) {
      post({ type: 'leader_resign', leaderId: tabId });
    }
  };

  const becomeLeader = () => {
    if (disposed || isLeader) return;
    clearElectionTimer();
    isLeader = true;
    activeLeaderId = tabId;
    lastLeaderBeatAt = Date.now();

    const nextEs = createEs(streamUrl);
    es = nextEs;
    if (nextEs) {
      nextEs.onmessage = (ev) => {
        if (disposed || es !== nextEs) return;
        errorStreak = 0;
        post({ type: 'sse_event', leaderId: tabId, rawData: ev.data });
        opts.onMessage(ev.data);
      };
      nextEs.onerror = () => {
        if (disposed || es !== nextEs) return;
        // Transient EventSource auto-reconnect (`readyState === 0` CONNECTING) stays leader;
        // permanently closed EventSource (`readyState === 2` CLOSED, e.g. HTTP 401/403/5xx)
        // must resign immediately so surviving tabs can fail over without zombie lockout.
        if (typeof nextEs.readyState === 'number' && nextEs.readyState !== 2) {
          return;
        }
        stopLeaderResources(true);
        const backoffMs = Math.min(
          15_000,
          Math.max(electionWaitMs * 2, Math.floor(1_500 * Math.pow(2, errorStreak)))
        );
        errorStreak = Math.min(errorStreak + 1, 4);
        scheduleElection(backoffMs);
      };
    }

    post({ type: 'leader_alive', leaderId: tabId, ts: Date.now() });
    heartbeatTimer = setInterval(() => {
      if (disposed || !isLeader) return;
      post({ type: 'leader_alive', leaderId: tabId, ts: Date.now() });
    }, heartbeatIntervalMs);
  };

  const scheduleElection = (baseWaitMs: number) => {
    if (disposed || isLeader) return;
    clearElectionTimer();
    const jitter = Math.floor(randomFn() * Math.max(10, Math.floor(baseWaitMs * 0.4)));
    electionTimer = setTimeout(() => {
      electionTimer = null;
      if (disposed || isLeader) return;
      if (activeLeaderId && Date.now() - lastLeaderBeatAt < leaderTimeoutMs) {
        return;
      }
      becomeLeader();
    }, baseWaitMs + jitter);
  };

  channel.onmessage = (ev) => {
    if (disposed) return;
    const msg = ev?.data as LeaderProtocolMessage | null | undefined;
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'who_is_leader') {
      if (isLeader) {
        post({ type: 'leader_alive', leaderId: tabId, ts: Date.now() });
      }
      return;
    }

    if (msg.type === 'leader_alive') {
      if (msg.leaderId === tabId) return;
      if (isLeader) {
        // Deterministic split-brain resolution: lexicographically smaller tabId stays leader
        if (msg.leaderId < tabId) {
          stopLeaderResources(false);
          activeLeaderId = msg.leaderId;
          lastLeaderBeatAt = Date.now();
        } else {
          // Reassert our lower tabId so the higher tabId yields cleanly
          post({ type: 'leader_alive', leaderId: tabId, ts: Date.now() });
        }
        return;
      }
      activeLeaderId = msg.leaderId;
      lastLeaderBeatAt = Date.now();
      clearElectionTimer();
      return;
    }

    if (msg.type === 'leader_resign') {
      if (msg.leaderId === activeLeaderId) {
        activeLeaderId = null;
        lastLeaderBeatAt = 0;
        if (!isLeader) {
          scheduleElection(Math.max(20, Math.floor(electionWaitMs * 0.35)));
        }
      }
      return;
    }

    if (msg.type === 'sse_event') {
      if (msg.leaderId === tabId) return;
      activeLeaderId = msg.leaderId;
      lastLeaderBeatAt = Date.now();
      if (typeof msg.rawData === 'string') {
        opts.onMessage(msg.rawData);
      }
    }
  };

  // Watchdog for silent leader crashes (tab killed without pagehide)
  watchdogTimer = setInterval(() => {
    if (disposed || isLeader) return;
    if (!activeLeaderId || Date.now() - lastLeaderBeatAt >= leaderTimeoutMs) {
      activeLeaderId = null;
      scheduleElection(Math.max(30, Math.floor(electionWaitMs * 0.5)));
    }
  }, Math.max(500, Math.floor(leaderTimeoutMs * 0.4)));

  // Resign cleanly when the browser tab unloads or enters bfcache (never on cancellable
  // `beforeunload` prompts), and immediately re-probe leadership if restored from bfcache.
  const handlePageHide = () => {
    if (isLeader) {
      stopLeaderResources(true);
    }
  };
  const handlePageShow = (ev: Event) => {
    const persisted = Boolean((ev as PageTransitionEvent)?.persisted);
    if (!persisted || disposed || isLeader) return;
    activeLeaderId = null;
    lastLeaderBeatAt = 0;
    post({ type: 'who_is_leader', tabId });
    scheduleElection(Math.max(30, Math.floor(electionWaitMs * 0.5)));
  };
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('pagehide', handlePageHide);
    window.addEventListener('pageshow', handlePageShow);
  }

  // Probe existing tabs first; if no leader responds quickly, elect ourselves
  post({ type: 'who_is_leader', tabId });
  scheduleElection(electionWaitMs);

  return () => {
    if (disposed) return;
    // Broadcast `leader_resign` BEFORE marking disposed / closing BroadcastChannel so
    // surviving follower tabs trigger instant failover instead of waiting for watchdog timeout!
    stopLeaderResources(true);
    disposed = true;
    clearElectionTimer();
    if (watchdogTimer !== null) {
      clearInterval(watchdogTimer);
      watchdogTimer = null;
    }
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('pagehide', handlePageHide);
      window.removeEventListener('pageshow', handlePageShow);
    }
    try {
      channel.close();
    } catch {
      // ignore
    }
  };
}
