import { Directory, File, Paths } from "expo-file-system";
import { ImageManipulator, SaveFormat } from "expo-image-manipulator";

/**
 * Shrinks a camera photo to ~640 px JPEG (target < 100 KB, spec §9.4) and returns its SHA-256, which
 * goes into the signed event so the server can tell if the photo was swapped. The file is kept in the
 * app's documents folder (not the cache, which Android may empty) until it has been sent.
 */
export async function prepareSelfie(
  uri: string,
  photoId: string,
  opts: { width?: number; folder?: string } = {},
): Promise<{ uri: string; sha256: string; bytes: number }> {
  const ctx = ImageManipulator.manipulate(uri);
  ctx.resize({ width: opts.width ?? 640 });
  const img = await ctx.renderAsync();
  const out = await img.saveAsync({ format: SaveFormat.JPEG, compress: 0.6 });
  const dir = new Directory(Paths.document, opts.folder ?? "selfies");
  if (!dir.exists) dir.create({ intermediates: true });
  const dest = new File(dir, `${photoId}.jpg`);
  const file = new File(out.uri);
  await file.move(dest);
  const sha256 = (await dest.digest("SHA-256")).toLowerCase();
  safeDelete(uri);
  return { uri: dest.uri, sha256, bytes: dest.size };
}

export function safeDelete(uri: string): void {
  try {
    const f = new File(uri);
    if (f.exists) f.delete();
  } catch {
    // already gone
  }
}

/** Patrol photo (Phase 5): back camera, 1024 px (the server keeps ≤ 300 KB and shrinks it again). */
export function preparePatrolPhoto(uri: string, photoId: string) {
  return prepareSelfie(uri, photoId, { width: 1024, folder: "patrol" });
}

/** Moves a finished voice recording next to the queue and returns its SHA-256 (it goes in the signed event). */
export async function prepareVoice(
  uri: string,
  voiceId: string,
): Promise<{ uri: string; sha256: string; bytes: number }> {
  const dir = new Directory(Paths.document, "patrol");
  if (!dir.exists) dir.create({ intermediates: true });
  const dest = new File(dir, `${voiceId}.m4a`);
  await new File(uri).move(dest);
  const sha256 = (await dest.digest("SHA-256")).toLowerCase();
  return { uri: dest.uri, sha256, bytes: dest.size };
}
