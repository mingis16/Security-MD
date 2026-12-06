/* GuardOps browser alerts (spec §14, Phase 7). Shows a notification for each push the worker sends,
 * and opens the right page when it is clicked. Emergencies (SOS, missed safety checks) stay on
 * screen until someone acts. */
self.addEventListener("push", (event) => {
  let data;
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { title: "GuardOps", body: event.data ? event.data.text() : "" };
  }
  const title = data.title || "GuardOps";
  event.waitUntil(
    self.registration.showNotification(title, {
      body: data.body || "",
      tag: data.emergency ? undefined : "guardops-alerts",
      renotify: !data.emergency,
      requireInteraction: !!data.emergency,
      vibrate: data.emergency ? [300, 100, 300, 100, 300] : undefined,
      data: {
        path: typeof data.path === "string" && data.path.startsWith("/") ? data.path : "/alerts",
      },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = new URL(event.notification.data?.path || "/alerts", self.location.origin).href;
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
      for (const c of list) {
        if (c.url.startsWith(self.location.origin) && "focus" in c) {
          c.navigate(url);
          return c.focus();
        }
      }
      return self.clients.openWindow(url);
    }),
  );
});
