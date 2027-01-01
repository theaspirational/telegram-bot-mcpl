import { lstat, realpath, type FileHandle } from 'node:fs/promises';

/** The systems whose kernel names an open file by itself, so a verified directory stays the one later operations use. */
export const DESCRIPTOR_PATHS = process.platform === 'linux' || process.platform === 'darwin';

/**
 * Windows: files have an access list in place of a mode and an owner's number, and Node can neither hold a directory open
 * nor sync one. What lies in the person's own profile is theirs by that list, which Windows hands down to every new file.
 */
export const WINDOWS = process.platform === 'win32';

/**
 * A path to the object behind an open descriptor, whatever has happened to its name since: procfs on Linux, volfs on
 * macOS (`/.vol/<device>/<inode>`; the open descriptor keeps the inode from being given to another file). A directory's
 * takes one leaf, which is opened, created, linked or removed in that very directory. O_NOFOLLOW covers that leaf.
 */
export async function descriptorPath(handle: FileHandle): Promise<string> {
  if (process.platform === 'linux') return `/proc/self/fd/${handle.fd}`;
  const info = await handle.stat({ bigint: true });
  return `/.vol/${info.dev}/${info.ino}`;
}

/**
 * The name the open file has now, links resolved. Linux asks the kernel for it; macOS does not tell a program without
 * native code, so there it is the name of the path it was opened by, as long as that is still this very file.
 */
export async function descriptorName(handle: FileHandle, opened: string): Promise<string> {
  if (process.platform === 'linux') return realpath(await descriptorPath(handle));
  const name = await realpath(opened);
  const [found, info] = await Promise.all([lstat(name, { bigint: true }), handle.stat({ bigint: true })]);
  if (found.dev !== info.dev || found.ino !== info.ino) throw new Error('the open file has another name now');
  return name;
}
