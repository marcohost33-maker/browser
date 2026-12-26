// Contacts what it is told to, as a worker, a shared worker or a service worker.
const contact = ({ data }) => fetch(data, { mode: 'no-cors' });
self.onmessage = contact;
self.onconnect = ({ ports: [port] }) => { port.onmessage = contact; };
