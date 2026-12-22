import { Worker } from 'node:worker_threads';
import { join } from 'node:path';
import { HttpError } from './util.mjs';
export const statisticsProtocol = 'statistics-v1';

export function createStatistics(dataDir) {
  let current = null;
  return {
    attach(session, control, active) {
      const { workerId, workerEpoch } = control;
      const thread = new Worker(new URL('./statistics-reader.mjs', import.meta.url), {
        workerData: { workerId, workerEpoch, file: join(dataDir, 'statistics.db') },
        resourceLimits: { maxOldGenerationSizeMb: 192 },
      });
      const socket = session.socket;
      const valid = () => !session.closed && !control.closed && active(control);
      const stop = () => session.close(4007, 'statistics unavailable');
      thread.on('error', stop);
      thread.once('exit', stop);
      socket.once('close', () => void thread.terminate());
      control.socket.once('close', stop);
      socket.once('close', () => control.socket.off('close', stop));
      thread.on('message', (message) => {
        if (session.closed || control.closed) return stop();
        if (message.frame) return session.controlFrame(message.frame);
        if (message.ready) return socket.resume();
        // Подтверждение после фиксации в отдельной БД и повторной проверки управляющего соединения.
        if (!valid()) return stop();
        current = { workerEpoch, body: message.body, legacy: message.legacy };
        session.send(JSON.stringify({ type: 'ack', seq: message.seq })).then(() => socket.resume(), stop);
      });
      session.send(JSON.stringify({ type: 'hello', payload: { statisticsProtocol } })).catch(stop);
      return (chunk) => {
        if (session.closed || control.closed) return stop();
        socket.pause();
        thread.postMessage(chunk);
      };
    },
    respond(res, snapshot, epoch, legacy = false) {
      if (
        snapshot?.statisticsProtocol !== statisticsProtocol ||
        !Number.isSafeInteger(snapshot.workerEpoch) ||
        snapshot.workerEpoch < 1 ||
        (!legacy && String(snapshot.workerEpoch) !== epoch)
      )
        throw new HttpError(409, 'Другая эпоха или режим статистики');
      const data = current?.workerEpoch === snapshot.workerEpoch ? current : null;
      res.writeHead(data || legacy ? 200 : 204, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(legacy ? (data?.legacy ?? '{"stats":[]}') : data?.body);
    },
  };
}
