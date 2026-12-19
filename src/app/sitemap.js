import { SITE_URL, INDEXABLE_PATHS } from '@/lib/seo';

export default function sitemap() {
  return INDEXABLE_PATHS.map(path => ({
    url: `${SITE_URL}${path}`,
    changeFrequency: path === '/welcome' ? 'weekly' : 'yearly',
    priority: path === '/welcome' ? 1 : 0.3,
  }));
}
