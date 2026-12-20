const CACHE_NAME = "auraus-web-v10";
const ASSETS = ["./","./index.html","./manifest.webmanifest","./assets/icon-192.png","./assets/icon-512.png"];
self.addEventListener("install",event=>event.waitUntil(caches.open(CACHE_NAME).then(c=>c.addAll(ASSETS))));
self.addEventListener("activate",event=>event.waitUntil(caches.keys().then(keys=>Promise.all(keys.filter(k=>k!==CACHE_NAME).map(k=>caches.delete(k))))));
self.addEventListener("fetch",event=>{
  const url=new URL(event.request.url);
  if(url.origin!==location.origin || event.request.method!=="GET") return;
  // Always check the network first for the page so new website versions appear immediately.
  if(event.request.mode==="navigate" || url.pathname.endsWith("/index.html") || url.pathname==="/") {
    event.respondWith(fetch(event.request).then(response=>{
      const copy=response.clone();
      caches.open(CACHE_NAME).then(cache=>cache.put(event.request,copy));
      return response;
    }).catch(()=>caches.match(event.request).then(cached=>cached||caches.match("./index.html"))));
    return;
  }
  event.respondWith(caches.match(event.request).then(cached=>cached||fetch(event.request).then(response=>{
    const copy=response.clone();
    caches.open(CACHE_NAME).then(cache=>cache.put(event.request,copy));
    return response;
  })));
});
self.addEventListener("notificationclick",event=>{
  event.notification.close();
  if(event.action==="mute") {
    event.waitUntil((async()=>{
      const city=event.notification.data?.city;
      const minutes=Number(event.notification.data?.muteMinutes)||60;
      const req=indexedDB.open("auraus-web-state",1);
      const db=await new Promise((resolve,reject)=>{
        req.onupgradeneeded=()=>req.result.createObjectStore("state");
        req.onsuccess=()=>resolve(req.result); req.onerror=()=>reject(req.error);
      });
      await new Promise(resolve=>{
        const tx=db.transaction("state","readwrite");
        tx.objectStore("state").put(Date.now()+minutes*60000,city+":muted-until");
        tx.oncomplete=resolve; tx.onerror=resolve;
      });
      const clientsList=await self.clients.matchAll({type:"window",includeUncontrolled:true});
      clientsList.forEach(c=>c.postMessage({type:"MUTED",city,minutes}));
    })());
  } else {
    event.waitUntil(self.clients.matchAll({type:"window",includeUncontrolled:true}).then(list=>{
      if(list.length) return list[0].focus();
      return self.clients.openWindow("./");
    }));
  }
});