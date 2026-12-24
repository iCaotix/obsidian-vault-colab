import {
  type CommitRequest,
  type IgnoredRequest,
  LIMITS,
  type LiveRequest,
  type LoginRequest,
  type RegisterRequest,
  type RestoreRequest,
  type RevertRequest,
  type SaveRequest,
  type SetupRequest,
  SNAPSHOT_KEY,
  type SnapshotRequest,
  type SnapshotShare,
  type SnapshotUpdateRequest,
  type UndoRequest,
} from '@vault-collab/shared';
import { z } from 'zod';

// The request bodies that the service accepts (docs/design/api.md). The type of
// a body from the plugin is in shared/protocol.ts, and its schema here agrees
// with that type.

export const username = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{1,38}$/, 'letters, digits, . _ -, 2 to 39 characters');
export const password = z.string().min(10).max(1024);
export const email = z.email().max(254);
/** The name goes into commits. Thus it must be one line. */
export const authorName = z
  .string()
  .min(1)
  .max(200)
  .regex(/^\P{Cc}+$/u, 'must not contain line breaks or control characters');
export const id = z.coerce.number().int().positive();

export const RegisterBody = z.object({
  invite: z.string().min(1),
  username,
  password,
  author_name: authorName,
  author_email: email.optional(),
}) satisfies z.ZodType<RegisterRequest>;
export const LoginBody = z.object({
  // This is longer than all names. The rate limit keeps the typed names in memory.
  username: z.string().max(200),
  password: z.string(),
  device_name: z.string().min(1).max(200),
}) satisfies z.ZodType<LoginRequest>;
export const SetupBody = z.object({
  code: z.string().min(1).max(200),
  device_name: z.string().min(1).max(200),
}) satisfies z.ZodType<SetupRequest>;
export const CreateUserBody = z.object({
  username,
  author_name: authorName,
  author_email: email.optional(),
  is_admin: z.boolean().optional(),
  /** A first vault for the account. The setup link of the account then contains it. */
  vault: z.string().min(1).max(200).optional(),
});
export const SetupLinkBody = z.object({ vault_id: id.nullable().optional(), reset: z.boolean().optional() });
export const OwnSetupLinkBody = z.object({ vault_id: id.nullable().optional() });
export const PatchUserBody = z.object({
  author_name: authorName.optional(),
  author_email: email.optional(),
  is_admin: z.boolean().optional(),
});
export const InviteBody = z.object({ label: z.string().trim().max(200).optional() });
export const PatchMeBody = z.object({
  author_name: authorName.optional(),
  author_email: email.optional(),
  password: z.object({ current: z.string(), new: password }).optional(),
});
export const RedeemPeerBody = z.object({ url: z.string().min(1).max(2000), code: z.string().min(1).max(200) });
export const NameBody = z.object({ name: z.string().min(1).max(200) });
export const RootBody = z.object({ repo_id: id.nullable() });
export const RepoBody = z.object({
  url: z.string().min(1).max(2000),
  branch: z
    .string()
    .regex(/^[A-Za-z0-9._/-]+$/)
    .max(200)
    .default('main'),
  auth_kind: z.enum(['ssh', 'https', 'none']),
  username: z.string().optional(),
  token: z.string().optional(),
});
export const PatchRepoBody = z.object({
  url: z.string().min(1).max(2000).optional(),
  branch: z
    .string()
    .regex(/^[A-Za-z0-9._/-]+$/)
    .max(200)
    .optional(),
  size_alert_step: z
    .number()
    .int()
    .min(1024 * 1024)
    .optional(),
  rotate_key: z.boolean().optional(),
  autosave: z.enum(['night', 'idle', 'off']).optional(),
  autosave_idle_minutes: z
    .number()
    .int()
    .min(10)
    .max(7 * 24 * 60)
    .optional(),
  ignore: z.string().max(20_000).optional(),
  /** docs/design/git-lfs.md. Null sets LFS to off. */
  lfs_types: z
    .array(
      z
        .string()
        .regex(/^[A-Za-z0-9]{1,16}$/)
        .transform((t) => t.toLowerCase()),
    )
    .max(100)
    .nullable()
    .optional(),
  username: z.string().optional(),
  token: z.string().optional(),
});
/** accept_history: accept a repo if its history does not contain the last head that the service saw. */
export const VerifyBody = z.object({ accept_history: z.boolean().optional() });
export const mountPaths = z.array(z.string().min(1).max(4096)).max(10_000);
export const SaveBody = z.object({
  paths: mountPaths.optional(),
  message: z.string().max(10_000).optional(),
}) satisfies z.ZodType<SaveRequest>;
export const RevertBody = z.object({ paths: mountPaths.min(1) }) satisfies z.ZodType<RevertRequest>;
export const COMMIT_SHA = /^[0-9a-f]{40}$/;
const commit = z.string().regex(COMMIT_SHA);
/** docs/design/gitignore.md. */
export const IgnoredBody = z.object({ paths: mountPaths }) satisfies z.ZodType<IgnoredRequest>;
/** docs/design/history.md. */
export const HistoryPath = z.object({ path: z.string().min(1).max(4096) });
export const RestoreBody = z.object({
  files: z
    .array(
      z.object({
        path: z.string().min(1).max(4096),
        commit,
        from_path: z.string().min(1).max(4096).optional(),
      }),
    )
    .min(1)
    .max(500),
}) satisfies z.ZodType<RestoreRequest>;
export const UndoBody = z.object({ commit }) satisfies z.ZodType<UndoRequest>;
export const OwnerBody = z.object({ username });
/** A username here, or `name@server` for a user of a peer service (federation). */
export const recipient = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{1,38}(@[A-Za-z0-9][A-Za-z0-9.-]{0,62})?$/, 'a username, or name@server');
export const ShareBody = z.object({
  repo_id: id,
  path: z.string().min(1).max(4096),
  recipient,
  mode: z.enum(['rw', 'ro']),
});
export const PatchShareBody = z.object({ mode: z.enum(['rw', 'ro']) });
export const MountBody = z.object({ vault_id: id, name: z.string().min(1).max(200) });
export const BLOB_SHA = /^[0-9a-f]{40}$/;
/** Inline base64, or the sha of an upload. domain/changes.ts makes sure that there is only one of them. */
const content = {
  content: z.string().optional(),
  blob: z.string().regex(BLOB_SHA).optional(),
  /** An incorrect time of a file is not a reason to reject its change. */
  mtime: z.number().int().positive().optional().catch(undefined),
};
/** This is longer than the limit of all file systems. The path check (shared/paths.ts) does the other checks. */
const changePath = z.string().max(4096);
export const ChangeBody = z.discriminatedUnion('op', [
  z.object({ op: z.literal('create'), path: changePath, ...content }),
  z.object({ op: z.literal('update'), path: changePath, sha: z.string(), ...content }),
  z.object({ op: z.literal('delete'), path: changePath, sha: z.string() }),
  z.object({ op: z.literal('rename'), from_path: changePath, path: changePath, sha: z.string(), ...content }),
]);
export const LiveBody = z.object({ path: z.string().min(1).max(4096) }) satisfies z.ZodType<LiveRequest>;
export const CommitBody = z.object({
  changes: z.array(ChangeBody).min(1).max(LIMITS.maxChangesPerCommit),
}) satisfies z.ZodType<CommitRequest>;
const whole = z
  .string()
  .regex(/^\d{1,15}$/, 'an integer')
  .transform(Number);
/** The part of a blob to send (docs/design/large-files.md). */
export const BlobPart = z.object({ offset: whole, length: whole.pipe(z.number().min(1).max(LIMITS.pieceBytes)) });
/** docs/design/api.md, Many files in one request. The shas are separated by commas. */
export const BlobBatch = z.object({
  shas: z
    .string()
    .transform((v) => v.split(','))
    .pipe(z.array(z.string().regex(BLOB_SHA)).min(1).max(LIMITS.maxBatchFiles)),
});
/** `offset` is the position of the piece in its file. `size` is the length of that file. */
export const UploadPiece = z.object({ offset: whole, size: whole.pipe(z.number().min(1)) });

/** docs/design/web-pages.md. */
export const SnapshotShareBody = z.object({
  key: z.string().regex(SNAPSHOT_KEY),
  title: z.string().min(1).max(1000),
  path: z.string().min(1).max(4000).nullable(),
  vault_id: z.number().int().min(1).nullable(),
}) satisfies z.ZodType<SnapshotShare>;
export const SnapshotBody = z.object({
  size_bytes: z.number().int().min(1),
  expires_days: z.number().int().min(1).max(3660).nullable(),
  share: SnapshotShareBody,
}) satisfies z.ZodType<SnapshotRequest>;
export const SnapshotUpdateBody = z.object({
  size_bytes: z.number().int().min(1),
}) satisfies z.ZodType<SnapshotUpdateRequest>;
export const SnapshotPiece = z.object({ offset: whole });
