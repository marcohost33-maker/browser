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
    webRtcStun: async (url) => {
      const { hostname, port } = new URL(url);
      const peer = new RTCPeerConnection({ iceServers: [{ urls: `stun:${hostname}:${port}` }] });
      peer.createDataChannel('probe');
      await peer.setLocalDescription(await peer.createOffer());
    },
  };

  const violations = [];
  document.addEventListener('securitypolicyviolation', (event) => {
    violations.push(event.effectiveDirective);
  });

  window.egress = {
    names: Object.keys(channels),
    violations,
    // Does not report the outcome: only the listener decides whether something left.
    start(name, url) {
      try {
        Promise.resolve(channels[name](url)).catch(() => {});
        return 'started';
      } catch (error) {
        return `refused: ${error.name}`;
      }
    },
  };
})();
