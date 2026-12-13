import { LIVE_TEXT } from '@vault-colab/shared';
import * as Y from 'yjs';
import { type Db, now } from '../db.ts';

// The live tables (design doc: Live co-editing). live_documents contains the
// document id of a note. live_grants contains the users who received it, and
// the mount. live_state and live_updates are for the recovery after a crash.

/** The repo and the path of a live document. */
export const liveDocument = (db: Db, id: string): { repo_id: number; path: string } | undefined =>
  db.get<{ repo_id: number; path: string }>('SELECT repo_id, path FROM live_documents WHERE id = ?', id);

/** Gives the live document of a note to a user, through a mount that has access to it. */
export function issueLiveDocument(
  db: Db,
  doc: { id: string; repoId: number; path: string },
  userId: number,
  mountId: number,
): void {
  db.tx(() => {
    db.run('INSERT OR IGNORE INTO live_documents (id, repo_id, path) VALUES (?, ?, ?)', doc.id, doc.repoId, doc.path);
    db.run(
      'INSERT OR REPLACE INTO live_grants (user_id, document_id, mount_id, issued_at) VALUES (?, ?, ?, ?)',
      userId,
      doc.id,
      mountId,
      now(),
    );
  });
}

/** The mounts through which a user received a live document. */
export const liveGrantMounts = (db: Db, userId: number, documentId: string): number[] =>
  db
    .all<{ mount_id: number }>(
      'SELECT mount_id FROM live_grants WHERE user_id = ? AND document_id = ?',
      userId,
      documentId,
    )
    .map((g) => g.mount_id);

// Recovery after a crash. Until a live document is committed, SQLite contains
// its Yjs state: a snapshot from the last load or commit, and all the updates
// after it. Thus a crash causes no loss of data that the service received. A
// commit joins them into a new snapshot.

/** The relation of an open document to Git: the last blob that agreed with its text. */
export interface LiveBase {
  sha: string | null;
  text: string;
}

/** The data of a document from before a crash. */
export interface Recovered {
  base: LiveBase;
  text: string;
  /** The number of bytes of updates from each user after the last commit. */
  typed: Map<number, number>;
}

export class LiveStore {
  private readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  /** Starts again from the full state of the document, after its load and after each commit. */
  snapshot(documentId: string, base: LiveBase, doc: Y.Doc, typed: ReadonlyMap<number, number>): void {
    this.db.tx(() => {
      this.db.run('DELETE FROM live_updates WHERE document_id = ?', documentId);
      this.db.run(
        `INSERT OR REPLACE INTO live_state (document_id, base_sha, base_text, snapshot, typed) VALUES (?, ?, ?, ?, ?)`,
        documentId,
        base.sha,
        base.text,
        Y.encodeStateAsUpdate(doc),
        JSON.stringify([...typed]),
      );
    });
  }

  /** Adds each update in sequence, for all the users (null: the service, from Git). */
  append(documentId: string, userId: number | null, update: Uint8Array): void {
    this.db.run('INSERT INTO live_updates (document_id, user_id, data) VALUES (?, ?, ?)', documentId, userId, update);
  }

  /** The base changed to a newer blob from Git. The updates that contain it come after this, as usual. */
  rebase(documentId: string, base: LiveBase): void {
    this.db.run(
      'UPDATE live_state SET base_sha = ?, base_text = ? WHERE document_id = ?',
      base.sha,
      base.text,
      documentId,
    );
  }

  /** The document is committed and closed. There is no data to keep. */
  clear(documentId: string): void {
    this.db.tx(() => {
      this.db.run('DELETE FROM live_updates WHERE document_id = ?', documentId);
      this.db.run('DELETE FROM live_state WHERE document_id = ?', documentId);
    });
  }

  /** Documents with state from before a restart. */
  kept(): string[] {
    return this.db.all<{ document_id: string }>('SELECT document_id FROM live_state').map((r) => r.document_id);
  }

  /** Makes a document again from its snapshot and all the updates after it, as Yjs had them. */
  read(documentId: string): Recovered | null {
    const state = this.db.get<{ base_sha: string | null; base_text: string; snapshot: Uint8Array; typed: string }>(
      'SELECT base_sha, base_text, snapshot, typed FROM live_state WHERE document_id = ?',
      documentId,
    );
    if (!state) return null;
    const doc = new Y.Doc();
    Y.applyUpdate(doc, state.snapshot);
    const typed = new Map<number, number>(JSON.parse(state.typed) as [number, number][]);
    for (const u of this.db.all<{ user_id: number | null; data: Uint8Array }>(
      'SELECT user_id, data FROM live_updates WHERE document_id = ? ORDER BY id',
      documentId,
    )) {
      Y.applyUpdate(doc, u.data);
      if (u.user_id !== null) typed.set(u.user_id, (typed.get(u.user_id) ?? 0) + u.data.byteLength);
    }
    const text = doc.getText(LIVE_TEXT).toString();
    doc.destroy();
    return { base: { sha: state.base_sha, text: state.base_text }, text, typed };
  }
}
