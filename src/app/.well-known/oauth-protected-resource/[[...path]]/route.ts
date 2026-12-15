import { protectedResourceMetadata } from '@/app/mcp/metadata';

export const dynamic = 'force-dynamic';

export async function GET(_req: Request, { params }: { params: Promise<{ path?: string[] }> }) {
  return protectedResourceMetadata((await params).path);
}
