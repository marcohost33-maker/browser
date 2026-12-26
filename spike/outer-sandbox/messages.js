// Read what a program in the box sends: JSON objects, each ended by a NUL byte, as in
// Chromium's DevTools pipe.
//
// The sender may be hostile, and the reader runs outside the box, where no limit of the
// box applies. So a message has a greatest length, and whatever is not a JSON object ends
// the conversation instead of the supervisor.

// Reading one message holds up everything else in the supervisor, its timers included.
// 1 MiB of the worst JSON found took about 0.05 s, 60 MiB took 22 s.
export const MAX_MESSAGE_BYTES = 1 << 20;

/**
 * Call `onMessage` for every message of `stream`. The first violation destroys the stream
 * and is passed to `onViolation`, once; nothing is read after it.
 */
export function readMessages(stream, { onMessage, onViolation, maxBytes = MAX_MESSAGE_BYTES }) {
  let parts = [];
  let length = 0;
  let over = false;

  function violation(message) {
    over = true;
    parts = [];
    stream.destroy();
    onViolation(new Error(message));
  }

  // Keeps the pieces apart until the end of the message is there: joining them on every
  // piece would copy a long message again and again.
  function add(piece) {
    length += piece.length;
    if (length > maxBytes) violation(`a message from the box is longer than ${maxBytes} bytes`);
    else if (piece.length > 0) parts.push(piece);
  }

  function finish() {
    const text = Buffer.concat(parts, length).toString('utf8');
    parts = [];
    length = 0;
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      // Without the text: it is the sender's.
    }
    if (message === null || typeof message !== 'object' || Array.isArray(message)) {
      violation('a message from the box is not a JSON object');
    } else {
      // Its fields can be anything. What the receiver stumbles over ends the conversation.
      try {
        onMessage(message);
      } catch (error) {
        violation(`a message from the box cannot be handled: ${error.message}`);
      }
    }
  }

  stream.on('data', (chunk) => {
    let start = 0;
    while (!over) {
      const end = chunk.indexOf(0, start);
      add(chunk.subarray(start, end === -1 ? undefined : end));
      if (over || end === -1) return;
      finish();
      start = end + 1;
    }
  });
}
