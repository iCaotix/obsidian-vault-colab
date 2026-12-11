// The page's icons, each from its own module of lucide-preact (admin-page.ts
// points `lucide-icons` at the package's folder of them). Its index exports
// all of its 2000 icons, and esbuild parses every one before it drops the
// unused: 200 MiB at the service's startup, against 30 MiB this way.

export { default as ChevronsUpDown } from 'lucide-icons/chevrons-up-down.mjs';
export { default as FolderSymlink } from 'lucide-icons/folder-symlink.mjs';
export { default as Gauge } from 'lucide-icons/gauge.mjs';
export { default as GitBranch } from 'lucide-icons/git-branch.mjs';
export { default as KeyRound } from 'lucide-icons/key-round.mjs';
export { default as LogOut } from 'lucide-icons/log-out.mjs';
export { default as MonitorSmartphone } from 'lucide-icons/monitor-smartphone.mjs';
export { default as Network } from 'lucide-icons/network.mjs';
export { default as History } from 'lucide-icons/rotate-ccw-clock.mjs';
export { default as Search } from 'lucide-icons/search.mjs';
export { default as UserPlus } from 'lucide-icons/user-plus.mjs';
export { default as Users } from 'lucide-icons/users.mjs';
export { default as Vault } from 'lucide-icons/vault.mjs';
