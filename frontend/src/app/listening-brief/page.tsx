import type { Metadata } from 'next';
import ListeningBrief from '@/components/ListeningBrief';

export const metadata: Metadata = {
  title: 'Hospital Listening Brief | CensusChat',
  description: 'A source-linked, no-signup county brief for choosing questions in a hospital community listening session.',
  openGraph: {
    title: 'Hospital Listening Brief | CensusChat',
    description: 'Choose a real county and carry a source-linked access-barrier brief into a listening session.',
  },
};

export default async function ListeningBriefPage({
  searchParams,
}: {
  searchParams?: Promise<{ county?: string | string[] }>;
}) {
  const params = await searchParams;
  const raw = params?.county;
  const initialCountyParam = raw === undefined ? undefined : Array.isArray(raw) ? raw.join(',') : raw;
  return <ListeningBrief initialCountyParam={initialCountyParam} />;
}
