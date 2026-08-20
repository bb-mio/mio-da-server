// Real-time community notification listener (Pusher).
//
// There is NO outbound webhook for comments — the platform's webhook catalog is
// 26 events (audience/file/folder/hub/segment) and nothing discussion-shaped. But
// App\Events\Hub\HubNotificationCreated broadcasts every hub notification
// ("replied to your comment!", "mentioned you") over Pusher on the channel
// `hub.{hubId}.audience.{audienceId}`, and broadcastOn() returns a plain string,
// so it is a PUBLIC channel — subscribable with only the client app key, no
// /broadcasting/auth handshake and no per-person login. Verified live.
//
// The payload is a NotificationResource: { id, event_type, body, action_url,
// created_by, target_type, target_id, ... } — the same shape GET /notifications
// returns. communityWatch.classifyNotification turns it into an alert.
//
// This is the primary signal; pollCommunityWatchOnce in index.js is the backstop
// that catches anything missed while the socket was down.

const WebSocket = require("ws");

const EVENT_SUFFIX = "HubNotificationCreated";
const MAX_BACKOFF_MS = 60000;

function createCommunityListener({ key, cluster, hubId, audienceIds, onNotification, log = console.log } = {}) {
  key = key || process.env.PUSHER_APP_KEY;
  cluster = cluster || process.env.PUSHER_APP_CLUSTER || "us2";
  hubId = hubId || process.env.COMMUNITY_HUB_ID;
  const channels = (audienceIds || []).map((a) => `hub.${hubId}.audience.${a}`);

  let ws = null, closed = false, backoff = 1000, activityTimer = null;

  const channelAudience = (channel) => {
    const m = String(channel || "").match(/\.audience\.(\d+)$/);
    return m ? m[1] : null;
  };

  function connect() {
    if (closed) return;
    const url = `wss://ws-${cluster}.pusher.com/app/${key}?protocol=7&client=mio-da&version=1.0`;
    ws = new WebSocket(url);

    ws.on("open", () => { backoff = 1000; });

    ws.on("message", (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }

      if (msg.event === "pusher:connection_established") {
        for (const c of channels) ws.send(JSON.stringify({ event: "pusher:subscribe", data: { channel: c } }));
        log(`community listener connected (${channels.length} channel(s) on hub ${hubId})`);
        // Pusher closes an idle socket after activity_timeout; keep it warm.
        let timeout = 120;
        try { timeout = JSON.parse(msg.data).activity_timeout || 120; } catch {}
        clearInterval(activityTimer);
        activityTimer = setInterval(() => {
          if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ event: "pusher:ping", data: {} }));
        }, Math.max(30, timeout - 30) * 1000);
        return;
      }
      if (msg.event === "pusher:ping") { ws.send(JSON.stringify({ event: "pusher:pong", data: {} })); return; }
      if (!msg.event || msg.event.startsWith("pusher")) return;

      if (msg.event.endsWith(EVENT_SUFFIX)) {
        let data = msg.data;
        try { if (typeof data === "string") data = JSON.parse(data); } catch { return; }
        const audienceId = channelAudience(msg.channel);
        Promise.resolve(onNotification && onNotification(data, audienceId))
          .catch((e) => log("community listener handler error:", e.message));
      }
    });

    const reconnect = (why) => {
      clearInterval(activityTimer);
      if (closed) return;
      log(`community listener ${why}; reconnecting in ${Math.round(backoff / 1000)}s`);
      setTimeout(connect, backoff);
      backoff = Math.min(MAX_BACKOFF_MS, backoff * 2);
    };
    ws.on("close", () => reconnect("disconnected"));
    ws.on("error", (e) => { try { ws.close(); } catch {} reconnect(`error (${e.message})`); });
  }

  return {
    start() { if (!key || !hubId || !channels.length) { log("community listener not started (missing PUSHER_APP_KEY / COMMUNITY_HUB_ID / watch map)"); return false; } connect(); return true; },
    stop() { closed = true; clearInterval(activityTimer); try { ws && ws.close(); } catch {} },
    channels,
  };
}

module.exports = { createCommunityListener };
