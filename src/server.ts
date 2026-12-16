import { resolve } from 'node:path';
import express from 'express';
import { openStore } from './db.js';
import { createApp } from './http.js';

const port = Number(process.env.PORT ?? 8765);
const store = openStore(process.env.TRACKER_DB ?? '/data/tracker.sqlite');
const app = createApp(store);
app.use(express.static(resolve('dist/web')));

// Compose controls which host interfaces expose this container port.
const server = app.listen(port, '0.0.0.0');
server.once('error', (error) => {
  console.error(`Tracker could not listen: ${error.message}`);
  process.exitCode = 1;
  void stop();
});

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  const closed = new Promise<void>((done) => server.close(() => done()));
  await app.close();
  server.closeAllConnections();
  await closed;
  store.close();
}

process.once('SIGTERM', stop);
process.once('SIGINT', stop);
