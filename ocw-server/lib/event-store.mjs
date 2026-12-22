import { createHash } from 'node:crypto';

// Один поток на экземпляр API. При смене эпохи или потока нужна полная точка восстановления.
export function openEvents(db) {
  db.exec(`
 create table if not exists event_cursor(
 id integer primary key check(id=1),worker_id text not null,epoch integer not null,
 stream_id text not null,seq integer not null
 );
 create table if not exists old_streams(stream_id text primary key);
 create table if not exists event_receipts(
 seq integer primary key,event_id text unique not null,digest text not null
 );
 create table if not exists live_tails(
 task integer primary key,updated_at integer not null,data text not null
 );
 `);
  const cursorStmt = db.prepare(
    'select worker_id workerId,epoch workerEpoch,stream_id streamId,seq from event_cursor where id=1',
  );
  const cursor = () => cursorStmt.get() ?? null;
  const remember = db.prepare('insert or replace into event_cursor values(1,?,?,?,?)');
  const retire = db.prepare('insert into old_streams values(?)');
  const retired = db.prepare('select 1 from old_streams where stream_id=?');
  const lookup = db.prepare('select digest from event_receipts where seq=?');
  const add = db.prepare('insert into event_receipts values(?,?,?)');
  const trim = db.prepare('delete from event_receipts where seq<=?');
  const putTail = db.prepare('insert or replace into live_tails values(?,?,?)');
  const loadTail = db.prepare('select data from live_tails where task=? and updated_at>=?');
  const removeExpired = db.prepare('delete from live_tails where updated_at<?');
  const trimTails = db.prepare(
    'delete from live_tails where task in (select task from live_tails order by updated_at desc,rowid desc limit -1 offset 128)',
  );
  const expiry = () => Date.now() - 90000;
  removeExpired.run(expiry());
  return {
    cursor,
    loadTail(task) {
      const row = loadTail.get(task, expiry());
      return row ? JSON.parse(row.data) : null;
    },
    saveTail(task, entry) {
      putTail.run(task, Date.now(), JSON.stringify(entry));
      removeExpired.run(expiry());
      trimTails.run();
    },
    apply(env, write) {
      const { workerId, workerEpoch, streamId, seq, eventId } = env;
      const digest = createHash('sha256').update(JSON.stringify(env)).digest('hex');
      db.exec('begin immediate');
      let notify;
      try {
        const prev = cursor();
        const same = prev?.workerEpoch === workerEpoch && prev.streamId === streamId;
        if (prev && (prev.workerId !== workerId || prev.workerEpoch > workerEpoch)) throw new Error('Поток устарел');
        if (same && seq <= prev.seq) {
          if (lookup.get(seq)?.digest !== digest) throw new Error('Конфликт повтора');
          db.exec('commit');
          return prev.seq;
        }
        if (same ? seq !== prev.seq + 1 : seq !== 1 || env.type !== 'snapshot')
          throw new Error('Нарушена последовательность событий');
        if (!same) {
          if (prev?.workerEpoch === workerEpoch) {
            if (retired.get(streamId)) throw new Error('Поток уже закрыт');
            retire.run(prev.streamId);
          } else db.exec('delete from old_streams');
          db.exec('delete from event_receipts');
        }
        add.run(seq, eventId, digest);
        trim.run(seq - 256);
        notify = write();
        remember.run(workerId, workerEpoch, streamId, seq);
        db.exec('commit');
      } catch (e) {
        db.exec('rollback');
        throw e;
      }
      notify?.();
      return seq;
    },
  };
}
