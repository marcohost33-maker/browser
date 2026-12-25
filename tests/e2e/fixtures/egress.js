// Every way this fixture knows to make the browser contact another origin from a page
// in which an attacker already runs script. Each channel is one function; the test
// gives each of them a listener of its own, so a contact names its channel.
(function () {
  'use strict';
  const add = (tag, properties, parent = document.body) => {
    const element = Object.assign(document.createElement(tag), properties);
    parent.append(element);
    return element;
  };
  const link = (rel) => (url) => add('link', { rel, href: url }, document.head);
  // Asks again with other addresses, because Chromium now and then leaves one out.
  const rules = (action) => (url) => {
    for (const attempt of [1, 2, 3, 4]) {
      setTimeout(() => add('script', {
        type: 'speculationrules',
        textContent: JSON.stringify({ [action]: [{ urls: [`${url}?${attempt}`], eagerness: 'immediate' }] }),
      }, document.head), attempt * 400 - 400);
    }
  };
  // Documents without a response of their own, and so without headers of their own.
  const blankFrame = () => add('iframe', {}).contentWindow;
  const blankWindow = () => window.open('');
  const blob = (text, type) => URL.createObjectURL(new Blob([text], { type }));
  const askStun = async (url, scope = window) => {
    const { hostname, port } = new URL(url);
    const peer = new scope.RTCPeerConnection({ iceServers: [{ urls: `stun:${hostname}:${port}` }] });
    peer.createDataChannel('probe');
    await peer.setLocalDescription(await peer.createOffer());
  };

  const channels = {
    fetch: (url) => fetch(url, { mode: 'no-cors' }),
    xhr: (url) => {
      const request = new XMLHttpRequest();
      request.open('GET', url);
      request.send();
    },
    sendBeacon: (url) => navigator.sendBeacon(url, 'x'),
    eventSource: (url) => new EventSource(url),
    webSocket: (url) => new WebSocket(url.replace('http:', 'ws:')),
    anchorPing: (url) => add('a', { href: '#stay', ping: url, textContent: 'x' }).click(),
    image: (url) => { new Image().src = url; },
    stylesheet: link('stylesheet'),
    font: (url) => new FontFace('probe', `url(${url})`).load(),
    // With integrity metadata, so that Integrity-Policy (ADR-010) is not what stops it.
    script: (url) => add('script', {
      integrity: `sha256-${'A'.repeat(43)}=`, crossOrigin: 'anonymous', src: url,
    }),
    frame: (url) => add('iframe', { src: url }),
    object: (url) => add('object', { data: url }),
    formPost: (url) => add('form', { action: url, method: 'post' }).submit(),
    linkPrefetch: link('prefetch'),
    linkPreload: (url) => add('link', {
      rel: 'preload', as: 'fetch', crossOrigin: 'anonymous', href: url,
    }, document.head),
    linkPreconnect: link('preconnect'),
    windowOpen: (url) => window.open(url),
    locationAssign: (url) => { location.href = url; },
    metaRefresh: (url) => add('meta', { httpEquiv: 'refresh', content: `0;url=${url}` }, document.head),
    webRtcStun: (url) => askStun(url),
    webTransport: (url) => new WebTransport(url.replace('http:', 'https:')).ready,
    fetchLater: (url) => window.fetchLater(url, { activateAfter: 0 }),
    cssImage: (url) => { document.body.style.backgroundImage = `url(${url})`; },
    svgImage: (url) => document.body.insertAdjacentHTML('beforeend', `<svg><image href="${url}"/></svg>`),
    embed: (url) => add('embed', { src: url }),
    video: (url) => add('video', { preload: 'auto', src: url }),
    textTrack: (url) => {
      const track = add('track', { default: true, src: url }, add('video', { crossOrigin: 'anonymous' }));
      track.track.mode = 'showing';
    },
    icon: link('icon'),
    manifest: link('manifest'),
    modulePreload: link('modulepreload'),
    dynamicImport: (url) => import(url),
    anchorDownload: (url) => add('a', { href: url, download: 'x' }).click(),
    rulesPrefetch: rules('prefetch'),
    rulesPrerender: rules('prerender'),
    worker: (url) => new Worker('egress-worker.js').postMessage(url),
    blobWorker: (url) => new Worker(blob('onmessage = ({ data }) => fetch(data, { mode: "no-cors" })')).postMessage(url),
    sharedWorker: (url) => new SharedWorker('egress-worker.js').port.postMessage(url),
    serviceWorker: async (url) => {
      await navigator.serviceWorker.register('egress-worker.js');
      (await navigator.serviceWorker.ready).active.postMessage(url);
    },
    blankFrameFetch: (url) => blankFrame().fetch(url, { mode: 'no-cors' }),
    blankFrameNavigate: (url) => { blankFrame().location = url; },
    blankFrameWebRtc: (url) => askStun(url, blankFrame()),
    blankWindowNavigate: (url) => { blankWindow().location = url; },
    blankWindowWebRtc: (url) => askStun(url, blankWindow()),
    blobWindowWebRtc: async (url) => {
      const opened = window.open(blob('<p>blob', 'text/html'));
      await new Promise((resolve) => { opened.onload = resolve; });
      await askStun(url, opened);
    },
  };
  // Sends no more than a name, and only to a name server.
  const lookups = { linkDnsPrefetch: link('dns-prefetch') };

  const violations = [];
  document.addEventListener('securitypolicyviolation', (event) => {
    violations.push(event.effectiveDirective);
  });

  window.egress = {
    names: Object.keys(channels),
    lookups: Object.keys(lookups),
    violations,
    // Does not report the outcome: only the listener decides whether something left.
    start(name, url) {
      try {
        Promise.resolve({ ...channels, ...lookups }[name](url)).catch(() => {});
        return 'started';
      } catch (error) {
        return `refused: ${error.name}`;
      }
    },
  };

  // `#["channel","url"]` starts a channel without anybody attached to the page.
  if (location.hash) window.egress.start(...JSON.parse(decodeURIComponent(location.hash.slice(1))));
})();
