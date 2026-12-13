// The icons of the page, each from its own module of lucide-preact
// (admin-page.ts connects `lucide-icons` to the folder of these modules). The
// index of the package exports all its 2000 icons, and esbuild parses each one
// before it removes those that are not used. That uses 200 MiB at the start of
// the service. This method uses 30 MiB.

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
