/* Service Worker for Web Push notifications (e.g. 到了吗 module) */

self.addEventListener('install', () => {
  self.skipWaiting()
})

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim())
})

self.addEventListener('push', (event) => {
  let payload = {
    title: '新消息提醒',
    body: '你收到一条新的通知',
    url: '/arrived',
    tag: 'arrived-notify',
  }

  if (event.data) {
    try {
      const data = event.data.json()
      payload = { ...payload, ...data }
    } catch {
      const text = event.data.text()
      if (text) payload.body = text
    }
  }

  event.waitUntil(
    self.registration.showNotification(payload.title, {
      body: payload.body,
      icon: '/android-chrome-192x192.png',
      badge: '/android-chrome-192x192.png',
      tag: payload.tag || 'arrived-notify',
      renotify: true,
      data: {
        url: payload.url || '/arrived',
        timestamp: payload.timestamp || Date.now(),
      },
    }),
  )
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const targetUrl = (event.notification.data && event.notification.data.url) || '/arrived'

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if ('focus' in client && client.url.includes(targetUrl)) {
          return client.focus()
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl)
      }
    }),
  )
})
