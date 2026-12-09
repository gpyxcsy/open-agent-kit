const MAX_FRAME = 1024 * 1024;

// One local connection carries QQ events and the responses to OAK's request
// for the existing background model or for trusted QQ quote metadata.
export function connectPeer(socket, handle) {
  const pending = new Map();
  let nextId = 0;
  let closed = false;
  let frame = '';
  socket.setEncoding('utf8');
  socket.on('data', (chunk) => {
    frame += chunk;
    let end;
    while ((end = frame.indexOf('\n')) !== -1) {
      if (end > MAX_FRAME) { socket.destroy(); return; }
      const line = frame.slice(0, end);
      frame = frame.slice(end + 1);
      let message;
      try { message = JSON.parse(line); } catch { socket.destroy(); return; }
      if (!message || !Number.isSafeInteger(message.id)) { socket.destroy(); return; }
      if (typeof message.method === 'string') {
        Promise.resolve().then(() => handle(message.method, message.data)).then(
          (result) => write({ id: message.id, result }),
          () => write({ id: message.id, error: true }),
        ).catch(() => socket.destroy());
      } else {
        const entry = pending.get(message.id);
        if (!entry) continue;
        pending.delete(message.id);
        clearTimeout(entry.timer);
        if (message.error) entry.reject(new Error('OAK QQ RPC failed'));
        else entry.resolve(message.result);
      }
    }
    if (frame.length > MAX_FRAME) socket.destroy();
  });
  socket.on('error', () => socket.destroy());
  socket.once('close', () => {
    closed = true;
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error('OAK QQ connection closed'));
    }
    pending.clear();
  });

  function write(message) {
    const data = JSON.stringify(message);
    if (closed || socket.destroyed || data.length > MAX_FRAME || socket.writableLength > MAX_FRAME) {
      throw new Error('OAK QQ connection unavailable');
    }
    socket.write(data + '\n');
  }

  return {
    call(method, data, timeout = 15_000) {
      return new Promise((resolve, reject) => {
        const id = ++nextId;
        try { write({ id, method, data }); } catch (error) { reject(error); return; }
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error('OAK QQ request timed out'));
        }, timeout);
        timer.unref();
        pending.set(id, { resolve, reject, timer });
      });
    },
  };
}
