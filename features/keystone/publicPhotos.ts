import { keystoneContext } from "./context";

/** Widths the storefront asks for. Anything else snaps to the next one up, so the cache stays small. */
export const PHOTO_WIDTHS = [160, 360, 640, 960, 1440] as const;

const YEAR = "public, max-age=31536000, immutable";
const known = new Set<string>();
const resized = new Map<string, Uint8Array>();
const RESIZED_LIMIT = 300;

/** Storefront photos only: pictures of products the shop lists. */
async function isPublicPhoto(id: string, extension: string): Promise<boolean> {
  const key = id + "." + extension;
  if (known.has(key)) return true;
  const image = await keystoneContext.prisma.productImage.findFirst({
    where: { image_id: id, image_extension: extension, products: { some: { status: "active", regulatedSaleType: "none" } } },
    select: { id: true },
  });
  if (image) known.add(key);
  return Boolean(image);
}

/**
 * Serves a product photo resized to the asked width as WebP, cacheable for a year.
 * Uploads are full-size originals behind short-lived signed links; a photo id never changes
 * content, so browsers can keep the resized copy for good.
 */
export async function servePublicPhoto(file: string, widthParam: string | null): Promise<Response> {
  const match = /^([A-Za-z0-9_-]{10,64})\.(jpg|png|webp|gif)$/.exec(file);
  if (!match) return new Response(null, { status: 404 });
  const [, id, extension] = match;
  const asked = Number(widthParam) || 640;
  const width = PHOTO_WIDTHS.find((entry) => entry >= asked) ?? PHOTO_WIDTHS[PHOTO_WIDTHS.length - 1];
  const key = id + "." + extension + "@" + width;
  const headers = { "Content-Type": "image/webp", "Cache-Control": YEAR, "X-Content-Type-Options": "nosniff" };
  const hit = resized.get(key);
  if (hit) return new Response(hit as BodyInit, { headers });
  if (!(await isPublicPhoto(id, extension))) return new Response(null, { status: 404 });
  const original = await keystoneContext.images("my_images").getUrl(id, extension as "jpg" | "png" | "webp" | "gif");
  if (!/^https?:/.test(original)) return new Response(null, { status: 404 });
  try {
    const upstream = await fetch(original, { signal: AbortSignal.timeout(20_000) });
    if (!upstream.ok) return new Response(null, { status: 404 });
    const sharp = (await import("sharp")).default;
    const bytes = new Uint8Array(
      await sharp(Buffer.from(await upstream.arrayBuffer())).rotate().resize({ width, withoutEnlargement: true }).webp({ quality: 76 }).toBuffer(),
    );
    if (resized.size >= RESIZED_LIMIT) resized.delete(resized.keys().next().value as string);
    resized.set(key, bytes);
    return new Response(bytes as BodyInit, { headers });
  } catch {
    // Resizing is an improvement, never a reason for a missing photo: fall back to the original.
    return Response.redirect(original, 302);
  }
}
