// The server embeds the guide/post for the requested URL in the HTML
// (see server/src/seo.js), so the first render never depends on an /api call.
// Googlebot sometimes skips those calls, and the page then rendered as
// "not found" with a 200 status, which Search Console reports as a Soft 404.
interface Embedded {
  kind: 'guide' | 'post';
  slug: string;
  data: unknown;
}

export function initialData<T>(kind: Embedded['kind'], slug: string | undefined): T | null {
  const el = document.getElementById('ltg-data');
  if (!el?.textContent || !slug) return null;
  try {
    const embedded = JSON.parse(el.textContent) as Embedded;
    return embedded.kind === kind && embedded.slug === slug ? (embedded.data as T) : null;
  } catch {
    return null;
  }
}
