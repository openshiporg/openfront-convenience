import { servePublicPhoto } from "@/features/keystone/publicPhotos";

export async function GET(request: Request, { params }: { params: Promise<{ file: string }> }) {
  return servePublicPhoto((await params).file, new URL(request.url).searchParams.get("w"));
}
